CREATE TABLE runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key text NOT NULL UNIQUE,
    question_set text NOT NULL,
    questions_sha256 text NOT NULL,
    target text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    cancelled_at timestamptz
);

-- One row per question. The state of a run is always counted from these rows, so the two cannot disagree.
CREATE TABLE tasks (
    run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    position integer NOT NULL,
    question_id text NOT NULL,
    -- A copy, so a later edit of the question file does not change what an old run asked.
    question jsonb NOT NULL,
    state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'taken', 'done', 'failed', 'cancelled')),
    result jsonb,
    error text,
    PRIMARY KEY (run_id, question_id),
    UNIQUE (run_id, position),
    CHECK ((state = 'done') = (result IS NOT NULL))
);
