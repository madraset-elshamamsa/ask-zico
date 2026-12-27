import { describe, expect, test, vi } from "vitest";
import { loadSubjectPageChunks } from "../src/page-subject";
import { parseAssistantMessageRequest } from "../src/request";
import type { Env, RetrievedChunk } from "../src/types";

const url = "https://example.test/verse.php?id=7";
const record = (id: string, pageUrl: string) => ({ doc_id: id, chunk_id: id, title: id, url: pageUrl, text: `Text of ${id}` });
const pages = [record("other", "https://example.test/verse.php?id=8"), ...[1, 2, 3, 4].map((part) => record(`page:${part}`, url))];
const envWith = (metadata: unknown): Env => ({
  ASSISTANT_CHUNKS: { get: async (key) => key === "lexical:metadata" ? metadata : pages.find((page) => page.chunk_id === key) ?? null },
});
const ids = (chunks: RetrievedChunk[]) => chunks.map((chunk) => chunk.chunk_id);

describe("loadSubjectPageChunks", () => {
  test("loads the page the question is about, up to three parts", async () =>
    expect(ids(await loadSubjectPageChunks(envWith(pages), { url, is_subject: true }, []))).toEqual(["page:1", "page:2", "page:3"]));

  test("starts with the parts that the search found", async () =>
    expect(ids(await loadSubjectPageChunks(envWith(pages), { url, is_subject: true }, [pages[4] as RetrievedChunk])))
      .toEqual(["page:4", "page:1", "page:2"]));

  test("matches the page on another host and ignores tracking parameters", async () =>
    expect(await loadSubjectPageChunks(envWith(pages), { url: "https://preview.test/verse.php?id=7&utm_source=x#top", is_subject: true }, [])).toHaveLength(3));

  test("tells apart pages that differ only in the day they show", async () => {
    const days = [1, 2].map((day) => record(`page:${day}`, `https://example.test/Seneksar.php?q=${day}`));
    expect(ids(await loadSubjectPageChunks(envWith(days), { url: "https://example.test/Seneksar.php?q=2", is_subject: true }, []))).toEqual(["page:2"]);
  });

  test.each([undefined, { url }, { url: "not a url", is_subject: true }])("reads nothing for %j", async (context) => {
    const get = vi.fn(async () => pages);
    expect(await loadSubjectPageChunks({ ASSISTANT_CHUNKS: { get } }, context, [])).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  test.each([null, [], [null]])("returns nothing without a usable library list", async (metadata) =>
    expect(await loadSubjectPageChunks(envWith(metadata), { url, is_subject: true }, [])).toEqual([]));
});

test("only an explicit true marks the page as the subject", () => {
  const parse = (is_subject: unknown) =>
    parseAssistantMessageRequest({ message: "What does it mean?", page_context: { url, is_subject } })?.page_context?.is_subject;
  expect(parse(true)).toBe(true);
  expect(parse("true")).toBeUndefined();
});
