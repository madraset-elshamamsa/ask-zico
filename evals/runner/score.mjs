#!/usr/bin/env node
// Scores a finished ask-zico run with the same code as tools/holdout-eval.mjs.
//
//   EVAL_RUNNER_TOKEN=... node evals/runner/score.mjs <run id> [--api http://localhost:8000]

import { fileURLToPath } from "node:url";

import { evaluate, loadProtocol, renderScores } from "../../tools/holdout-eval.mjs";

const [runId, flag, address] = process.argv.slice(2);
const token = process.env.EVAL_RUNNER_TOKEN;
if (!runId || (flag && (flag !== "--api" || !address)) || !token) {
  console.error("Usage: EVAL_RUNNER_TOKEN=... score.mjs <run id> [--api <address>]");
  process.exit(2);
}

async function get(path) {
  const reply = await fetch(`${address ?? "http://localhost:8000"}/runs/${encodeURIComponent(runId)}${path}`, { headers: { authorization: `Bearer ${token}` } });
  if (!reply.ok) throw new Error(`HTTP ${reply.status}: ${await reply.text()}`);
  return reply.json();
}

try {
  const run = await get("");
  if (run.target !== "ask-zico") throw new Error("Only ask-zico runs can be scored here. evals/patterns/score.py scores the patterns.");
  if (run.state !== "finished" || run.questions.failed) {
    throw new Error(`The run is ${run.state}, with ${run.questions.done} of ${run.questions.total} questions stored and ${run.questions.failed} failed.`);
  }
  const { protocol, items } = loadProtocol(fileURLToPath(new URL(`../${run.question_set}`, import.meta.url)));
  const responses = Object.fromEntries((await get("/results")).map((row) => [row.question_id, row.result]));
  if (items.length !== run.questions.total || !items.every((item) => responses[item.id])) {
    throw new Error("The question file has changed since this run.");
  }
  console.log([`# ${run.question_set}, run of ${run.created_at.slice(0, 10)}`, "", ...renderScores(protocol, evaluate(protocol, items, responses))].join("\n"));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
