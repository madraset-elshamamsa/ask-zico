import asyncio
import collections
import contextlib
import datetime
import json
import os
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from eval_runner import db, limits, queue, targets
from eval_runner.questions import EVALS, QuestionSet
from eval_runner.worker import Worker

pytestmark = pytest.mark.anyio


@pytest.fixture
async def pool(database_url):
    async with await db.open_pool(database_url) as pool:
        await db.migrate(pool)
        yield pool


@pytest.mark.parametrize("extra", ["?channel_binding=require", "?sslmode=disable&channel_binding=require", "?channel_binding=require&sslmode=disable"])
async def test_an_address_copied_from_neon_works(database_url, extra):
    async with await db.open_pool(database_url + extra) as pool:
        assert await pool.fetchval("SELECT 1") == 1


async def new_run(pool, count=5, target="ask-zico", key="key"):
    questions = [{"id": f"q{n}", "query": f"question {n}", "locale": "en"} for n in range(1, count + 1)]
    run_id, _ = await db.create_run(pool, key, QuestionSet("small", "hash", questions), target)
    return run_id


async def states(pool):
    return dict(await pool.fetch("SELECT state, count(*) FROM tasks GROUP BY state"))


def quick(pool, ask, **settings):
    return Worker(pool, ask, **{"retry_seconds": 0, "poll_seconds": 0.02, "patience_seconds": 0, **settings})


# --- the queue ---

async def test_two_workers_store_each_question_once(pool):
    await new_run(pool, 40)
    asked = collections.Counter()

    async def ask(task):
        asked[task.question_id] += 1
        await asyncio.sleep(0.005)
        return {"answer": task.question_id}

    await asyncio.gather(*(quick(pool, ask).run(4, exit_when_idle=True) for _ in range(2)))
    assert await states(pool) == {"done": 40}
    assert set(asked.values()) == {1}


async def test_a_question_comes_back_when_its_worker_dies(pool):
    run_id = await new_run(pool, 1)
    dead = await queue.take(pool, 0.05)
    assert await queue.take(pool, 60) is None
    await asyncio.sleep(0.1)
    alive = await queue.take(pool, 60)
    assert alive.question_id == dead.question_id
    # The first worker was only slow. Nothing it does now may count.
    assert not await queue.renew(pool, dead, 60)
    assert not await queue.store(pool, dead, {"answer": "late"})
    assert not await queue.fail(pool, dead, "late")
    assert not await queue.put_back(pool, dead)
    assert await queue.store(pool, alive, {"answer": "kept"})
    assert not await queue.store(pool, alive, {"answer": "twice"})
    assert (await db.get_results(pool, run_id))[0]["result"] == {"answer": "kept"}


async def test_a_question_that_kills_its_worker_fails_in_the_end(pool):
    await new_run(pool, 1)
    for _ in range(queue.MAX_LOST_LEASES):
        assert await queue.take(pool, 0)
        await asyncio.sleep(0.01)
    assert await queue.take(pool, 60) is None
    assert await states(pool) == {"failed": 1}


async def test_a_slow_question_keeps_its_lease(pool):
    await new_run(pool, 1)
    asked = []

    async def ask(task):
        asked.append(task)
        await asyncio.sleep(0.9)
        return {"answer": "slow"}

    workers = [quick(pool, ask, lease_seconds=0.4) for _ in range(2)]
    await asyncio.gather(*(idle_for(worker, 1.3) for worker in workers))
    assert len(asked) == 1
    assert await states(pool) == {"done": 1}


async def idle_for(worker, seconds):
    with contextlib.suppress(TimeoutError):
        async with asyncio.timeout(seconds):
            await worker.run(1)


async def test_a_worker_waits_for_a_question_that_is_ready_soon(pool):
    await new_run(pool, 1)
    replies = iter([targets.Busy("HTTP 429", 0.3), None])

    async def ask(task):
        if error := next(replies):
            raise error
        return {"answer": "second time"}

    await quick(pool, ask, patience_seconds=5).run(1, exit_when_idle=True)
    assert await states(pool) == {"done": 1}


async def test_a_stopped_worker_gives_its_question_back(pool):
    await new_run(pool, 1)
    started = asyncio.Event()

    async def ask(task):
        started.set()
        await asyncio.sleep(60)

    running = asyncio.create_task(quick(pool, ask).run(1))
    await started.wait()
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    assert await states(pool) == {"waiting": 1}


async def test_open_questions_of_a_cancelled_run_are_not_asked(pool):
    run_id = await new_run(pool, 2)
    task = await queue.take(pool, 60)
    await db.cancel_run(pool, run_id)
    await queue.put_back(pool, task)
    assert await queue.take(pool, 60) is None
    assert await states(pool) == {"cancelled": 2}


