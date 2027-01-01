# Eval runner

Runs Ask Zico's evaluations from a queue in Postgres, so a run can survive a crash and carry on after a
daily limit.

**Status:** the API and the database are here. The worker that asks the questions is not built yet, so a
new run stays in `waiting`.

## How it works

```
you ──> API (FastAPI) ──> Postgres <──> worker (next) ──> Ask Zico and Gemini
```

- Starting a run copies every question into the `tasks` table. That table is the queue. A few hundred
  questions a day do not need Celery or Redis.
- The state of a run is counted from its questions each time it is read, so the two cannot disagree.
- `POST /runs` needs an `Idempotency-Key`. Sending the same request twice returns the same run, also when
  both arrive at once. Reusing a key for a different run is refused.
- A frozen holdout (a folder with `lock.json`) is refused. It may run only once, with
  [`tools/holdout-eval.mjs`](../../docs/evaluation.md).

| Route | What it does |
| --- | --- |
| `POST /runs` | Start a run of a question set against a target |
| `GET /runs/{id}` | State and number of questions in each state |
| `GET /runs/{id}/results` | One row per question, in order |
| `POST /runs/{id}/cancel` | Stop the questions that have not started |
| `GET /health` | Checks the database. Needs no token |

`target` is `ask-zico` (the deployed assistant) or one of the [patterns](../patterns/README.md): `single`,
`retry`, `evaluator`, `routing`, `agent`, `graph`.

## Run it

You need [uv](https://docs.astral.sh/uv/) and a Postgres server. In this folder:

```sh
export DATABASE_URL=postgresql://user:password@localhost:5432/evals
export EVAL_RUNNER_TOKEN=choose-a-long-random-value
uv run uvicorn --factory eval_runner.api:create_app

curl -X POST localhost:8000/runs -H "Authorization: Bearer $EVAL_RUNNER_TOKEN" \
  -H "Idempotency-Key: site-pages-1" -H "Content-Type: application/json" \
  -d '{"question_set": "site-pages", "target": "ask-zico"}'
```

The API creates its own tables when it starts. Keep it on your own machine: it has one shared token and
no HTTPS.

## Tests

They need a real Postgres server and create a new database for each test.

```sh
export TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres
uv run pytest
```
