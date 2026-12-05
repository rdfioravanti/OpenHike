CREATE TABLE plan_trails (
    plan_id uuid NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
    trail_id uuid NOT NULL REFERENCES trails (id) ON DELETE CASCADE,
    position integer NOT NULL CHECK (position >= 0),
    PRIMARY KEY (plan_id, trail_id),
    UNIQUE (plan_id, position)
);

CREATE INDEX plan_trails_trail_id_idx ON plan_trails (trail_id);
