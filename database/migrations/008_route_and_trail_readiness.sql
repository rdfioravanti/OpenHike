ALTER TABLE trails
    ADD COLUMN access_notice text;

ALTER TABLE plans
    ADD COLUMN route_trail_coverage_percent smallint
        CHECK (route_trail_coverage_percent BETWEEN 0 AND 100);
