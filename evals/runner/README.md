# Eval runner

Runs Ask Zico's evaluations from a queue in Postgres, so a run can survive a crash and carry on after a
daily limit.

The first full run asked live Ask Zico the 80 [site questions](../site-pages/run-2027-01-01.md) on
1 January 2027, and a [second run](../site-pages/run-2027-01-02.md) did it from AWS the day after. Both
finished in about five and a half minutes without help.

## How it works

```
you ──> API (FastAPI) ──> Postgres <──> worker ──> Ask Zico and Gemini
```

- Starting a run copies every question into the `tasks` table. That table is the queue. A few hundred
  questions a day do not need Celery or Redis.
- The state of a run is counted from its questions each time it is read, so the two cannot disagree.
- `POST /runs` needs an `Idempotency-Key`. Sending the same request twice returns the same run, also when
  both arrive at once. Reusing a key for a different run is refused.
- A frozen holdout (a folder with `lock.json`) is refused. It may run only once, with
  [`tools/holdout-eval.mjs`](../../docs/evaluation.md).

### The worker

- A worker takes a question for two minutes and renews that while it is still asking. If it dies, the
  question goes back in the queue. After three dead workers the question fails.
- Each time a question is taken it gets a new token, and a result is stored only with the current token.
  So an answer is **stored** once. It can be **asked** twice, if a worker dies between the reply and the
  save.
- Daily limits are counted in Postgres, so all workers share them, and calls are spread evenly over each
  minute. When a day is spent the run is `paused` and carries on after the reset (`resumes_at`).
- No reply three times is scored as `no_reply`, as in `tools/holdout-eval.mjs`. A spent limit does not
  count as a missing reply. A refused key stops the worker and fails nothing.
- Patterns keep their model and search replies on disk for each run, so a paused question does not pay
  twice for the same call.

### The API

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

You need Docker, and Node 22 for the scores. In this folder:

```sh
cp .env.example .env                # fill in the values
docker compose up -d --build        # Postgres, the API and one worker

export EVAL_RUNNER_TOKEN=...        # the same value as in .env
curl -X POST localhost:8000/runs -H "Authorization: Bearer $EVAL_RUNNER_TOKEN" \
  -H "Idempotency-Key: site-pages-1" -H "Content-Type: application/json" \
  -d '{"question_set": "site-pages", "target": "ask-zico"}'

docker compose logs -f worker       # follow it
node score.mjs <run id>             # when the run is finished
docker compose down                 # keeps the results; add -v to delete them
```

`score.mjs` uses the scoring code of `tools/holdout-eval.mjs`. A test asks both tools the same questions
and checks that they keep the same record. This setup has no HTTPS, so keep it on your own
machine. [`infra/`](infra/README.md) puts the service on AWS.

### Without Docker

You need [uv](https://docs.astral.sh/uv/) and a Postgres server.

```sh
export DATABASE_URL=postgresql://user:password@localhost:5432/evals EVAL_RUNNER_TOKEN=...
uv run uvicorn --factory eval_runner.api:create_app
```

Then start one worker or more, in another terminal:

```sh
export DATABASE_URL=... ASK_ZICO_URL=https://your-worker.example ASSISTANT_EVAL_TOKEN=...
export GEMINI_API_KEY=...   # only for the patterns
uv run python -m eval_runner.worker
```

`--exit-when-idle` stops it when no question is ready or will be within two minutes.

| Setting | Default | |
| --- | --- | --- |
| `ASK_ZICO_PER_DAY`, `ASK_ZICO_PER_MINUTE` | 200, 15 | The day starts at midnight UTC |
| `GEMINI_PER_DAY`, `GEMINI_PER_MINUTE` | 500, 13 | The day starts at midnight Pacific time |
| `EVAL_RUNNER_CONCURRENCY` | 2 | Questions asked at the same time by one worker |
| `EVAL_RUNNER_LEASE_SECONDS` | 120 | How long a dead worker's question waits |
| `EVAL_RUNNER_CACHE` | `.cache` | Saved replies. They hold library text, so keep them out of git |

Both programs create the tables they need when they start.

## Tests

They need a real Postgres server and create a new database for each test. One test kills a running worker
halfway and checks that a second one finishes the run. No key or internet is needed, but one test
needs Node.

```sh
export TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres
uv run pytest
```
