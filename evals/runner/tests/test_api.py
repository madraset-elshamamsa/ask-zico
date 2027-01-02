import asyncio
import uuid

import asyncpg
import pytest

from conftest import running
from eval_runner import db, questions
from eval_runner.api import create_app

pytestmark = pytest.mark.anyio
BODY = {"question_set": "small", "target": "ask-zico"}


def start(client, key="key-1", **changes):
    return client.post("/runs", json=BODY | changes, headers={"idempotency-key": key})


async def test_a_new_run_waits_with_every_question(client):
    reply = await start(client)
    assert reply.status_code == 201
    run = reply.json()
    assert run["state"] == "waiting"
    assert run["questions"] == {"total": 3, "waiting": 3, "taken": 0, "done": 0, "failed": 0, "cancelled": 0}
    assert (await client.get(f"/runs/{run['id']}")).json() == run
    results = (await client.get(f"/runs/{run['id']}/results")).json()
    assert [row["question_id"] for row in results] == ["q1", "q2", "q3"]


async def test_the_same_request_twice_creates_one_run(client):
    first, second = await start(client), await start(client)
    assert (first.status_code, second.status_code) == (201, 200)
    assert first.json() == second.json()


async def test_twenty_requests_at_once_create_one_run(app, client):
    replies = await asyncio.gather(*(start(client) for _ in range(20)))
    assert sorted(reply.status_code for reply in replies) == [200] * 19 + [201]
    assert len({reply.json()["id"] for reply in replies}) == 1
    assert await app.state.pool.fetchval("SELECT count(*) FROM tasks") == 3


async def test_a_key_cannot_be_reused_for_another_run(client, evals_folder):
    await start(client)
    assert (await start(client, target="agent")).status_code == 409
    (evals_folder / "small" / "questions.jsonl").write_text('{"id": "new", "query": "?"}\n')
    assert (await start(client)).status_code == 409


async def test_a_run_keeps_its_own_copy_of_the_questions(app, client, evals_folder):
    run = (await start(client)).json()
    (evals_folder / "small" / "questions.jsonl").write_text('{"id": "q1", "query": "changed"}')
    question = await app.state.pool.fetchval("SELECT question FROM tasks WHERE run_id = $1 AND question_id = 'q1'", uuid.UUID(run["id"]))
    assert question["query"] == "سؤال 1"


async def test_bad_requests_are_refused(client):
    assert (await start(client, question_set="missing")).status_code == 404
    assert (await start(client, question_set="../small")).status_code == 404
    assert (await start(client, question_set="holdout")).status_code == 409
    assert (await start(client, target="unknown")).status_code == 422
    assert (await start(client, extra=1)).status_code == 422
    assert (await client.post("/runs", json=BODY)).status_code == 422
    assert (await client.get(f"/runs/{uuid.uuid4()}")).status_code == 404


async def test_a_broken_question_set_is_refused(client, evals_folder):
    for text in ("", '{"id": "q1"}\n{"id": "q1"}', '{"query": "no id"}'):
        (evals_folder / "small" / "questions.jsonl").write_text(text)
        assert (await start(client)).status_code == 422


async def test_every_run_route_needs_the_token(app):
    run = f"/runs/{uuid.uuid4()}"
    for token in (None, "wrong"):
        async with running(app, token) as client:
            replies = [await start(client), await client.get(run), await client.get(f"{run}/results"), await client.post(f"{run}/cancel")]
            assert [reply.status_code for reply in replies] == [401] * 4
            assert (await client.get("/health")).status_code == 200


async def test_state_follows_the_questions(app, client):
    run = (await start(client)).json()
    path, pool = f"/runs/{run['id']}", app.state.pool
    await pool.execute("UPDATE tasks SET state = 'done', result = '{\"answer\": \"x\"}' WHERE question_id = 'q1'")
    await pool.execute("UPDATE tasks SET state = 'taken', lease_token = gen_random_uuid(), lease_until = now() WHERE question_id = 'q2'")
    assert (await client.get(path)).json()["state"] == "running"
    await pool.execute("UPDATE tasks SET state = 'failed', error = 'no reply', lease_token = NULL, lease_until = NULL WHERE question_id <> 'q1'")
    assert (await client.get(path)).json()["state"] == "finished"


async def test_a_run_is_paused_while_every_question_must_wait(app, client):
    run = (await start(client)).json()
    await app.state.pool.execute("UPDATE tasks SET not_before = now() + interval '1 hour'")
    paused = (await client.get(f"/runs/{run['id']}")).json()
    assert paused["state"] == "paused" and paused["resumes_at"]
    await app.state.pool.execute("UPDATE tasks SET not_before = now() WHERE question_id = 'q1'")
    waiting = (await client.get(f"/runs/{run['id']}")).json()
    assert (waiting["state"], waiting["resumes_at"]) == ("waiting", None)


async def test_cancel_stops_waiting_questions_and_keeps_results(app, client):
    run = (await start(client)).json()
    await app.state.pool.execute("UPDATE tasks SET state = 'done', result = '{\"answer\": \"x\"}' WHERE question_id = 'q1'")
    for _ in range(2):
        cancelled = (await client.post(f"/runs/{run['id']}/cancel")).json()
        assert cancelled["state"] == "cancelled"
        assert (cancelled["questions"]["done"], cancelled["questions"]["cancelled"]) == (1, 2)


async def test_several_processes_can_start_and_migrate_at_once(database_url):
    pools = [await db.open_pool(database_url) for _ in range(3)]
    await asyncio.gather(*(db.migrate(pool) for pool in pools))
    assert await pools[0].fetchval("SELECT count(*) FROM migrations") == len(list(db.MIGRATIONS.glob("*.sql")))
    for pool in pools:
        await pool.close()


async def test_the_api_recovers_when_the_database_closed_its_connections(app, client, database_url):
    run = (await start(client)).json()
    other = await asyncpg.connect(database_url)
    await other.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()")
    await other.close()
    assert (await client.get(f"/runs/{run['id']}")).status_code == 200


async def test_settings_are_required(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("EVAL_RUNNER_TOKEN", raising=False)
    with pytest.raises(RuntimeError):
        create_app()


async def test_the_real_question_set_loads():
    assert len(questions.load("site-pages").questions) == 80
