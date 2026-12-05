import argparse
import json
import os
import uuid
from pathlib import Path
from urllib.parse import urlparse

import osmium
import psycopg


ALLOWED_HIGHWAYS = {"path", "footway", "track", "bridleway", "steps"}
BLOCKED_ACCESS = {"no", "private", "restricted", "military"}
MAX_WAY_POINTS = 10_000
BATCH_SIZE = 500


def parse_arguments():
    parser = argparse.ArgumentParser(
        description="Import named OpenStreetMap hiking paths from a regional PBF."
    )
    parser.add_argument("--pbf", default=os.environ.get("OSM_PBF_PATH", "/input/region.osm.pbf"))
    parser.add_argument("--source-url", default=os.environ.get("OSM_SOURCE_URL", ""))
    parser.add_argument("--max-pbf-gb", type=float, default=5.0)
    return parser.parse_args()


def validate_source_url(value):
    parsed = urlparse(value)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
        raise ValueError("OSM_SOURCE_URL must be an HTTPS source page URL.")
    return value


def inaccessible(tags):
    return tags.get("access", "").lower() in BLOCKED_ACCESS or \
        tags.get("foot", "").lower() in BLOCKED_ACCESS


def trail_access(tags):
    if tags.get("access", "").lower() in {"permit", "permit_required", "destination", "customers"} or \
            tags.get("foot", "").lower() in {"permit", "permit_required", "destination", "customers"}:
        return "permit_required"
    if tags.get("access", "").lower() in {"yes", "public", "permissive"} or \
            tags.get("foot", "").lower() in {"yes", "designated", "permissive"}:
        return "public"
    return "unknown"


def trail_difficulty(tags):
    scale = tags.get("sac_scale", "")
    if scale in {"hiking", "T1"}:
        return "easy"
    if scale in {"mountain_hiking", "T2"}:
        return "moderate"
    if scale in {
        "demanding_mountain_hiking",
        "difficult_mountain_hiking",
        "alpine_hiking",
        "difficult_alpine_hiking",
        "T3",
        "T4",
        "T5",
        "T6",
    }:
        return "hard"
    return "unknown"


def trail_access_notice(tags):
    details = [
        ("Access", tags.get("access:description")),
        ("Foot access", tags.get("foot:description")),
        ("Conditional access", tags.get("access:conditional")),
        ("Conditional foot access", tags.get("foot:conditional")),
        ("Hours", tags.get("opening_hours")),
    ]
    notice = "; ".join(
        f"{label}: {value.strip()}"
        for label, value in details
        if value and value.strip()
    )
    return notice[:500] or None


class HikingRouteRelations(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.names_by_way = {}

    def relation(self, relation):
        tags = relation.tags
        if tags.get("route") not in {"hiking", "foot", "walking"}:
            return
        name = (tags.get("name") or tags.get("ref") or "").strip()
        if not name or len(name) > 160:
            return
        for member in relation.members:
            if member.type == "w":
                self.names_by_way.setdefault(member.ref, name)


def write_rows(connection, rows):
    statement = """
        INSERT INTO trails
            (id, name, description, difficulty, source, source_url, source_license,
             surface, access, access_notice, geom, source_id, sac_scale, status)
        VALUES
            (%(id)s, %(name)s, %(description)s, %(difficulty)s, 'OpenStreetMap',
             %(source_url)s, 'ODbL-1.0', %(surface)s, %(access)s,
             %(access_notice)s,
             ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(%(geometry)s), 4326)),
             %(source_id)s, %(sac_scale)s, 'published')
        ON CONFLICT (source_id) DO UPDATE SET
            name = EXCLUDED.name,
            description = EXCLUDED.description,
            difficulty = EXCLUDED.difficulty,
            source_url = EXCLUDED.source_url,
            source_license = EXCLUDED.source_license,
            surface = EXCLUDED.surface,
            access = EXCLUDED.access,
            access_notice = EXCLUDED.access_notice,
            geom = EXCLUDED.geom,
            sac_scale = EXCLUDED.sac_scale,
            status = 'published',
            updated_at = now()
    """
    with connection.cursor() as cursor:
        cursor.executemany(statement, rows)


class TrailWays(osmium.SimpleHandler):
    def __init__(self, names_by_way, connection):
        super().__init__()
        self.names_by_way = names_by_way
        self.connection = connection
        self.rows = []
        self.count = 0

    def flush(self):
        if not self.rows:
            return
        write_rows(self.connection, self.rows)
        self.count += len(self.rows)
        self.rows.clear()

    def way(self, way):
        tags = way.tags
        highway = tags.get("highway", "")
        relation_name = self.names_by_way.get(way.id)
        if highway not in ALLOWED_HIGHWAYS and not relation_name:
            return
        if inaccessible(tags):
            return
        name = (tags.get("name") or relation_name or tags.get("ref") or "").strip()
        if not name or len(name) > 160:
            return
        if len(way.nodes) < 2 or len(way.nodes) > MAX_WAY_POINTS:
            return
        coordinates = []
        for node in way.nodes:
            if not node.location.valid():
                return
            coordinates.append([node.location.lon, node.location.lat])

        self.rows.append({
            "id": str(uuid.uuid4()),
            "source_id": f"osm:way:{way.id}",
            "name": name,
            "description": (tags.get("description") or "")[:4000] or None,
            "difficulty": trail_difficulty(tags),
            "surface": (tags.get("surface") or "")[:80] or None,
            "access": trail_access(tags),
            "access_notice": trail_access_notice(tags),
            "source_url": f"https://www.openstreetmap.org/way/{way.id}",
            "sac_scale": (tags.get("sac_scale") or "")[:80] or None,
            "geometry": json.dumps({
                "type": "MultiLineString",
                "coordinates": [coordinates],
            }, separators=(",", ":")),
        })
        if len(self.rows) >= BATCH_SIZE:
            self.flush()


def import_rows(pbf_path, connection):
    relations = HikingRouteRelations()
    relations.apply_file(str(pbf_path), locations=False)

    ways = TrailWays(relations.names_by_way, connection)
    ways.apply_file(str(pbf_path), locations=True)
    ways.flush()
    return ways.count


def main():
    args = parse_arguments()
    pbf_path = Path(args.pbf)
    if not pbf_path.is_file():
        raise SystemExit(f"PBF file not found: {pbf_path}")
    if pbf_path.stat().st_size > args.max_pbf_gb * 1024**3:
        raise SystemExit(
            f"PBF exceeds the {args.max_pbf_gb:g} GB import limit; "
            "use a regional extract or explicitly raise --max-pbf-gb."
        )
    try:
        source_url = validate_source_url(args.source_url)
    except ValueError as error:
        raise SystemExit(str(error)) from error

    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        raise SystemExit("DATABASE_URL is required.")
    with psycopg.connect(database_url) as connection:
        count = import_rows(pbf_path, connection)
        connection.execute(
            """INSERT INTO trail_import_runs (id, source_url, source_license, trail_count)
               VALUES (%s, %s, 'ODbL-1.0', %s)""",
            (str(uuid.uuid4()), source_url, count),
        )
    print(f"Imported or updated {count} named OSM hiking paths.")


if __name__ == "__main__":
    main()
