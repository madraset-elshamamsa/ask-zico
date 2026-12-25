import { describe, expect, test } from "vitest";
import { normalizeArabicForSearch } from "../src/arabic";
import { findHymnsBySound, hymnSoundKey } from "../src/hymn-sound";

const hymns = [
  { title: "أسومين تو كيريو" },
  { title: "افلوجيمينوس" },
  { title: "تي شوري" },
  { title: "تسبحة عشية" },
];
const ordinaryText = () => ["التسبحة", "تسبحة نصف الليل", "عشية الأحد"];
const find = (query: string) =>
  findHymnsBySound(normalizeArabicForSearch(query), hymns, ordinaryText).map(({ title }) => title);

describe("findHymnsBySound", () => {
  test.each([
    ["اصومين", "أسومين تو كيريو"],
    ["افلوجيمنوس", "افلوجيمينوس"],
    ["لحن تاي شوري", "تي شوري"],
  ])("finds %s", (query, title) => expect(find(query)).toEqual([title]));

  test("leaves everyday Arabic words to normal scoring", () => {
    expect(find("تسابحة عشية")).toEqual([]);
    expect(find("الأسومين")).toEqual([]);
  });

  test("needs a longer sound match in a longer question", () =>
    expect(find("عايز اعرف مين كتب اصومين امتى")).toEqual([]));

  test("keeps a leading vowel, so different words stay different", () =>
    expect(hymnSoundKey("أسومين")).not.toBe(hymnSoundKey("سمين")));
});
