import { describe, expect, test, vi } from "vitest";
import { FIXED_REPLIES_KEY, findFixedReply } from "../src/fixed-replies";
import app from "../src/index";
import type { AssistantMessageResponse, Env } from "../src/types";

const replies = [{
  id: "greeting",
  phrases: ["أهلا", "hello", "how are you?"],
  answer_ar: "أهلاً بيك!",
  answer_en: "Hello!",
  link: { url: "https://example.test/about", title_ar: "عنّا", title_en: "About" },
}];
const envWith = (stored: unknown): Env => ({
  ASSISTANT_FIXED_REPLIES_ENABLED: "true",
  ASSISTANT_PROXY_TOKEN: "proxy-secret",
  ASSISTANT_CHUNKS: { get: async (key) => key === FIXED_REPLIES_KEY ? stored : null },
});

describe("findFixedReply", () => {
  test.each(["أهلا", "اهلااا!", "Hello", "How are you"])("matches the whole message %s", async (message) =>
    expect(await findFixedReply(envWith(replies), message)).toMatchObject({ id: "greeting" }));

  test.each(["أهلا، مين هو كاتب الكتاب؟", "؟؟"])("ignores %s", async (message) =>
    expect(await findFixedReply(envWith(replies), message)).toBeNull());

  test.each([null, {}, [{ id: "broken" }], [{ ...replies[0], link: { url: "javascript:alert(1)" } }]])(
    "ignores a missing or invalid list",
    async (stored) => expect(await findFixedReply(envWith(stored), "أهلا")).toBeNull(),
  );

  test("reads nothing unless it is enabled", async () => {
    const get = vi.fn(async () => replies);
    expect(await findFixedReply({ ASSISTANT_CHUNKS: { get } }, "أهلا")).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  test("ignores a failed lookup", async () => {
    const env: Env = { ASSISTANT_FIXED_REPLIES_ENABLED: "true", ASSISTANT_CHUNKS: { get: async () => { throw new Error("unavailable"); } } };
    expect(await findFixedReply(env, "أهلا")).toBeNull();
  });
});

describe("fixed replies over HTTP", () => {
  const ask = (env: Env, message: string) => app.request("/api/assistant/message", {
    method: "POST",
    headers: { "content-type": "application/json", "x-assistant-proxy-token": "proxy-secret" },
    body: JSON.stringify({ message, actor_id: "actor", network_id: "network" }),
  }, env);
  const allow = { limit: async () => ({ success: true }) };

  test("answers without quota, search or model calls, and records the reply", async () => {
    const unused = vi.fn(() => { throw new Error("must not be used"); });
    const bind = vi.fn((..._values: unknown[]) => ({
      run: async () => ({ success: true, meta: { changes: 1 } }),
      all: async () => ({ success: true, results: [] }),
    }));
    const prepare = vi.fn((_query: string) => ({ bind }));
    const response = await ask({
      ...envWith(replies),
      ASSISTANT_ACTOR_RATE_LIMITER: allow,
      ASSISTANT_NETWORK_RATE_LIMITER: allow,
      ASSISTANT_FEEDBACK_DB: { prepare } as unknown as Env["ASSISTANT_FEEDBACK_DB"],
      ASSISTANT_AI: { run: unused },
      ASSISTANT_VECTORIZE: { query: unused },
      ASSISTANT_LLM_FETCH: unused,
    }, "hello");

    expect(response.status).toBe(200);
    expect(await response.json<AssistantMessageResponse>()).toMatchObject({
      answer: "Hello!",
      answer_language: "en",
      citations: [],
      suggested_actions: [{ label: "About", url: "https://example.test/about" }],
    });
    expect(unused).not.toHaveBeenCalled();
    const statements = prepare.mock.calls.map(([query]) => query);
    expect(statements.every((query) => query.includes("assistant_query_events"))).toBe(true);
    expect(bind.mock.calls.flat()).toContain("fixed_reply");
    expect(bind.mock.calls.flat()).not.toContain("fallback");
  });
});