# --- what the worker does with each kind of error ---

async def outcome(pool, error, target="ask-zico"):
    run_id = await new_run(pool, 1, target)
    calls = []

    async def ask(task):
        calls.append(task)
        raise error

    await quick(pool, ask).run(1, exit_when_idle=True)
    return len(calls), (await db.get_results(pool, run_id))[0]


async def test_three_missing_replies_are_scored_as_no_reply(pool):
    error = targets.NoReply("down")
    error.duration_ms = 7
    calls, row = await outcome(pool, error)
    assert (calls, row["state"]) == (3, "done")
    assert (row["result"]["answer_mode"], row["result"]["duration_ms"]) == ("no_reply", 7)


async def test_a_pattern_without_replies_fails(pool):
    calls, row = await outcome(pool, targets.NoReply("down"), "single")
    assert (calls, row["state"], row["error"]) == (3, "failed", "down")


@pytest.mark.parametrize("error", [targets.Refused("HTTP 400"), KeyError("bug")])
async def test_errors_that_will_not_go_away_fail_at_once(pool, error):
    calls, row = await outcome(pool, error)
    assert (calls, row["state"]) == (1, "failed")


async def test_a_busy_service_costs_no_try(pool):
    calls, row = await outcome(pool, targets.Busy("HTTP 429"))
    assert (calls, row["state"], row["error"]) == (1, "waiting", "HTTP 429")
    assert await pool.fetchval("SELECT no_replies FROM tasks") == 0


async def test_a_refused_key_stops_the_worker_and_fails_nothing(pool):
    await new_run(pool, 3)

    async def ask(task):
        raise targets.WrongSettings("refused")

    with pytest.raises(ExceptionGroup):
        await quick(pool, ask).run(2)
    assert await states(pool) == {"waiting": 3}


# --- limits ---

def small_limit(pool, per_day=2, per_minute=60_000):
    return limits.Limits(pool, [limits.Limit("ask-zico", per_day, per_minute, "UTC")])


async def test_a_spent_limit_pauses_the_run_and_it_resumes_after_the_reset(pool):
    run_id = await new_run(pool, 5)
    shared = small_limit(pool)

    async def ask(task):
        await shared.wait_for_turn("ask-zico")
        return {"answer": "x"}

    await quick(pool, ask).run(2, exit_when_idle=True)
    run = await db.get_run(pool, run_id)
    assert (run["done"], run["waiting"], run["failed"]) == (2, 3, 0)
    tomorrow = datetime.datetime.now(datetime.UTC).date() + datetime.timedelta(days=1)
    assert run["all_wait"] and run["next_at"].date() == tomorrow

    for day in (2, 1):  # make the next two days come
        await pool.execute("UPDATE call_limits SET day = day - 1")
        await pool.execute("UPDATE tasks SET not_before = now() WHERE state = 'waiting'")
        await quick(pool, ask).run(2, exit_when_idle=True)
    assert await states(pool) == {"done": 5}


async def test_many_workers_never_pass_the_daily_limit(pool):
    results = await asyncio.gather(*(small_limit(pool, 7).wait_for_turn("ask-zico") for _ in range(30)), return_exceptions=True)
    assert sum(result is None for result in results) == 7
    assert sum(isinstance(result, limits.LimitSpent) for result in results) == 23


async def test_calls_are_spread_over_the_minute(pool):
    shared, times = small_limit(pool, 100, 600), []  # one call each 0.1 s

    async def call():
        await shared.wait_for_turn("ask-zico")
        times.append(time.perf_counter())

    await asyncio.gather(*(call() for _ in range(5)))
    assert times[-1] - times[0] >= 0.35


async def test_the_day_ends_in_the_time_zone_of_the_service(pool):
    shared = limits.Limits(pool, [limits.Limit("gemini", 1, 60, "America/Los_Angeles")])
    spent = await shared.mark_spent("gemini")
    with pytest.raises(limits.LimitSpent):
        await shared.wait_for_turn("gemini")
    local = await pool.fetchval("SELECT to_char($1::timestamptz AT TIME ZONE 'America/Los_Angeles', 'HH24:MI')", spent.until)
    assert local == "00:01"


# --- the two targets, over HTTP with made-up replies ---

GOOD_REPLY = {
    "answer": "In the liturgy.", "answer_language": "en", "debug": {"answer": {"mode": "model"}},
    "citations": [{"url": "https://example.test/a"}], "retrieved_chunks": [{"url": "https://example.test/a"}, {"url": "https://example.test/b"}]}


def fallback(reason):
    return {"answer": "sorry", "debug": {"answer": {"mode": "fallback", "reason": reason}}}


async def ask_zico(pool, respond):
    await new_run(pool, 1)
    task = await queue.take(pool, 60)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
        return await targets.AskZico("https://zico.test/", "secret", small_limit(pool), http)(task)


