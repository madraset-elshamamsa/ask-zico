import { expect, test, vi } from "vitest";
import { withLessonOpening } from "../src/lesson-opening";
import type { RetrievedChunk } from "../src/types";

const chunk = (doc: string, part: number, title = doc) =>
  ({ doc_id: doc, chunk_id: `${doc}:${part}`, title, url: `https://example.test/${doc}`, text: `Part ${part}` }) as RetrievedChunk;
const stored = [chunk("lesson", 0), chunk("answers", 0, "First answer")];
const envWith = (get: (key: string) => Promise<unknown>) => ({ ASSISTANT_CHUNKS: { get } });
const library = envWith(async (key) => stored.find((item) => item.chunk_id === key) ?? null);
const ids = (chunks: RetrievedChunk[]) => chunks.map((item) => item.chunk_id);

test("adds the opening of the best page after the part that search found", async () =>
  expect(ids(await withLessonOpening(library, [chunk("lesson", 1), chunk("other", 0)]))).toEqual(["lesson:1", "lesson:0", "other:0"]));

test("adds nothing for a lower result", async () =>
  expect(ids(await withLessonOpening(library, [chunk("missing", 1), chunk("lesson", 1)]))).toEqual(["missing:1", "lesson:1"]));

test("keeps entries with different titles apart", async () =>
  expect(ids(await withLessonOpening(library, [chunk("answers", 5, "Another answer")]))).toEqual(["answers:5"]));

test.each([
  [[]],
  [[chunk("lesson", 0)]],
  [[chunk("lesson", 1), chunk("other", 0), chunk("lesson", 0)]],
])("reads nothing when there is no opening to add (%#)", async (chunks) => {
  const get = vi.fn(async () => stored[0]);
  expect(await withLessonOpening(envWith(get), chunks)).toEqual(chunks);
  expect(get).not.toHaveBeenCalled();
});

test("keeps the results when the library cannot be read", async () =>
  expect(ids(await withLessonOpening(envWith(async () => { throw new Error("KV is down"); }), [chunk("lesson", 1)]))).toEqual(["lesson:1"]));
