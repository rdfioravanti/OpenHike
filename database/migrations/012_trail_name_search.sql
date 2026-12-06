-- Indexable case-insensitive trail name search. GET /api/trails filters names with
-- lower(name) LIKE '%query%' ESCAPE '\'; the pg_trgm GIN index on the same
-- expression lets Postgres serve that predicate instead of scanning every trail.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX trails_name_lower_trgm_idx ON trails USING gin ((lower(name)) gin_trgm_ops);