async def test_ask_zico_keeps_what_the_scorer_reads(pool):
    sent = []

    def respond(request):
        sent.append(request)
        return httpx.Response(200, json=GOOD_REPLY)

    result = await ask_zico(pool, respond)
    assert json.loads(sent[0].content) == {"conversation_id": "holdout-q1", "message": "question 1", "locale": "en"}
    assert sent[0].headers["x-assistant-eval-token"] == "secret"
    assert isinstance(result.pop("duration_ms"), int)
    assert result == {"answer": "In the liturgy.", "answer_mode": "model", "answer_language": "en",
                      "citation_urls": ["https://example.test/a"], "retrieved_urls": ["https://example.test/a", "https://example.test/b"]}


@pytest.mark.parametrize("status, body, error", [
    (200, fallback("evaluation_daily_quota"), limits.LimitSpent),
    (200, fallback("model_quota"), targets.Busy),
    (200, fallback("model_provider_error"), targets.NoReply),
    (503, {"error": "translation_unavailable"}, targets.NoReply),
    (429, {"error": "slow_down"}, targets.Busy),
    (401, {"error": "unauthorized"}, targets.WrongSettings),
    (400, {"error": "invalid_request"}, targets.Refused),
])
async def test_each_bad_reply_has_its_own_meaning(pool, status, body, error):
    with pytest.raises(error):
        await ask_zico(pool, lambda request: httpx.Response(status, json=body))


async def test_a_refused_language_is_a_result(pool):
    result = await ask_zico(pool, lambda request: httpx.Response(400, json={"error": "unsupported_language", "answer_language": "ar"}))
    assert result["answer_mode"] == "unsupported_language"


class FakeServer:
    """A local server. `respond(path, body)` returns (status, reply)."""

    def __init__(self, respond):
        self.paths = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                outer.paths.append((self.path, body))
                status, reply = respond(self.path, body)
                data = json.dumps(reply).encode()
                with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                    self.send_response(status)
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()


def pattern_limits(pool, gemini_per_day=100):
    return limits.Limits(pool, [limits.Limit("ask-zico", 100, 60_000, "UTC"), limits.Limit("gemini", gemini_per_day, 60_000, "America/Los_Angeles")])


async def test_a_paused_pattern_does_not_pay_twice_for_its_calls(pool, tmp_path, monkeypatch):
    chunk = {"chunk_id": "1", "title": "t", "section": None, "content_type": "article", "url": "https://example.test/a", "text": "text", "semanticDomain": "taqs"}

    def respond(path, body):
        if "retrieval_only" in body:
            return 200, {"confidence": "retrieval_only", "retrieved_chunks": [chunk]}
        # First the answer, then the evaluator's verdict.
        value = ({"problems": "", "supported": True, "complete": True} if "draft_answer" in body["contents"][0]["parts"][0]["text"]
                 else {"status": "ANSWERED", "answer": "The Epistle is read.", "confidence": "high", "cited_chunk_ids": ["C1"]})
        return 200, {"candidates": [{"content": {"role": "model", "parts": [{"text": json.dumps(value)}]}}]}

    monkeypatch.setattr(targets.run_patterns.time, "sleep", lambda seconds: None)
    run_id = await new_run(pool, 1, "evaluator")
    with FakeServer(respond) as server:
        monkeypatch.setattr(targets.run_patterns, "GEMINI", f"{server.url}/gemini")
        ask = targets.Patterns(server.url, "secret", "key", pattern_limits(pool, gemini_per_day=1), tmp_path)
        await quick(pool, ask).run(1, exit_when_idle=True)
        assert await states(pool) == {"waiting": 1}
        await pool.execute("UPDATE call_limits SET day = day - 1")
        await pool.execute("UPDATE tasks SET not_before = now()")
        await quick(pool, ask).run(1, exit_when_idle=True)
    row = (await db.get_results(pool, run_id))[0]
    assert (row["state"], row["result"]["answer"], row["result"]["calls"]) == ("done", "The Epistle is read.", 2)
    assert len(server.paths) == 3  # one search, one answer, one check


async def test_gemini_says_its_day_is_over(pool, tmp_path, monkeypatch):
    def respond(path, body):
        if "retrieval_only" in body:
            return 200, {"confidence": "retrieval_only", "retrieved_chunks": []}
        return 429, {"error": {"details": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}}

    monkeypatch.setattr(targets.run_patterns.time, "sleep", lambda seconds: None)
    await new_run(pool, 2, "single")
    with FakeServer(respond) as server:
        monkeypatch.setattr(targets.run_patterns, "GEMINI", f"{server.url}/gemini")
        ask = targets.Patterns(server.url, "secret", "key", pattern_limits(pool), tmp_path)
        await quick(pool, ask).run(1, exit_when_idle=True)
    assert await states(pool) == {"waiting": 2}
    assert sum(path == "/gemini" for path, _ in server.paths) == 1


