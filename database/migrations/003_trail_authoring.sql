ALTER TABLE trails
    ADD COLUMN surface text,
    ADD COLUMN status text NOT NULL DEFAULT 'published',
    ADD COLUMN access text NOT NULL DEFAULT 'unknown';

ALTER TABLE trails
    ADD CONSTRAINT trails_access_check
        CHECK (access IN ('public', 'permit_required', 'private', 'unknown')),
    ADD CONSTRAINT trails_status_check
        CHECK (status IN ('draft', 'pending_review', 'published', 'rejected'));
