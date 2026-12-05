ALTER TABLE plans
    ADD COLUMN route_geom geometry(LineString, 4326),
    ADD COLUMN route_distance_m double precision,
    ADD COLUMN route_duration_s double precision,
    ADD COLUMN route_ascent_m double precision,
    ADD COLUMN route_descent_m double precision,
    ADD COLUMN elevation_profile jsonb,
    ADD COLUMN route_provider text;
