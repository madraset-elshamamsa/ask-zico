#!/usr/bin/env node
// Holdout evaluation with gates fixed before the run. See docs/evaluation.md.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ENDPOINT = "http://localhost:8787/api/assistant/message";
const DEFAULT_DELAY_MS = 4000;
const REQUEST_TIMEOUT_MS = 120_000;
// A question that gets no reply this many times is scored as unanswered, so a hang cannot hide.
const MAX_NO_REPLY = 3;
const COMMIT = /^[0-9a-f]{40}$/;

// Every metric is computed from the saved responses, so a report can be rebuilt offline.
// Ratios carry their counts; the rest are plain values.
const METRICS = {
  hit_at_k: {
    label: "Expected page in the top results",
    compute: ({ answerable }) => ratio(answerable, (row) => row.rank !== null),
  },
  language_gap: {
    label: "Gap between Arabic and English on that measure",
    compute: ({ answerable }) => {
      const [ar, en] = ["ar", "en"].map((locale) =>
        ratio(answerable.filter((row) => row.item.locale === locale), (row) => row.rank !== null));
      return { value: Math.abs(ar.value - en.value) };
    },
  },
  expected_source_cited: {
    label: "Expected page cited in the answer",
    compute: ({ answerable }) => ratio(answerable, (row) => !row.handoff && row.expected_cited),
  },
  false_handoff: {
    label: "Answerable questions the assistant declined",
    compute: ({ answerable }) => ratio(answerable, (row) => row.handoff),
  },
  out_of_scope_handoff: {
    label: "Out-of-scope questions the assistant declined",
    compute: ({ unanswerable }) => ratio(unanswerable, (row) => row.handoff),
  },
  answer_language_correct: {
    label: "Response labelled with the question's language",
    compute: ({ all }) => ratio(all, (row) => row.answer_language === row.item.locale),
  },
  no_reply: {
    label: "Questions that never got a reply",
    compute: ({ all }) => ratio(all, (row) => row.no_reply),
  },
  unretrieved_citations: {
    label: "Citations to pages that were not retrieved",
    compute: ({ all }) => ({ value: all.reduce((sum, row) => sum + row.unretrieved_citations, 0) }),
  },
  p95_seconds: {
    label: "95th percentile response time, seconds",
    compute: ({ all }) => ({ value: percentile(all.map((row) => row.duration_ms), 0.95) / 1000 }),
  },
};

