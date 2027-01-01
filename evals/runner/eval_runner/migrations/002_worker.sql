ALTER TABLE tasks
    -- A worker holds a question only until lease_until. After that another worker may take it.
    ADD COLUMN lease_token uuid,
    ADD COLUMN lease_until timestamptz,
    ADD COLUMN not_before timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN no_replies integer NOT NULL DEFAULT 0,
    ADD COLUMN lost_leases integer NOT NULL DEFAULT 0,
    ADD COLUMN finished_at timestamptz,
    ADD CHECK ((state = 'taken') = (lease_token IS NOT NULL)),
    ADD CHECK ((lease_token IS NULL) = (lease_until IS NULL));

CREATE INDEX open_tasks ON tasks (state, not_before) WHERE state IN ('waiting', 'taken');

-- Calls made today to each service, shared by every worker.
CREATE TABLE call_limits (
    service text PRIMARY KEY,
    day date NOT NULL,
    used integer NOT NULL,
    next_call_at timestamptz NOT NULL
);
