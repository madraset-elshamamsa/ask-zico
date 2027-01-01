"""Asks one question, either to the deployed assistant or to one of the patterns in evals/patterns.

Each target returns a result to store or raises one of the errors below.
"""
import asyncio
import json
import pathlib
import sys
import time
import urllib.error

import httpx

from eval_runner.questions import EVALS

sys.path.append(str(EVALS / "patterns"))
import run_patterns  # noqa: E402

ASK_ZICO, GEMINI = "ask-zico", "gemini"
ASK_TIMEOUT = 120


class NoReply(Exception):
    """The service did not answer. It counts toward the three tries of a question."""

    duration_ms = None


class Busy(Exception):
    """The service asks us to come back later. It says nothing about the question."""

    def __init__(self, message, seconds=60):
        super().__init__(message)
        self.seconds = seconds


class Refused(Exception):
    """The service will never accept this question."""


class WrongSettings(Exception):
    """A key or token was refused, so every question would fail."""


def check_status(service, status, detail):
    if status in (401, 403):
        raise WrongSettings(f"{service} refused our key or token (HTTP {status})")
    if status == 429:
        raise Busy(f"{service}: HTTP 429")
    if status >= 500 or status == 408:
        raise NoReply(f"{service}: HTTP {status} {detail}".strip())
    if status >= 400:
        raise Refused(f"{service}: HTTP {status} {detail}".strip())


async def check_fallback(limits, body):
    """The Worker answers HTTP 200 with a fallback when a limit is spent or its model failed."""
    answer = (body.get("debug") or {}).get("answer") or {}
    if answer.get("mode") != "fallback":
        return
    reason = str(answer.get("reason"))
    if reason == "evaluation_daily_quota":
        raise await limits.mark_spent(ASK_ZICO)
    if "quota" in reason:  # the Worker's own model limit, which resets at another time
        raise Busy(f"{ASK_ZICO}: {reason}", 3600)
    raise NoReply(f"{ASK_ZICO}: service fallback: {reason}")


def elapsed(started):
    return round((time.perf_counter() - started) * 1000)


class AskZico:
    """Sends the same request and keeps the same fields as tools/holdout-eval.mjs, so its scorer can read them."""

    def __init__(self, url, token, limits, http):
        self.url, self.token, self.limits, self.http = url.rstrip("/"), token, limits, http

    async def __call__(self, task):
        await self.limits.wait_for_turn(ASK_ZICO)
        started = time.perf_counter()
        try:
            return await self.ask(task.question, started)
        except NoReply as error:
            error.duration_ms = elapsed(started)
            raise

    async def ask(self, question, started):
        try:
            async with asyncio.timeout(ASK_TIMEOUT):
                reply = await self.http.post(
                    f"{self.url}/api/assistant/message", headers={"x-assistant-eval-token": self.token}, timeout=ASK_TIMEOUT,
                    json={"conversation_id": f"holdout-{question['id']}", "message": question["query"], "locale": question["locale"]})
            body = reply.json()
            if not isinstance(body, dict):
                raise ValueError
        except (httpx.HTTPError, TimeoutError, ValueError) as error:
            raise NoReply(f"{ASK_ZICO}: {type(error).__name__}") from None
        duration = elapsed(started)
        # Misreading the question's language is the assistant's mistake, so it is a result.
        refused_language = reply.status_code == 400 and body.get("error") == "unsupported_language"
        if not refused_language:
            check_status(ASK_ZICO, reply.status_code, str(body.get("error", "")))
            await check_fallback(self.limits, body)
        return {
            "duration_ms": duration,
            "answer": body.get("answer") or "",
            "answer_mode": "unsupported_language" if refused_language else ((body.get("debug") or {}).get("answer") or {}).get("mode"),
            "answer_language": body.get("answer_language"),
            "citation_urls": [citation["url"] for citation in body.get("citations") or []],
            "retrieved_urls": [chunk["url"] for chunk in body.get("retrieved_chunks") or []],
        }


class Patterns:
    """Runs a pattern in a thread, because that code waits for each call.

    Replies are kept on disk for each run. A question that stops halfway does not pay again for the
    calls it already made.
    """

    def __init__(self, url, token, gemini_key, limits, cache):
        self.url, self.token, self.gemini_key, self.limits, self.cache = url, token, gemini_key, limits, pathlib.Path(cache)

    async def __call__(self, task):
        return await asyncio.to_thread(self.ask, task, asyncio.get_running_loop())

    def ask(self, task, loop):
        client = LimitedClient(self, self.cache / str(task.run_id), loop)
        chunks = client.search(task.question["query"])["chunks"]
        trace = run_patterns.Trace(client, max_tokens=1000)
        result, final_chunks = run_patterns.PATTERNS[task.target](trace, task.question, chunks)
        return {
            **result, "retrieved": list(dict.fromkeys(chunk["url"] for chunk in final_chunks)), "calls": trace.calls, "searches": trace.searches,
            "tokens_in": trace.tokens_in, "tokens_out": trace.tokens_out, "model_seconds": round(trace.model_seconds, 2),
            "search_seconds": round(trace.search_seconds, 2), "steps": trace.steps}


class LimitedClient(run_patterns.Client):
    """The patterns' own client, with the shared limits in front of each call and this module's errors."""

    TRIES = 3

    def __init__(self, settings, cache, loop):
        self.key, self.token, self.url = settings.gemini_key, settings.token, settings.url.rstrip("/")
        self.limits, self.loop, self.cache = settings.limits, loop, cache
        self.cache.mkdir(parents=True, exist_ok=True)
        self.model_gap, self.last_model, self.new_searches, self.max_searches = 0, 0.0, 0, float("inf")

    def wait(self, coroutine):
        return asyncio.run_coroutine_threadsafe(coroutine, self.loop).result()

    def _retrying(self, what, url, headers, payload, timeout):
        service = GEMINI if what == "Gemini" else ASK_ZICO
        for attempt in range(1, self.TRIES + 1):
            self.wait(self.limits.wait_for_turn(service))
            try:
                try:
                    reply = self._post(url, headers, payload, timeout)
                except urllib.error.HTTPError as error:
                    detail = error.read().decode("utf-8", "replace")
                    if service == GEMINI and error.code == 429 and "PerDay" in detail:
                        raise self.wait(self.limits.mark_spent(GEMINI)) from None
                    if "API_KEY_INVALID" in detail:
                        raise WrongSettings(f"{service} refused our key") from None
                    check_status(service, error.code, detail[:300])
                    raise
                except (OSError, ValueError) as error:
                    raise NoReply(f"{service}: {type(error).__name__}") from None
                if service == ASK_ZICO:
                    self.wait(check_fallback(self.limits, reply["body"]))
                return reply
            except NoReply:
                if attempt == self.TRIES:
                    raise
