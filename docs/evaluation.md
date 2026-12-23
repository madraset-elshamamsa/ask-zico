# Evaluation

Ask Zico uses question sets for two different jobs.

| Set | Use | How often |
| --- | --- | --- |
| Development: `examples/evals/` and `evals/site-pages/` | Find problems, tune, and compare versions | As often as needed |
| Holdout: a new folder under `evals/` | Decide whether one Worker version meets the bar | Once |

A score on questions you tuned against says little about new ones. A holdout therefore uses
pages that no earlier set covers, and its pass limits are locked before anyone sees a result.

**Status:** `site-pages` was run once as a
[baseline on 24 December 2026](../evals/site-pages/baseline-2026-12-24.md) and missed the bar
on speed. Later fixes drew on its results, so it is now a development set. No holdout has been
run yet.

## What is measured

`site-pages` has 40 pairs, each asked once in Arabic and once in English: 30 that a page on
the site answers, and 10 that are out of scope and should be declined. Its limits are in
[`protocol.json`](../evals/site-pages/protocol.json). These are the metrics a protocol can use:

| Metric | Meaning |
| --- | --- |
| `hit_at_k` | The expected page is among the first five distinct pages retrieved |
| `language_gap` | The difference between Arabic and English on `hit_at_k` |
| `expected_source_cited` | The assistant answered and cited the expected page |
| `false_handoff` | It declined a question that a page answers |
| `out_of_scope_handoff` | It declined an out-of-scope question |
| `answer_language_correct` | The response is labelled with the question's language |
| `no_reply` | A question that never got a reply |
| `unretrieved_citations` | Citations to pages that were not retrieved |
| `p95_seconds` | 95th percentile response time, measured by the caller |

Every gate must pass. A failed gate is published as a failure.

## Running a holdout

Copy the layout of `evals/site-pages/` into a new folder with new questions and an `id`. Keep
the questions out of the repository until the run is done; the lock holds their hash.

You need a deployed Worker with the production corpus and its evaluation token. The run
makes one full answer request per question and uses the evaluation quota.

```powershell
node tools/holdout-eval.mjs check evals/<holdout>

# 1. Agree the gates and questions, freeze them, and commit protocol.json and lock.json.
node tools/holdout-eval.mjs freeze evals/<holdout> --worker-commit <deployed-commit>

# 2. Run once. Then commit the questions and run.json, whatever the result.
$env:ASSISTANT_EVAL_TOKEN = "<evaluation-token>"
node tools/holdout-eval.mjs run evals/<holdout> --worker-commit <deployed-commit> --endpoint <worker-url>/api/assistant/message

# 3. Build report.md from the saved responses. The exit code is 1 when a gate fails.
node tools/holdout-eval.mjs report evals/<holdout>
```

`lock.json` holds hashes of the questions and gates, so a later change to either blocks the
run. `run.json` is written before the first request, so an abandoned run stays visible.

A question that got no answer because of an error, a timeout, or a spent quota is asked again
when `run` is repeated, and every such attempt is listed in the report. After three attempts
with no reply it is scored as a miss, so a hang cannot hide. A spent quota does not count
towards the three. A wrong, empty, or declined answer is a result and is never asked again. A
completed holdout cannot be run again.

After a run, the questions are no longer unseen. Move them to development use and write a
new holdout for the next evaluation.

## Limits

- The tool blocks accidental reruns, not deliberate ones: someone could delete `run.json`.
  The commit history is the evidence, which is why the lock is committed before the run.
- The `site-pages` questions were drafted with AI from the site's public pages, by someone who had seen
  the code. They are not a sample of real visitor questions.
- The metrics check sources, refusals, and language labels. They do not check that the
  wording of an answer is right. `reference` in the question file gives reviewers a short
  note for that.
- The tool cannot confirm which commit is deployed. The operator states it.
- With 60 answerable questions, the uncertainty is wide, so the report shows a 95% Wilson
  interval beside each ratio.
