import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import import_trails


class FakeLocation:
    def __init__(self, longitude, latitude, valid=True):
        self.lon = longitude
        self.lat = latitude
        self.is_valid = valid

    def valid(self):
        return self.is_valid


class FakeWay:
    def __init__(self, way_id, tags, coordinates):
        self.id = way_id
        self.tags = tags
        self.nodes = [
            SimpleNamespace(location=FakeLocation(*coordinate))
            for coordinate in coordinates
        ]


class FakeCursor:
    def __init__(self, connection):
        self.connection = connection

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def executemany(self, statement, rows):
        self.connection.batches.append((statement, list(rows)))


class FakeConnection:
    def __init__(self):
        self.batches = []

    def cursor(self):
        return FakeCursor(self)


class ImportTrailTests(unittest.TestCase):
    def test_source_url_requires_https_without_embedded_credentials(self):
        self.assertEqual(
            import_trails.validate_source_url("https://download.example.test/region"),
            "https://download.example.test/region",
        )
        for value in (
            "http://download.example.test/region",
            "https://user:password@example.test/region",
            "not a url",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                import_trails.validate_source_url(value)

    def test_access_difficulty_and_access_notes_follow_osm_tags(self):
        self.assertTrue(import_trails.inaccessible({"foot": "private"}))
        self.assertFalse(import_trails.inaccessible({"access": "permissive"}))
        self.assertEqual(
            import_trails.trail_access({"access": "permit"}),
            "permit_required",
        )
        self.assertEqual(
            import_trails.trail_access({"foot": "designated"}),
            "public",
        )
        self.assertEqual(
            import_trails.trail_difficulty({"sac_scale": "T2"}),
            "moderate",
        )
        self.assertEqual(import_trails.trail_difficulty({}), "unknown")
        notice = import_trails.trail_access_notice({
            "access:description": "Check permit",
            "opening_hours": "Mo-Su 08:00-18:00",
        })
        self.assertEqual(
            notice,
            "Access: Check permit; Hours: Mo-Su 08:00-18:00",
        )
        self.assertIsNone(import_trails.trail_access_notice({}))

    def test_hiking_relations_supply_names_to_eligible_ways(self):
        handler = import_trails.HikingRouteRelations()
        handler.relation(SimpleNamespace(
            tags={"route": "hiking", "name": "Summit Loop"},
            members=[
                SimpleNamespace(type="w", ref=10),
                SimpleNamespace(type="n", ref=11),
            ],
        ))
        handler.relation(SimpleNamespace(
            tags={"route": "bicycle", "name": "Cycle Route"},
            members=[SimpleNamespace(type="w", ref=12)],
        ))

        self.assertEqual(handler.names_by_way, {10: "Summit Loop"})

    def test_way_filtering_metadata_and_database_batching(self):
        connection = FakeConnection()
        handler = import_trails.TrailWays({2: "Relation Trail"}, connection)
        handler.way(FakeWay(
            1,
            {
                "highway": "path",
                "name": "Named Trail",
                "sac_scale": "T2",
                "surface": "gravel",
                "foot": "designated",
                "access:description": "Permit at trailhead",
            },
            [(-71.1, 42.1), (-71.11, 42.11)],
        ))
        handler.way(FakeWay(
            2,
            {"highway": "track"},
            [(-71.2, 42.2), (-71.21, 42.21)],
        ))
        handler.way(FakeWay(
            3,
            {"highway": "path", "name": "Private Trail", "access": "private"},
            [(-71.3, 42.3), (-71.31, 42.31)],
        ))
        handler.way(FakeWay(
            4,
            {"highway": "track"},
            [(-71.4, 42.4), (-71.41, 42.41)],
        ))

        self.assertEqual(len(handler.rows), 2)
        first, related = handler.rows
        self.assertEqual(first["source_id"], "osm:way:1")
        self.assertEqual(first["difficulty"], "moderate")
        self.assertEqual(first["access"], "public")
        self.assertEqual(first["access_notice"], "Access: Permit at trailhead")
        self.assertEqual(
            json.loads(first["geometry"])["coordinates"],
            [[[-71.1, 42.1], [-71.11, 42.11]]],
        )
        self.assertEqual(related["name"], "Relation Trail")
        self.assertEqual(related["source_url"], "https://www.openstreetmap.org/way/2")

        with patch.object(import_trails, "BATCH_SIZE", 2):
            batch_connection = FakeConnection()
            batch_handler = import_trails.TrailWays({}, batch_connection)
            for way_id in range(10, 13):
                batch_handler.way(FakeWay(
                    way_id,
                    {"highway": "path", "name": f"Trail {way_id}"},
                    [(-71, 42), (-71.01, 42.01)],
                ))
            batch_handler.flush()

        self.assertEqual(batch_handler.count, 3)
        self.assertEqual([len(rows) for _, rows in batch_connection.batches], [2, 1])
        self.assertIn("ON CONFLICT (source_id) DO UPDATE", batch_connection.batches[0][0])


if __name__ == "__main__":
    unittest.main()