# --- the real program ---

def start_program(database_url, server):
    settings = {"DATABASE_URL": database_url, "ASK_ZICO_URL": server.url, "ASSISTANT_EVAL_TOKEN": "secret", "ASK_ZICO_PER_MINUTE": "60000", "EVAL_RUNNER_LEASE_SECONDS": "1"}
    return subprocess.Popen([sys.executable, "-m", "eval_runner.worker"], cwd=EVALS / "runner", env={**os.environ, **settings})


async def wait_until(check, seconds=30):
    async with asyncio.timeout(seconds):
        while not await check():
            await asyncio.sleep(0.05)


async def test_killing_the_worker_halfway_loses_and_repeats_nothing(pool, database_url):
    run_id = await new_run(pool, 20)

    def respond(path, body):
        time.sleep(0.1)
        return 200, {**GOOD_REPLY, "answer": body["message"]}

    async def done(count):
        return (await states(pool)).get("done", 0) >= count

    with FakeServer(respond) as server:
        first = start_program(database_url, server)
        try:
            await wait_until(lambda: done(5))
        finally:
            first.kill()
            first.wait()
        before = await pool.fetch("SELECT question_id, finished_at FROM tasks WHERE state = 'done' ORDER BY position")
        assert 5 <= len(before) < 20
        second = start_program(database_url, server)
        try:
            await wait_until(lambda: done(20))
        finally:
            second.send_signal(signal.SIGTERM)
            assert second.wait(10) == 0
    rows = await db.get_results(pool, run_id)
    assert [row["result"]["answer"] for row in rows] == [f"question {n}" for n in range(1, 21)]
    after = {row["question_id"]: row["finished_at"] for row in await pool.fetch("SELECT question_id, finished_at FROM tasks")}
    assert all(after[row["question_id"]] == row["finished_at"] for row in before)  # kept as they were
    assert len(server.paths) <= 22  # at most the two open questions were asked again


async def test_the_same_replies_get_the_same_record_as_in_the_holdout_tool(pool, tmp_path):
    """Both tools ask one server the same questions. What they keep for the scorer must be equal."""
    replies = {
        "answered": (200, GOOD_REPLY),
        "declined": (200, {**GOOD_REPLY, "answer": "I don't know.", "citations": [], "debug": {"answer": {"mode": "handoff"}}}),
        "language": (400, {"error": "unsupported_language", "answer_language": "ar"}),
        "bare": (200, {}),
    }
    items = [{"id": f"{pair}-{locale}", "pair_id": pair, "locale": locale, "query": name, "kind": kind, "expected_slugs": ["a"] if kind == "answerable" else []}
             for pair, kind, names in (("one", "answerable", ("answered", "declined")), ("two", "unanswerable", ("language", "bare")))
             for locale, name in zip(("ar", "en"), names, strict=True)]
    (tmp_path / "questions.jsonl").write_text("\n".join(map(json.dumps, items)))
    (tmp_path / "protocol.json").write_text(json.dumps({"id": "t", "questions": "questions.jsonl", "top_k": 5, "gates": [{"metric": "no_reply", "max": 0}]}))
    run_id, _ = await db.create_run(pool, "key", QuestionSet("t", "hash", items), "ask-zico")
    commit = "a" * 40

    with FakeServer(lambda path, body: replies[body["message"]]) as server:
        tool = ["node", str(EVALS.parent / "tools" / "holdout-eval.mjs")]
        subprocess.run([*tool, "freeze", str(tmp_path), "--worker-commit", commit], check=True)
        command = [*tool, "run", str(tmp_path), "--worker-commit", commit, "--delay-ms", "0", "--endpoint", f"{server.url}/api/assistant/message"]
        await asyncio.to_thread(subprocess.run, command, check=True, env={**os.environ, "ASSISTANT_EVAL_TOKEN": "secret"})
        from_tool, server.paths[:] = list(server.paths), []
        async with httpx.AsyncClient() as http:
            await quick(pool, targets.AskZico(server.url, "secret", small_limit(pool, 10), http)).run(1, exit_when_idle=True)
        assert server.paths == from_tool

    def without_time(record):
        return {name: value for name, value in record.items() if name != "duration_ms"}

    theirs = json.loads((tmp_path / "run.json").read_text("utf-8"))["responses"]
    ours = {row["question_id"]: row["result"] for row in await db.get_results(pool, run_id)}
    assert len(ours) == 4
    assert {name: without_time(record) for name, record in ours.items()} == {name: without_time(record) for name, record in theirs.items()}
