import contextlib
import json
import os
import uuid

import asyncpg
import httpx
import pytest

from eval_runner.api import create_app

ADMIN_URL = os.environ.get("TEST_DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/postgres")
TOKEN = "test-token"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def database_url():
    """A new, empty database for each test, on a real Postgres server."""
    name = f"eval_runner_{uuid.uuid4().hex}"
    admin = await asyncpg.connect(ADMIN_URL)
    await admin.execute(f"CREATE DATABASE {name}")
    try:
        yield ADMIN_URL.rsplit("/", 1)[0] + f"/{name}"
    finally:
        await admin.execute(f"DROP DATABASE {name} WITH (FORCE)")
        await admin.close()


@pytest.fixture
def evals_folder(tmp_path):
    for name in ("small", "holdout"):
        folder = tmp_path / name
        folder.mkdir()
        lines = [json.dumps({"id": f"q{n}", "query": f"سؤال {n}", "locale": "ar"}, ensure_ascii=False) for n in range(1, 4)]
        (folder / "questions.jsonl").write_text("\n".join(lines) + "\n", "utf-8")
    (tmp_path / "holdout" / "lock.json").write_text("{}")
    return tmp_path


@contextlib.asynccontextmanager
async def running(app, token=TOKEN):
    async with app.router.lifespan_context(app):
        headers = {"authorization": f"Bearer {token}"} if token else {}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://test", headers=headers) as client:
            yield client


@pytest.fixture
async def app(database_url, evals_folder):
    return create_app(database_url, TOKEN, evals_folder)


@pytest.fixture
async def client(app):
    async with running(app) as client:
        yield client