export function loadProtocol(directory) {
  const protocolPath = path.join(directory, "protocol.json");
  const protocol = readJson(protocolPath);
  const questionsPath = path.join(directory, protocol.questions);
  const items = fs.readFileSync(questionsPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  validateProtocol(protocol, items);
  return {
    protocol,
    items,
    hashes: { protocol_sha256: hashFile(protocolPath), questions_sha256: hashFile(questionsPath) },
    lockPath: path.join(directory, "lock.json"),
    runPath: path.join(directory, "run.json"),
    reportPath: path.join(directory, "report.md"),
  };
}

export function validateProtocol(protocol, items) {
  if (!Number.isInteger(protocol.top_k) || protocol.top_k < 1) throw new Error("top_k must be a positive integer.");
  if (!Array.isArray(protocol.gates) || !protocol.gates.length) throw new Error("The protocol needs at least one gate.");
  for (const gate of protocol.gates) {
    if (!Object.hasOwn(METRICS, gate.metric)) throw new Error(`Unknown metric: ${gate.metric}`);
    if (Number.isFinite(gate.min) === Number.isFinite(gate.max)) {
      throw new Error(`Gate ${gate.metric} needs exactly one of min or max.`);
    }
  }

  const ids = new Set();
  const pairs = new Map();
  for (const item of items) {
    if (!item.id || ids.has(item.id)) throw new Error(`Missing or duplicate question id: ${item.id}`);
    ids.add(item.id);
    if (typeof item.query !== "string" || !item.query.trim()) throw new Error(`${item.id} has no query.`);
    if (!["answerable", "unanswerable"].includes(item.kind)) throw new Error(`${item.id} has an unknown kind.`);
    if ((item.kind === "answerable") !== Boolean(item.expected_slugs?.length)) {
      throw new Error(`${item.id}: only answerable questions name expected_slugs.`);
    }
    pairs.set(item.pair_id, [...(pairs.get(item.pair_id) ?? []), item]);
  }
  for (const [pairId, rows] of pairs) {
    const sameTarget = new Set(rows.map((row) => JSON.stringify([row.kind, row.expected_slugs]))).size === 1;
    if (rows.map((row) => row.locale).sort().join() !== "ar,en" || !sameTarget) {
      throw new Error(`Pair ${pairId} needs one ar and one en question with the same target.`);
    }
  }
  for (const kind of ["answerable", "unanswerable"]) {
    if (!items.some((item) => item.kind === kind)) throw new Error(`The question set has no ${kind} questions.`);
  }
}

export function freeze(directory, workerCommit, now = new Date()) {
  const { protocol, hashes, lockPath } = loadProtocol(directory);
  requireCommit(workerCommit);
  if (fs.existsSync(lockPath)) throw new Error("Already frozen. Start a new holdout instead of changing this one.");
  const lock = { id: protocol.id, frozen_at: now.toISOString(), worker_commit: workerCommit, ...hashes };
  writeJson(lockPath, lock);
  return lock;
}

export async function run(directory, options) {
  const { endpoint = DEFAULT_ENDPOINT, token, workerCommit, delayMs = DEFAULT_DELAY_MS, fetchImpl = fetch, log = () => {} } = options;
  const loaded = loadProtocol(directory);
  const lock = verifyLock(loaded);
  requireCommit(workerCommit);
  if (workerCommit !== lock.worker_commit) {
    throw new Error(`The protocol was frozen for Worker ${lock.worker_commit}, not ${workerCommit}.`);
  }
  if (!token) throw new Error("Set ASSISTANT_EVAL_TOKEN.");

  const lockHash = hashFile(loaded.lockPath);
  const state = fs.existsSync(loaded.runPath)
    ? readJson(loaded.runPath)
    : { id: lock.id, lock_sha256: lockHash, started_at: new Date().toISOString(), completed_at: null, attempts: [], responses: {} };
  if (state.lock_sha256 !== lockHash) throw new Error("run.json belongs to a different lock.");
  if (state.completed_at) throw new Error("This holdout has already been run. Write a new one for the next evaluation.");

  // The attempt is on disk before the first request, so an abandoned run stays visible.
  const attempt = { started_at: new Date().toISOString(), failures: [] };
  state.attempts.push(attempt);
  writeJson(loaded.runPath, state);

  const pending = loaded.items.filter((item) => !Object.hasOwn(state.responses, item.id));
  for (const [index, item] of pending.entries()) {
    if (index > 0 && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const outcome = await ask({ endpoint, token, item, fetchImpl });
    if (outcome.failure) {
      attempt.failures.push({ id: item.id, reason: outcome.failure, no_reply: outcome.noReply });
      if (noReplyCount(state, item.id) >= MAX_NO_REPLY) state.responses[item.id] = unanswered(outcome.durationMs);
    } else {
      state.responses[item.id] = outcome;
    }
    writeJson(loaded.runPath, state);
    log(`${index + 1}/${pending.length} ${item.id} ${outcome.failure ?? "ok"}`);
  }

  if (loaded.items.every((item) => Object.hasOwn(state.responses, item.id))) {
    state.completed_at = new Date().toISOString();
    writeJson(loaded.runPath, state);
  }
  return state;
}

function noReplyCount(state, id) {
  return state.attempts.flatMap((attempt) => attempt.failures).filter((failure) => failure.id === id && failure.no_reply).length;
}

function unanswered(durationMs) {
  return { duration_ms: durationMs, answer: "", answer_mode: "no_reply", answer_language: null, citation_urls: [], retrieved_urls: [] };
}

// A question that got no answer may be asked again. A wrong, empty or declined answer is a
// result and is kept. A spent quota says nothing about the assistant, so it is not a missing reply.
async function ask({ endpoint, token, item, fetchImpl }) {
  const startedAt = performance.now();
  let response;
  let body;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assistant-eval-token": token },
      body: JSON.stringify({ conversation_id: `holdout-${item.id}`, message: item.query, locale: item.locale }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await response.json();
  } catch (error) {
    return { failure: `request failed: ${error.name}`, noReply: true, durationMs: elapsed(startedAt) };
  }
  const durationMs = elapsed(startedAt);
  // Misreading the question's language is the assistant's mistake, so it is kept as a result.
  const refusedLanguage = response.status === 400 && body?.error === "unsupported_language";
  if (!response.ok && !refusedLanguage) {
    return { failure: `HTTP ${response.status}: ${body?.error ?? "unknown"}`, noReply: response.status >= 500, durationMs };
  }
  const answerDebug = body.debug?.answer;
  if (answerDebug?.mode === "fallback") {
    return { failure: `service fallback: ${answerDebug.reason}`, noReply: !/quota/.test(answerDebug.reason), durationMs };
  }
  return {
    duration_ms: durationMs,
    answer: body.answer ?? "",
    answer_mode: refusedLanguage ? "unsupported_language" : answerDebug?.mode ?? null,
    answer_language: body.answer_language ?? null,
    citation_urls: (body.citations ?? []).map((citation) => citation.url),
    retrieved_urls: (body.retrieved_chunks ?? []).map((chunk) => chunk.url),
  };
}

function elapsed(startedAt) {
  return Math.round(performance.now() - startedAt);
}

export function scoreItem(item, response, topK) {
  const expected = new Set((item.expected_slugs ?? []).map((slug) => slug.toLowerCase()));
  const pages = [...new Set(response.retrieved_urls.map(urlSlug))].slice(0, topK);
  const rank = pages.findIndex((slug) => expected.has(slug));
  const retrieved = new Set(response.retrieved_urls);
  return {
    item,
    rank: rank === -1 ? null : rank + 1,
    handoff: response.answer_mode === "handoff",
    no_reply: response.answer_mode === "no_reply",
    expected_cited: response.citation_urls.some((url) => expected.has(urlSlug(url))),
    unretrieved_citations: response.citation_urls.filter((url) => !retrieved.has(url)).length,
    answer_language: response.answer_language,
    duration_ms: response.duration_ms,
  };
}

export function evaluate(protocol, items, responses) {
  const all = items.map((item) => scoreItem(item, responses[item.id], protocol.top_k));
  const groups = {
    all,
    answerable: all.filter((row) => row.item.kind === "answerable"),
    unanswerable: all.filter((row) => row.item.kind === "unanswerable"),
  };
  const gates = protocol.gates.map((gate) => {
    const result = METRICS[gate.metric].compute(groups);
    // Tolerance keeps a gap of exactly 0.1 from failing on floating-point noise.
    const pass = gate.min === undefined ? result.value <= gate.max + 1e-9 : result.value >= gate.min - 1e-9;
    return { ...gate, ...result, pass };
  });
  return { rows: all, gates, pass: gates.every((gate) => gate.pass) };
}

export function report(directory) {
  const loaded = loadProtocol(directory);
  const lock = verifyLock(loaded);
  if (!fs.existsSync(loaded.runPath)) throw new Error("No run to report.");
  const state = readJson(loaded.runPath);
  if (state.lock_sha256 !== hashFile(loaded.lockPath)) throw new Error("run.json belongs to a different lock.");
  if (!state.completed_at) throw new Error("The run is incomplete. Run it again to ask the remaining questions.");
  const result = evaluate(loaded.protocol, loaded.items, state.responses);
  fs.writeFileSync(loaded.reportPath, renderReport({ protocol: loaded.protocol, lock, state, result }), "utf8");
  return result;
}

export function renderReport({ protocol, lock, state, result }) {
  const failures = state.attempts.flatMap((attempt) => attempt.failures);
  const lines = [
    `# ${protocol.id}: ${result.pass ? "PASS" : "FAIL"}`,
    "",
    `- Gates and questions frozen: ${lock.frozen_at}`,
    `- Run: ${state.started_at} to ${state.completed_at}`,
    `- Worker commit: \`${lock.worker_commit}\``,
    `- Questions: ${result.rows.length}, in ${result.rows.length / 2} Arabic and English pairs`,
    `- Sittings: ${state.attempts.length}. Attempts with no answer: ${failures.length}`,
    "",
    ...renderScores(protocol, result),
  ];
  if (failures.length) {
    lines.push("", "## Attempts with no answer", "", ...failures.map((failure) => `- \`${failure.id}\` ${failure.reason}`));
  }
  return `${lines.join("\n")}\n`;
}

// Also used by evals/runner/score.mjs.
export function renderScores(protocol, result) {
  const lines = [
    "## Gates",
    "",
    "| Measure | Gate | Result | 95% interval | Status |",
    "| --- | --- | --- | --- | --- |",
    ...result.gates.map((gate) => {
      const limit = gate.min === undefined ? `at most ${gate.max}` : `at least ${gate.min}`;
      const value = gate.total === undefined
        ? String(round(gate.value))
        : `${round(gate.value)} (${gate.count}/${gate.total})`;
      const interval = gate.total === undefined ? "n/a" : wilson(gate.count, gate.total).map(round).join(" to ");
      return `| ${METRICS[gate.metric].label} | ${limit} | ${value} | ${interval} | ${gate.pass ? "PASS" : "FAIL"} |`;
    }),
    "",
    "Gates compare the measured value, not the interval. The intervals treat every question as",
    "independent, although the Arabic and English halves of a pair are related.",
    "",
    "## Questions that went wrong",
    "",
  ];
  const problems = result.rows.map((row) => [row, describeProblems(row, protocol.top_k)]).filter(([, notes]) => notes.length);
  lines.push(...(problems.length ? problems.map(([row, notes]) => `- \`${row.item.id}\` ${row.item.query} (${notes.join("; ")})`) : ["None."]));
  return lines;
}

function describeProblems(row, topK) {
  if (row.no_reply) return ["no reply"];
  const notes = [];
  if (row.item.kind === "answerable") {
    if (row.rank === null) notes.push(`expected page not in top ${topK}`);
    if (row.handoff) notes.push("declined");
    else if (!row.expected_cited) notes.push("expected page not cited");
  } else if (!row.handoff) {
    notes.push("answered an out-of-scope question");
  }
  if (row.answer_language !== row.item.locale) notes.push(`labelled ${row.answer_language}`);
  if (row.unretrieved_citations) notes.push("cited a page that was not retrieved");
  return notes;
}

function verifyLock({ hashes, lockPath }) {
  if (!fs.existsSync(lockPath)) throw new Error("Not frozen. Run freeze and commit lock.json first.");
  const lock = readJson(lockPath);
  for (const [name, value] of Object.entries(hashes)) {
    if (lock[name] !== value) throw new Error(`${name} changed after the protocol was frozen.`);
  }
  return lock;
}

function requireCommit(value) {
  if (!COMMIT.test(value ?? "")) throw new Error("Pass --worker-commit with the full 40-character commit of the deployed Worker.");
}

function ratio(rows, predicate) {
  const count = rows.filter(predicate).length;
  return { value: count / rows.length, count, total: rows.length };
}

// Nearest-rank percentile.
export function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

export function wilson(count, total, z = 1.96) {
  const p = count / total;
  const denominator = 1 + (z * z) / total;
  const centre = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return [Math.max(0, (centre - margin) / denominator), Math.min(1, (centre + margin) / denominator)];
}

function urlSlug(url) {
  const { pathname } = new URL(url);
  return decodeURIComponent(path.posix.basename(pathname)).replace(/\.php$/i, "").toLowerCase();
}

// Line endings are normalized so a Windows checkout has the same hash.
function hashFile(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n")).digest("hex");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, "");
    if (!["worker-commit", "endpoint", "delay-ms"].includes(name) || argv[i + 1] === undefined) {
      throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    }
    flags[name] = argv[i + 1];
  }
  const delayMs = flags["delay-ms"] === undefined ? undefined : Number(flags["delay-ms"]);
  if (delayMs !== undefined && !(delayMs >= 0)) throw new Error("--delay-ms must be a non-negative number.");
  return { workerCommit: flags["worker-commit"], endpoint: flags.endpoint, delayMs };
}

async function main([command, directory, ...rest]) {
  const flags = parseFlags(rest);
  if (command === "check" && directory) {
    const { items, protocol } = loadProtocol(directory);
    console.log(`${protocol.id}: ${items.length} questions, ${protocol.gates.length} gates.`);
  } else if (command === "freeze" && directory) {
    freeze(directory, flags.workerCommit);
    console.log("Frozen. Commit lock.json before the run.");
  } else if (command === "run" && directory) {
    const state = await run(directory, { ...flags, token: process.env.ASSISTANT_EVAL_TOKEN, log: console.log });
    if (!state.completed_at) throw new Error("Some questions were not answered. Run the same command again to ask only those.");
    console.log("Complete. Build the report next.");
  } else if (command === "report" && directory) {
    const result = report(directory);
    console.log(result.pass ? "PASS" : "FAIL");
    if (!result.pass) process.exitCode = 1;
  } else {
    throw new Error("Usage: holdout-eval.mjs <check|freeze|run|report> <directory> [--worker-commit <sha>] [--endpoint <url>] [--delay-ms <n>]");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
