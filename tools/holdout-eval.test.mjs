import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freeze, loadProtocol, percentile, report, run, scoreItem, wilson } from "./holdout-eval.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMMIT = "a".repeat(40);
const PAGE = "https://site.test/articles/Page.php";

function pair(id, kind, expected) {
  return ["ar", "en"].map((locale) => ({ id: `${id}-${locale}`, pair_id: id, locale, kind, query: `${id} ${locale}`, ...expected }));
}

function workspace(t, gates = [{ metric: "hit_at_k", min: 0.9 }, { metric: "out_of_scope_handoff", min: 0.9 }]) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "holdout-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const items = [...pair("a", "answerable", { expected_slugs: ["Page"] }), ...pair("u", "unanswerable")];
  fs.writeFileSync(path.join(directory, "protocol.json"), JSON.stringify({ id: "test", questions: "questions.jsonl", top_k: 5, gates }));
  fs.writeFileSync(path.join(directory, "questions.jsonl"), items.map((item) => JSON.stringify(item)).join("\n"));
  return directory;
}

function reply(message, overrides = {}) {
  const outOfScope = message.startsWith("u");
  return Response.json({
    answer: "text",
    answer_language: message.endsWith("en") ? "en" : "ar",
    citations: outOfScope ? [] : [{ url: PAGE }],
    retrieved_chunks: [{ url: PAGE }],
    debug: { answer: { mode: outOfScope ? "handoff" : "model" } },
    ...overrides,
  });
}

function options(handler = (message) => reply(message)) {
  const asked = [];
  return {
    asked,
    token: "token",
    workerCommit: COMMIT,
    delayMs: 0,
    fetchImpl: async (_url, init) => {
      const { message } = JSON.parse(init.body);
      asked.push(message);
      return handler(message);
    },
  };
}

test("the committed question set is valid", () => {
  assert.equal(loadProtocol(path.join(repoRoot, "evals", "site-pages")).items.length, 80);
});

test("the site-pages set does not reuse a page from the bilingual set", () => {
  const { items } = loadProtocol(path.join(repoRoot, "evals", "site-pages"));
  const development = fs.readFileSync(path.join(repoRoot, "examples", "evals", "assistant-bilingual-retrieval-eval.jsonl"), "utf8")
    .trim().split(/\r?\n/).map((line) => JSON.parse(line).expected_source_ref.replace(/\.mdx?$/, "").toLowerCase());
  const reused = items.flatMap((item) => item.expected_slugs ?? []).filter((slug) => development.includes(slug.toLowerCase()));
  assert.deepEqual(reused, []);
});

test("a run needs a frozen protocol", async (t) => {
  await assert.rejects(run(workspace(t), options()), /Not frozen/);
});

test("changing a gate after freezing blocks the run", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  const file = path.join(directory, "protocol.json");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("0.9", "0.5"));
  await assert.rejects(run(directory, options()), /protocol_sha256 changed/);
  assert.throws(() => freeze(directory, COMMIT), /Already frozen/);
});

test("the run is tied to the frozen Worker commit", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  await assert.rejects(run(directory, { ...options(), workerCommit: "b".repeat(40) }), /was frozen for Worker/);
});

test("a completed holdout cannot be run again", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  await run(directory, options());
  const second = options();
  await assert.rejects(run(directory, second), /already been run/);
  assert.equal(second.asked.length, 0);
  assert.equal(report(directory).pass, true);
});

test("only service failures are asked again, and they stay on record", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  const first = await run(directory, options((message) => {
    if (message === "a ar") return Response.json({ error: "busy" }, { status: 503 });
    if (message === "a en") return reply(message, { debug: { answer: { mode: "fallback", reason: "evaluation_daily_quota" } } });
    return reply(message);
  }));
  assert.equal(first.completed_at, null);
  assert.throws(() => report(directory), /incomplete/);

  const second = options();
  const state = await run(directory, second);
  assert.deepEqual(second.asked, ["a ar", "a en"]);
  assert.ok(state.completed_at);
  report(directory);
  assert.match(fs.readFileSync(path.join(directory, "report.md"), "utf8"), /service fallback: evaluation_daily_quota/);
});

test("a wrong answer is a result, not a failure", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  const state = await run(directory, options((message) =>
    reply(message, { retrieved_chunks: [{ url: "https://site.test/Other.php" }] })));
  assert.ok(state.completed_at);
  assert.equal(report(directory).pass, false);
});

test("a question that never gets a reply is scored as a miss", async (t) => {
  const directory = workspace(t, [{ metric: "no_reply", max: 0 }]);
  freeze(directory, COMMIT);
  const hang = () => options((message) => {
    if (message === "a ar") throw new DOMException("late", "TimeoutError");
    return reply(message);
  });
  assert.equal((await run(directory, hang())).completed_at, null);
  assert.equal((await run(directory, hang())).completed_at, null);
  assert.ok((await run(directory, hang())).completed_at);
  const result = report(directory);
  assert.equal(result.pass, false);
  assert.equal(result.gates[0].count, 1);
  assert.match(fs.readFileSync(path.join(directory, "report.md"), "utf8"), /`a-ar` a ar \(no reply\)/);
});

test("a spent quota is never scored as a missing reply", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  for (let sitting = 0; sitting < 4; sitting += 1) {
    const state = await run(directory, options((message) =>
      reply(message, { debug: { answer: { mode: "fallback", reason: "evaluation_daily_quota" } } })));
    assert.equal(state.completed_at, null);
  }
});

test("refusing a supported language counts against the assistant", async (t) => {
  const directory = workspace(t);
  freeze(directory, COMMIT);
  const state = await run(directory, options((message) => message === "a en"
    ? Response.json({ error: "unsupported_language", detected_language: "unsupported", answer_language: "ar" }, { status: 400 })
    : reply(message)));
  assert.ok(state.completed_at);
  assert.equal(report(directory).pass, false);
});

test("matching uses the whole page name", () => {
  const response = {
    retrieved_urls: ["https://site.test/HomePage.php", "https://site.test/Other.php#part"],
    citation_urls: ["https://site.test/HomePage.php", "https://site.test/Missing.php"],
    answer_mode: "model",
    answer_language: "ar",
    duration_ms: 1,
  };
  const row = scoreItem({ id: "x", locale: "ar", kind: "answerable", expected_slugs: ["Page"] }, response, 5);
  assert.equal(row.rank, null);
  assert.equal(row.expected_cited, false);
  assert.equal(row.unretrieved_citations, 1);
  assert.equal(scoreItem({ expected_slugs: ["other"] }, response, 5).rank, 2);
  assert.equal(scoreItem({ expected_slugs: ["other"] }, response, 1).rank, null);
});

test("statistics match known values", () => {
  assert.equal(percentile(Array.from({ length: 80 }, (_, i) => i + 1), 0.95), 76);
  const [low, high] = wilson(9, 10);
  assert.ok(Math.abs(low - 0.5958) < 0.001 && Math.abs(high - 0.9821) < 0.001);
});
