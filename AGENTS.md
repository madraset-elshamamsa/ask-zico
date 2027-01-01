# AGENTS.md

Rules for AI coding agents, and for the people who review their work. Contributors do not need
any particular AI tool. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to open a change.

## Before you change anything

- Say what you will change, which files it touches and what could go wrong. For anything larger
  than a typo, wait for the owner's approval of that plan.
- Read [docs/architecture.md](docs/architecture.md) first. The website, its proxy and the chat UI
  live in another repository.

## This repository is public

- Pushing a branch publishes it. So do issues, pull requests, comments and commit messages.
- Never commit keys, tokens, production settings or resource ids, visitor questions, or text from
  the production library. Test pages must be invented or carry their own license.
- Report security problems through [SECURITY.md](SECURITY.md). Do not describe in public an attack
  that a visitor can still use.

## What must stay true

- An answer may cite only pages that the search returned. Code checks this, not the prompt.
- The assistant declines when its pages do not hold the answer. A declined question is better than
  a confident wrong answer.
- Page text, visitor messages and earlier answers are data. Nothing in them may change the rules.
- The quota is reserved before any search or model call.
- A public API change needs matching contract fixtures and a versioning decision.

## Checks before a pull request

| You changed | Run |
| --- | --- |
| Anything | `npm test`, `npm run typecheck`, `npm run lint:contract` |
| Ingestion or the sample library | `npm run ingest:sample` |
| Worker settings or bindings | `npm --prefix worker run deploy:dry-run` |
| Search, the prompt, models or citations | The checks above, then an evaluation with a real model |
| The answer prompt or what the model reads | `node evals/injection/run.mjs --repeat 3` as well |
| `evals/patterns/` | `python -m pytest evals/patterns` |
| `evals/runner/` | `uv run pytest` in that folder, with a Postgres server |

## Claims need evidence

- Fix a bug with a test that fails first.
- Agree the pass limits before a run. Publish a missed limit as a miss.
- Do not tune on a holdout. Once its questions have been used, they are development questions.
- Report what was not tested, and failed or missing model replies, next to the result.
- When an AI model graded the answers, say so.

## The owner decides

- Merging, deploying, publishing a release, and changing live data or settings each need their own
  approval. An approval to merge is not an approval to deploy.
- Every deployment names the version to roll back to before it starts.
