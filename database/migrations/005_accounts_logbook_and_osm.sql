ALTER TABLE trails
    ADD COLUMN source_id text,
    ADD COLUMN sac_scale text;

ALTER TABLE trails
    ADD CONSTRAINT trails_source_id_unique UNIQUE (source_id);

CREATE TABLE app_users (
    id uuid PRIMARY KEY,
    oidc_issuer text NOT NULL,
    subject_hash text NOT NULL,
    email_ciphertext text,
    display_name_ciphertext text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (oidc_issuer, subject_hash)
);

CREATE TABLE hike_log_entries (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES app_users (id) ON DELETE CASCADE,
    private_payload_ciphertext text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX hike_log_entries_user_created_idx
    ON hike_log_entries (user_id, created_at DESC);

CREATE TABLE trail_import_runs (
    id uuid PRIMARY KEY,
    source_url text NOT NULL,
    source_license text NOT NULL,
    trail_count integer NOT NULL CHECK (trail_count >= 0),
    imported_at timestamptz NOT NULL DEFAULT now()
);
