"""Postgres access: the connection pool, the migrations and every query of the API."""
import json
import pathlib
import re

import asyncpg

MIGRATIONS = pathlib.Path(__file__).parent / "migrations"
# Any fixed number works. It stops two processes from migrating at the same time.
MIGRATION_LOCK = 4_120_501


async def open_pool(url):
    # Neon puts this in its addresses for psql. asyncpg does not know it and would fail.
    url = re.sub(r"[?&]channel_binding=[a-z]+$|(?<=[?&])channel_binding=[a-z]+&", "", url)

    async def prepare(connection):
        await connection.set_type_codec("jsonb", encoder=lambda value: json.dumps(value, ensure_ascii=False), decoder=json.loads, schema="pg_catalog")
    return await asyncpg.create_pool(url, min_size=1, max_size=10, init=prepare, command_timeout=30)


async def check(pool):
    """Replace connections that were closed while this process was asleep, as happens on Lambda."""
    try:
        await pool.fetchval("SELECT 1")
    except (asyncpg.PostgresConnectionError, asyncpg.InterfaceError, OSError):
        await pool.expire_connections()
        await pool.fetchval("SELECT 1")


async def migrate(pool):
    """Apply each new migration once, all in one transaction."""
    async with pool.acquire() as connection, connection.transaction():
        await connection.execute("SELECT pg_advisory_xact_lock($1)", MIGRATION_LOCK)
        await connection.execute("CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
        applied = {row["name"] for row in await connection.fetch("SELECT name FROM migrations")}
        for path in sorted(MIGRATIONS.glob("*.sql")):
            if path.name not in applied:
                await connection.execute(path.read_text("utf-8"))
                await connection.execute("INSERT INTO migrations (name) VALUES ($1)", path.name)


async def create_run(pool, key, question_set, target):
    """Return (run id, created). The same key always returns the same run.

    Raises KeyReused when the key belongs to a run with other settings.
    """
    async with pool.acquire() as connection, connection.transaction():
        # A second request with the same key waits here until the first one commits.
        run_id = await connection.fetchval(
            """INSERT INTO runs (idempotency_key, question_set, questions_sha256, target) VALUES ($1, $2, $3, $4)
               ON CONFLICT (idempotency_key) DO NOTHING RETURNING id""",
            key, question_set.name, question_set.sha256, target)
        if run_id is None:
            old = await connection.fetchrow("SELECT id, question_set, questions_sha256, target FROM runs WHERE idempotency_key = $1", key)
            if (old["question_set"], old["questions_sha256"], old["target"]) != (question_set.name, question_set.sha256, target):
                raise KeyReused
            return old["id"], False
        await connection.executemany(
            "INSERT INTO tasks (run_id, position, question_id, question) VALUES ($1, $2, $3, $4)",
            [(run_id, position, question["id"], question) for position, question in enumerate(question_set.questions, 1)])
        return run_id, True


class KeyReused(Exception):
    pass


async def get_run(pool, run_id):
    row = await pool.fetchrow(
        """SELECT runs.*, count(*) AS total,
                  count(*) FILTER (WHERE state = 'waiting') AS waiting,
                  count(*) FILTER (WHERE state = 'taken') AS taken,
                  count(*) FILTER (WHERE state = 'done') AS done,
                  count(*) FILTER (WHERE state = 'failed') AS failed,
                  count(*) FILTER (WHERE state = 'cancelled') AS cancelled,
                  min(not_before) FILTER (WHERE state = 'waiting') AS next_at,
                  coalesce(min(not_before) FILTER (WHERE state = 'waiting') > now(), false) AS all_wait
           FROM runs JOIN tasks ON tasks.run_id = runs.id WHERE runs.id = $1 GROUP BY runs.id""", run_id)
    return dict(row) if row else None


async def get_results(pool, run_id):
    rows = await pool.fetch("SELECT question_id, state, result, error FROM tasks WHERE run_id = $1 ORDER BY position", run_id)
    return [dict(row) for row in rows]


async def cancel_run(pool, run_id):
    """Stop the questions that have not started. A question in progress may still finish."""
    async with pool.acquire() as connection, connection.transaction():
        await connection.execute("UPDATE runs SET cancelled_at = coalesce(cancelled_at, now()) WHERE id = $1", run_id)
        await connection.execute("UPDATE tasks SET state = 'cancelled' WHERE run_id = $1 AND state = 'waiting'", run_id)
