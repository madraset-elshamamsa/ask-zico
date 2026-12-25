import { afterEach, describe, expect, test, vi } from "vitest";
import { createClarifyAnswer, findUnfamiliarWords } from "../src/clarify";
import app from "../src/index";
import type { AssistantMessageResponse, Env, RetrievedChunk } from "../src/types";

const library = [
  { doc_id: "a", chunk_id: "a#1", title: "تاريخ المكتبات", url: "https://example.test/libraries", keywords: ["كتاب"] },
  { doc_id: "b", chunk_id: "b#1", title: "لحن أسومين", url: "https://example.test/hymn" },
];
const envWith = (stored: unknown): Env => ({
  ASSISTANT_CLARIFY_ENABLED: "true",
  ASSISTANT_PROXY_TOKEN: "proxy-secret",
  ASSISTANT_CHUNKS: { get: async (key) => key === "lexical:metadata" ? stored : null },
});
const page = (title: string, text: string) => ({ title, text } as RetrievedChunk);

describe("findUnfamiliarWords", () => {
  test("flags a question made of an unfamiliar word", async () =>
    expect(await findUnfamiliarWords(envWith(library), "زنجبيلة؟", [])).toEqual({
      words: ["زنجبيلة"], mostlyUnfamiliar: true, suggestions: [],
    }));

  test("suggests a page whose title is close to the word", async () =>
    expect(await findUnfamiliarWords(envWith(library), "المكتباط", [])).toMatchObject({
      suggestions: [{ title: "تاريخ المكتبات", url: "https://example.test/libraries" }],
    }));

  test("lets the model try when other words are familiar", async () =>
    expect(await findUnfamiliarWords(envWith(library), "تاريخ زنجبيلة", [])).toMatchObject({
      words: ["زنجبيلة"], mostlyUnfamiliar: false,
    }));

  test.each([
    ["words in the library list", "والمكتبات", []],
    ["words in a retrieved page", "زنجبيلة", [page("طعام", "عن الزنجبيلة")]],
    ["a hymn found by its sound", "اصومين", [page("لحن أسومين", "نص")]],
    ["longer questions", "ليه زنجبيلة موجودة هنا", []],
    ["words that are not Arabic", "zanjabil", []],
  ])("ignores %s", async (_case, message, chunks) =>
    expect(await findUnfamiliarWords(envWith(library), message, chunks)).toBeNull());

  test.each([null, {}, []])("ignores a missing library list", async (stored) =>
    expect(await findUnfamiliarWords(envWith(stored), "زنجبيلة", [])).toBeNull());

  test("reads nothing unless it is enabled", async () => {
    const get = vi.fn(async () => library);
    expect(await findUnfamiliarWords({ ASSISTANT_CHUNKS: { get } }, "زنجبيلة", [])).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});

test("the question names the words and the suggested titles", () => {
  const { answer, confidence } = createClarifyAnswer({
    words: ["المكتباط"], mostlyUnfamiliar: true, suggestions: [{ title: "تاريخ المكتبات", url: "https://example.test/" }],
  });
  expect(answer).toContain("«المكتباط»");
  expect(answer).toContain("تقصد «تاريخ المكتبات»؟");
  expect(confidence).toBe("low");
});

describe("clarifying over HTTP", () => {
  afterEach(() => vi.unstubAllGlobals());

  const ask = async (message: string) => {
    const response = await app.request("/api/assistant/message", {
      method: "POST",
      headers: { "content-type": "application/json", "x-assistant-eval-token": "eval-secret" },
      body: JSON.stringify({ message }),
    }, { ...envWith(library), ASSISTANT_EVAL_TOKEN: "eval-secret", ASSISTANT_FEEDBACK_DB: quotaDb() });
    return response.json<AssistantMessageResponse>();
  };

  test("asks without calling a model and links the suggested page", async () => {
    const fetchMock = vi.fn(async () => { throw new Error("must not be used"); });
    vi.stubGlobal("fetch", fetchMock);
    const body = await ask("المكتباط");
    expect(body.debug?.answer).toEqual({ mode: "handoff", reason: "unfamiliar_words" });
    expect(body.answer).toContain("«المكتباط»");
    expect(body.citations).toEqual([]);
    expect(body.suggested_actions).toEqual([
      { type: "navigate_to_url", label: "تاريخ المكتبات", url: "https://example.test/libraries" },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("asks in place of the standard message when no answer is found", async () => {
    const body = await ask("كتاب زنجبيلة");
    expect(body.debug?.answer).toMatchObject({ mode: "handoff", reason: "weak_retrieval" });
    expect(body.answer).toContain("«زنجبيلة»");
  });
});

function quotaDb(): NonNullable<Env["ASSISTANT_FEEDBACK_DB"]> {
  const statement = {
    run: async () => ({ success: true, meta: { changes: 1 } }),
    all: async () => ({ success: true, results: [] }),
    first: async () => null,
  };
  return { prepare: () => ({ bind: () => statement, ...statement }) } as never;
}
