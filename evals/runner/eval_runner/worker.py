"""Takes questions from the queue, asks them and stores the results.

    python -m eval_runner.worker [--exit-when-idle]
"""
import argparse
import asyncio
import contextlib
import logging
import os
import signal
import sys

import asyncpg
import httpx

from eval_runner import db, limits, queue, targets

log = logging.getLogger("eval_runner.worker")
NO_REPLY = {"answer": "", "answer_mode": "no_reply", "answer_language": None, "citation_urls": [], "retrieved_urls": []}


class Worker:
    def __init__(self, pool, ask, lease_seconds=120, retry_seconds=30, poll_seconds=5, patience_seconds=120):
        """`ask` takes a Task and returns its result, or raises one of the errors in targets.py."""
        self.pool, self.ask = pool, ask
        self.patience_seconds = patience_seconds
        self.lease_seconds, self.retry_seconds, self.poll_seconds = lease_seconds, retry_seconds, poll_seconds

    async def run(self, concurrency=2, exit_when_idle=False):
        async with asyncio.TaskGroup() as group:
            for _ in range(concurrency):
                group.create_task(self.loop(exit_when_idle))

    async def loop(self, exit_when_idle):
        while True:
            task = await queue.take(self.pool, self.lease_seconds)
            if task:
                await self.handle(task)
            elif exit_when_idle and not await queue.due_within(self.pool, self.patience_seconds):
                return
            else:
                await asyncio.sleep(self.poll_seconds)

    async def handle(self, task):
        """Ask one question. Whatever happens, the question ends up stored, failed or back in the queue."""
        pool = self.pool
        try:
            result = await self.ask_with_lease(task)
            kept = await queue.store(pool, task, result)
            outcome = "done"
        except LostLease:
            kept, outcome = False, ""
        except limits.LimitSpent as error:
            kept = await queue.put_back(pool, task, str(error), until=error.until)
            outcome = f"waits until {error.until:%Y-%m-%d %H:%M %Z}: {error}"
        except targets.Busy as error:
            kept = await queue.put_back(pool, task, str(error), wait_seconds=error.seconds)
            outcome = f"waits {error.seconds} s: {error}"
        except targets.NoReply as error:
            kept, outcome = await self.no_reply(task, error), f"no reply {task.no_replies + 1}: {error}"
        except targets.Refused as error:
            kept, outcome = await queue.fail(pool, task, str(error)), f"failed: {error}"
        except (targets.WrongSettings, asyncio.CancelledError) as error:
            # Not the question's fault, so give it back at once and stop.
            with contextlib.suppress(Exception):
                await asyncio.shield(queue.put_back(pool, task, str(error) or None))
            raise
        except (asyncpg.PostgresError, asyncpg.InterfaceError, OSError):
            raise  # The database is gone, so nothing can be written. The lease brings the question back.
        except Exception as error:
            log.exception("%s: unexpected error", task.question_id)
            kept, outcome = await queue.fail(pool, task, f"unexpected {type(error).__name__}"), "failed"
        log.info("%s %s", task.question_id, outcome if kept else "was given to another worker, so this reply is dropped")

    async def no_reply(self, task, error):
        if task.no_replies + 1 < queue.MAX_NO_REPLIES:
            return await queue.put_back(self.pool, task, str(error), wait_seconds=self.retry_seconds * (task.no_replies + 1), no_reply=True)
        if task.target == targets.ASK_ZICO:  # a visitor would see no answer either, so it is scored as one
            return await queue.store(self.pool, task, {"duration_ms": error.duration_ms, **NO_REPLY})
        return await queue.fail(self.pool, task, str(error))

    async def ask_with_lease(self, task):
        """Renew the lease while the question is being asked. Stop if another worker has it now."""
        asking = asyncio.ensure_future(self.ask(task))
        try:
            while True:
                done, _ = await asyncio.wait([asking], timeout=self.lease_seconds / 4)
                if done:
                    return asking.result()
                if not await queue.renew(self.pool, task, self.lease_seconds):
                    raise LostLease
        finally:
            asking.cancel()


class LostLease(Exception):
    pass


def setting(name, default=None):
    value = os.environ.get(name) or default
    if value is None:
        raise SystemExit(f"Set {name} first.")
    return value


def set_up_logging():
    # Lambda has its own log handler, and then basicConfig does nothing. So set the level separately.
    logging.basicConfig(format="%(asctime)s %(message)s")
    logging.getLogger().setLevel(logging.INFO)
    logging.getLogger("httpx").setLevel(logging.WARNING)  # it logs the Worker's address


async def main(exit_when_idle):
    async with await db.open_pool(setting("DATABASE_URL")) as pool, httpx.AsyncClient() as http:
        await db.migrate(pool)
        shared = limits.Limits(pool, [
            limits.Limit(targets.ASK_ZICO, int(setting("ASK_ZICO_PER_DAY", "200")), int(setting("ASK_ZICO_PER_MINUTE", "15")), "UTC"),
            limits.Limit(targets.GEMINI, int(setting("GEMINI_PER_DAY", "500")), int(setting("GEMINI_PER_MINUTE", "13")), "America/Los_Angeles"),
        ])
        url, token = setting("ASK_ZICO_URL"), setting("ASSISTANT_EVAL_TOKEN")
        ask_zico = targets.AskZico(url, token, shared, http)
        patterns = targets.Patterns(url, token, os.environ.get("GEMINI_API_KEY"), shared, setting("EVAL_RUNNER_CACHE", ".cache"))

        async def ask(task):
            if task.target == targets.ASK_ZICO:
                return await ask_zico(task)
            if not patterns.gemini_key:
                raise targets.WrongSettings("Set GEMINI_API_KEY to run a pattern.")
            return await patterns(task)

        lease = float(setting("EVAL_RUNNER_LEASE_SECONDS", "120"))
        await Worker(pool, ask, lease).run(int(setting("EVAL_RUNNER_CONCURRENCY", "2")), exit_when_idle)


async def run_for(seconds):
    """Work until no question is ready, or stop after some seconds. Returns whether nothing was left to ask."""
    try:
        async with asyncio.timeout(seconds):
            await main(exit_when_idle=True)
        return True
    except TimeoutError:  # the worker has put its open questions back
        return False


async def run_until_stopped(exit_when_idle):
    """Docker stops a container with SIGTERM. Cancelling lets the worker put its questions back first."""
    current = asyncio.current_task()
    with contextlib.suppress(NotImplementedError):  # Windows has no signal handlers here
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, current.cancel)
    await main(exit_when_idle)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Ask the queued questions.")
    parser.add_argument("--exit-when-idle", action="store_true", help="stop when no question is ready or will be soon")
    set_up_logging()
    problem = None
    try:
        asyncio.run(run_until_stopped(parser.parse_args().exit_when_idle))
    except* targets.WrongSettings as group:
        problem = str(group.exceptions[0])
    except* (KeyboardInterrupt, asyncio.CancelledError):
        pass
    sys.exit(problem)
