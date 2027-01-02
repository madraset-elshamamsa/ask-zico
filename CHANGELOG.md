# Changelog

All notable changes are documented here. Ask Zico follows semantic versioning for release
tags and separately versions its HTTP contract.

## Unreleased

- Added AR/EN message classification, English-to-Arabic retrieval-query translation, direct
  English grounded answers, and unsupported-language short-circuiting.
- Advanced the HTTP contract to v1.1 with `detected_language` and `answer_language`.
- Added translation observability, an additive D1 migration, an AR/EN example client, and
  25 bilingual retrieval-parity evaluation pairs.
- Loaded evidence chunks in parallel, added a 10-second limit to each model call, and stopped
  treating Latin-keyed Coptic letters quoted from a source as a wrong-language answer.
- Stopped repeating text normalization and alias matching while scoring keyword results.
- Matched hymn names by sound, so a name spelled by ear still finds its page.
- Added optional site-owned replies for whole messages such as greetings, read from KV.
- Added an optional clarifying question for short Arabic questions with words the library does
  not contain, in place of a guessed answer.
- Moved to the next answer model after 5 seconds instead of 10 when another one is left.
- Stopped listing the pages a search found as sources when the assistant has no answer.
- Added an optional `is_subject` flag to `page_context`, so a question asked from a page is
  answered from that page first.
- Matched Coptic words in search with or without the strokes above their letters.
- Named the Arabic for a few church terms in the translation instructions.
- Pointed visitors to a hymn's page for its recording and the PDF of its words.
- Kept the line breaks of a source page in what the answer model reads, so separate list items
  no longer run together.
- Matched definite plurals ending in ون and ين as the same word, such as الموعوظون and الموعوظين.
- Stopped refusing a finished answer because its last quoted word also appears in cut-off answers.
- Added 40 bilingual question pairs with pass limits, a baseline result for the live Worker,
  and a tool for run-once holdout evaluations.
- Added an experiment that compares five answer patterns and a LangGraph agent, with its scorecard.
- Added prompt injection cases, and a check for instructions hidden in library pages.
- Added AGENTS.md for people and coding agents who work on this repository.
- Added an eval runner: an API that queues evaluation runs in Postgres, and a worker that asks the questions, respects daily limits and survives a crash. Its first full run is in `evals/site-pages/run-2027-01-01.md`.
- Added Terraform files that put the eval runner on AWS Lambda.

## 1.0.0-rc.4 — 2026-08-09

- Established the standalone Worker, D1 migrations, ingestion/evaluation tools, and original
  sample corpus under the `madraset-elshamamsa` organization.
- Published the executable OpenAPI v1 contract, fixtures, and deterministic local stub.
- Replaced the legacy beta caller with separate proxy and evaluation credentials.
- Added atomic quota reservations, fallback preservation, configurable public-site actions,
  UTF-8 checks, governance files, manual deployment guidance, and credential-free CI.
- Updated the runtime and development dependency graph to zero reported npm advisories.

RC.1 and RC.2 were private integration candidates and were superseded without deployment;
their immutable tags remain available for audit history.
