import asyncio
import os
import subprocess
import sys
import types

import pytest

from eval_runner import aws, db
from test_worker import GOOD_REPLY, FakeServer, new_run, states

pytestmark = pytest.mark.anyio


@pytest.fixture
def parameters(monkeypatch):
    """A made-up Parameter Store with two pages of results."""
    values = {}

    class Ssm:
        def get_paginator(self, name):
            assert name == "get_parameters_by_path"
            return self

        def paginate(self, Path, WithDecryption):
            assert WithDecryption
            found = [{"Name": name, "Value": value} for name, value in values.items() if name.startswith(Path)]
            return [{"Parameters": found[:1]}, {"Parameters": found[1:]}]

    monkeypatch.setattr(aws.boto3, "client", lambda name: Ssm())
    monkeypatch.setattr(os, "environ", os.environ | {"SETTINGS_PATH": "/eval-runner/worker/"})
    return values


@pytest.mark.parametrize("seconds, finished, state", [(60, True, "done"), (1.5, False, "waiting")])
async def test_the_worker_stops_before_lambda_does(database_url, parameters, seconds, finished, state):
    async with await db.open_pool(database_url) as pool:
        await db.migrate(pool)
        await new_run(pool, 2)

        def respond(path, body):
            if not finished:
                asyncio.run(asyncio.sleep(3))
            return 200, GOOD_REPLY

        with FakeServer(respond) as server:
            parameters.update({"/eval-runner/worker/DATABASE_URL": database_url, "/eval-runner/worker/ASK_ZICO_URL": server.url,
                               "/eval-runner/worker/ASSISTANT_EVAL_TOKEN": "secret", "/eval-runner/worker/ASK_ZICO_PER_MINUTE": "60000",
                               "/eval-runner/api/EVAL_RUNNER_TOKEN": "not for the worker"})
            context = types.SimpleNamespace(get_remaining_time_in_millis=lambda: (seconds + aws.SPARE_SECONDS) * 1000)
            assert await asyncio.to_thread(aws.work, {}, context) == {"finished": finished}
        assert await states(pool) == {state: 2}
        assert "EVAL_RUNNER_TOKEN" not in os.environ


async def test_the_api_starts_with_its_own_secrets(parameters):
    parameters["/eval-runner/worker/DATABASE_URL"] = "postgresql://nowhere"
    with pytest.raises(RuntimeError):
        aws.create_app()
    parameters["/eval-runner/worker/EVAL_RUNNER_TOKEN"] = "token"
    assert aws.create_app()


def test_the_worker_logs_each_question_on_lambda():
    """Lambda adds its own handler to the root logger before the code starts."""
    script = """
import logging
logging.getLogger().addHandler(logging.StreamHandler())
from eval_runner import worker
worker.set_up_logging()
worker.log.info("h1-001-ar done")
logging.getLogger("httpx").info("https://worker.example")
"""
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, check=True)
    assert result.stderr == "h1-001-ar done\n"
