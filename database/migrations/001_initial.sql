CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE trails (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    description text,
    difficulty text,
    source text NOT NULL,
    source_url text,
    source_license text,
    geom geometry(MultiLineString, 4326) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT trails_difficulty_check
        CHECK (difficulty IS NULL OR difficulty IN ('easy', 'moderate', 'hard', 'unknown'))
);

CREATE INDEX trails_geom_gist_idx ON trails USING gist (geom);

CREATE TABLE plans (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    is_public boolean NOT NULL DEFAULT false,
    owner_token_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX plans_owner_token_hash_idx ON plans (owner_token_hash);
CREATE INDEX plans_public_updated_idx ON plans (updated_at DESC) WHERE is_public;

CREATE TABLE waypoints (
    id uuid PRIMARY KEY,
    plan_id uuid NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
    label text NOT NULL,
    notes text,
    position integer NOT NULL CHECK (position >= 0),
    geom geometry(Point, 4326) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (plan_id, position)
);

CREATE INDEX waypoints_plan_position_idx ON waypoints (plan_id, position);
CREATE INDEX waypoints_geom_gist_idx ON waypoints USING gist (geom);
