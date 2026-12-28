import { describe, expect, test, vi } from "vitest";
import { normalizeArabicForSearch } from "../src/arabic";
import type { RetrievedChunk } from "../src/types";
import { asksAboutClassCurriculum, loadCurriculumChunks, withoutUnnamedHymns } from "../src/curriculum";

const books = { doc_id: "about:Books", chunk_id: "about:Books:0", title: "الكتب والمناهج", url: "https://example.test/Books.php", text: "الأول: حضانة" };
const load = (get: (key: string) => Promise<unknown>, query: string) =>
  loadCurriculumChunks({ ASSISTANT_CHUNKS: { get } }, normalizeArabicForSearch(query));

test.each([
  "إيه ألحان المستوى الأول حضانة؟",
  "إيه منهج الألحان لتانية ابتدائي؟",
  "ما هي الألحان الموجودة في منهج المستوى الثالث؟",
  "المستوى 4 بياخد إيه؟",
  "المستوى ٤ بياخد إيه؟",
  "كتاب القبطي للإعدادي",
  "الطقس بتاع خامسة ابتدائي",
])("%s asks about a class", (query) => expect(asksAboutClassCurriculum(normalizeArabicForSearch(query))).toBe(true));

test.each([
  "إيه مستوى صعوبة لحن غولغوثا؟",
  "منهج لاهوت طقسي",
  "كلمة روحية لشباب ثانوي",
  "مين هو البابا كيرلس الرابع؟",
  "إيه هو المزمور الأول؟",
  "اتعلم قبطي من الصفر",
])("%s does not", (query) => expect(asksAboutClassCurriculum(normalizeArabicForSearch(query))).toBe(false));

describe("loadCurriculumChunks", () => {
  test("loads the curriculum page for a class", async () => {
    const chunks = await load(async (key) => key === books.chunk_id ? books : null, "ألحان المستوى الأول");
    expect(chunks.map((chunk) => chunk.chunk_id)).toEqual([books.chunk_id]);
  });

  test("reads nothing for other questions", async () => {
    const get = vi.fn(async () => books);
    expect(await load(get, "يعني إيه لحن غولغوثا؟")).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  test.each([async () => null, async () => { throw new Error("KV is down"); }])("returns nothing without the page", async (get) =>
    expect(await load(get, "ألحان المستوى الأول")).toEqual([]));
});

test("leaves out hymn pages that the question does not name", () => {
  const page = (title: string, content_type: string) => ({ title, content_type }) as RetrievedChunk;
  const chunks = [page("تينين", "hymn"), page("تي هيريني", "hymn"), page("رتب الشمامسة", "article")];
  const query = normalizeArabicForSearch("فين لحن تي هيريني بتاع المستوى الأول؟");
  expect(withoutUnnamedHymns(chunks, query).map((chunk) => chunk.title)).toEqual(["تي هيريني", "رتب الشمامسة"]);
});
