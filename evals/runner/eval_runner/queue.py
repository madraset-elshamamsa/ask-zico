"""The queue: taking a question, giving it back and storing its result.

A worker that takes a question gets a lease token. Every later write checks that token, so a worker
that was too slow and lost its question cannot store a second result.
"""
import dataclasses
import uuid

MAX_NO_REPLIES = 3
MAX_LOST_LEASES = 3


@dataclasses.dataclass(frozen=True)
class Task:
    run_id: uuid.UUID
    question_id: str
    question: dict
    target: str
    no_replies: int
    token: uuid.UUID


async def take(pool, lease_seconds):
    """Take the oldest question that is ready, or return None."""
    async with pool.acquire() as connection, connection.transaction():
        await clean_up(connection)
        row = await connection.fetchrow(
            """WITH next AS (
                   SELECT tasks.run_id, tasks.question_id, runs.target
                   FROM tasks JOIN runs ON runs.id = tasks.run_id
                   WHERE tasks.state = 'waiting' AND tasks.not_before <= now() AND runs.cancelled_at IS NULL
                   ORDER BY runs.created_at, runs.id, tasks.position
                   LIMIT 1 FOR UPDATE OF tasks SKIP LOCKED)
               UPDATE tasks SET state = 'taken', lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => $1)
               FROM next WHERE tasks.run_id = next.run_id AND tasks.question_id = next.question_id
               RETURNING tasks.run_id, tasks.question_id, tasks.question, next.target, tasks.no_replies, tasks.lease_token AS token""",
            lease_seconds)
    return Task(**row) if row else None


async def due_within(pool, seconds):
    """Whether a waiting question will be ready soon, such as one that waits for its next try."""
    return await pool.fetchval(
        """SELECT EXISTS (SELECT FROM tasks JOIN runs ON runs.id = run_id
                          WHERE state = 'waiting' AND cancelled_at IS NULL AND not_before <= now() + make_interval(secs => $1))""", seconds)


async def clean_up(connection):
    """Put questions back whose worker died, and stop the open questions of cancelled runs."""
    await connection.execute(
        """WITH lost AS (SELECT run_id, question_id FROM tasks WHERE state = 'taken' AND lease_until < now() FOR UPDATE SKIP LOCKED)
           UPDATE tasks SET lease_token = NULL, lease_until = NULL, lost_leases = lost_leases + 1,
               state = CASE WHEN lost_leases + 1 >= $1 THEN 'failed' ELSE 'waiting' END,
               finished_at = CASE WHEN lost_leases + 1 >= $1 THEN now() END,
               error = 'the worker stopped while it had this question'
           FROM lost WHERE tasks.run_id = lost.run_id AND tasks.question_id = lost.question_id""", MAX_LOST_LEASES)
    await connection.execute(
        """WITH stopped AS (SELECT run_id, question_id FROM tasks JOIN runs ON runs.id = run_id
                            WHERE state = 'waiting' AND cancelled_at IS NOT NULL FOR UPDATE OF tasks SKIP LOCKED)
           UPDATE tasks SET state = 'cancelled'
           FROM stopped WHERE tasks.run_id = stopped.run_id AND tasks.question_id = stopped.question_id""")


OWNED = "run_id = $1 AND question_id = $2 AND lease_token = $3"


async def _update(pool, task, change, *values):
    """Change a question only if this worker still holds it. Returns whether it did."""
    done = await pool.execute(f"UPDATE tasks SET {change} WHERE {OWNED}", task.run_id, task.question_id, task.token, *values)
    return done == "UPDATE 1"


async def renew(pool, task, lease_seconds):
    return await _update(pool, task, "lease_until = now() + make_interval(secs => $4)", lease_seconds)


async def store(pool, task, result):
    return await _update(pool, task, "state = 'done', result = $4, error = NULL, finished_at = now(), lease_token = NULL, lease_until = NULL", result)


async def fail(pool, task, error):
    return await _update(pool, task, "state = 'failed', error = $4, finished_at = now(), lease_token = NULL, lease_until = NULL", error)


async def put_back(pool, task, error=None, wait_seconds=0, until=None, no_reply=False):
    """Let the question wait, either for some seconds or until a fixed time."""
    return await _update(
        pool, task,
        """state = 'waiting', error = $4, lease_token = NULL, lease_until = NULL,
           not_before = coalesce($5::timestamptz, now() + make_interval(secs => $6)), no_replies = no_replies + $7""",
        error, until, wait_seconds, int(no_reply))
