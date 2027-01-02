"""HTTP API: start a run, follow it, read its results, cancel it.

    uvicorn --factory eval_runner.api:create_app
"""
import contextlib
import datetime
import os
import secrets
import typing
import uuid

import fastapi
import pydantic
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from eval_runner import db, questions

# ask-zico asks the deployed assistant. The others are the patterns in evals/patterns.
Target = typing.Literal["ask-zico", "single", "retry", "evaluator", "routing", "agent", "graph"]


class RunRequest(pydantic.BaseModel):
    model_config = pydantic.ConfigDict(extra="forbid")
    question_set: str
    target: Target


class Counts(pydantic.BaseModel):
    total: int
    waiting: int
    taken: int
    done: int
    failed: int
    cancelled: int


class Run(pydantic.BaseModel):
    id: uuid.UUID
    question_set: str
    questions_sha256: str
    target: Target
    created_at: datetime.datetime
    state: typing.Literal["waiting", "running", "paused", "finished", "cancelled"]
    resumes_at: datetime.datetime | None
    questions: Counts


class Result(pydantic.BaseModel):
    question_id: str
    state: str
    result: dict | None
    error: str | None


def describe(row):
    counts = Counts(**{name: row[name] for name in Counts.model_fields})
    if counts.waiting + counts.taken == 0:
        state = "cancelled" if counts.cancelled else "finished"
    elif row["all_wait"] and counts.taken == 0:
        state = "paused"  # a limit is spent, or a question waits for its next try
    else:
        state = "waiting" if counts.waiting == counts.total else "running"
    return Run(**{name: row[name] for name in ("id", "question_set", "questions_sha256", "target", "created_at")}, state=state, resumes_at=row["next_at"] if state == "paused" else None, questions=counts)


def create_app(database_url=None, token=None, evals_folder=questions.EVALS):
    database_url = database_url or os.environ.get("DATABASE_URL")
    token = token or os.environ.get("EVAL_RUNNER_TOKEN")
    if not database_url or not token:
        raise RuntimeError("Set DATABASE_URL and EVAL_RUNNER_TOKEN first.")

    @contextlib.asynccontextmanager
    async def lifespan(app):
        async with await db.open_pool(database_url) as pool:
            await db.migrate(pool)
            app.state.pool = pool
            yield

    def check_token(given: typing.Annotated[HTTPAuthorizationCredentials | None, fastapi.Depends(HTTPBearer(auto_error=False))]):
        if given is None or not secrets.compare_digest(given.credentials.encode(), token.encode()):
            raise fastapi.HTTPException(401, "Missing or wrong token.", {"WWW-Authenticate": "Bearer"})

    async def get_pool(request: fastapi.Request):
        await db.check(request.app.state.pool)
        return request.app.state.pool

    Pool = typing.Annotated[object, fastapi.Depends(get_pool)]

    async def find(pool, run_id):
        row = await db.get_run(pool, run_id)
        if row is None:
            raise fastapi.HTTPException(404, "There is no run with this id.")
        return describe(row)

    app = fastapi.FastAPI(title="Ask Zico eval runner", lifespan=lifespan)
    runs = fastapi.APIRouter(prefix="/runs", dependencies=[fastapi.Depends(check_token)])

    @app.get("/health")
    async def health(pool: Pool):
        return {"status": "ok"}

    @runs.post("", status_code=201, responses={200: {"model": Run, "description": "This key already started the run"}})
    async def start(body: RunRequest, response: fastapi.Response, pool: Pool,
                    idempotency_key: typing.Annotated[str, fastapi.Header(min_length=1, max_length=200)]) -> Run:
        try:
            question_set = questions.load(body.question_set, evals_folder)
        except questions.UnknownSet:
            raise fastapi.HTTPException(404, "There is no question set with this name.") from None
        except questions.FrozenHoldout:
            raise fastapi.HTTPException(409, "This set is a frozen holdout. Run it with tools/holdout-eval.mjs.") from None
        except questions.InvalidSet:
            raise fastapi.HTTPException(422, "This set is empty, or its question ids are missing or repeated.") from None
        try:
            run_id, created = await db.create_run(pool, idempotency_key, question_set, body.target)
        except db.KeyReused:
            raise fastapi.HTTPException(409, "This Idempotency-Key already started a run with other settings or questions.") from None
        if not created:
            response.status_code = 200
        return await find(pool, run_id)

    @runs.get("/{run_id}")
    async def read(run_id: uuid.UUID, pool: Pool) -> Run:
        return await find(pool, run_id)

    @runs.get("/{run_id}/results")
    async def results(run_id: uuid.UUID, pool: Pool) -> list[Result]:
        await find(pool, run_id)
        return [Result(**row) for row in await db.get_results(pool, run_id)]

    @runs.post("/{run_id}/cancel")
    async def cancel(run_id: uuid.UUID, pool: Pool) -> Run:
        await find(pool, run_id)
        await db.cancel_run(pool, run_id)
        return await find(pool, run_id)

    app.include_router(runs)
    return app
