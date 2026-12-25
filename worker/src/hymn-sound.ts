import { normalizeArabicForSearch } from "./arabic";

// Hymn names are Coptic or Greek words written in Arabic letters, so visitors spell them
// by ear: "اصومين" for "أسومين". Letters that sound alike share one symbol here.
const SOUND_ALIKE: Record<string, string> = {
  "ص": "س",
  "ث": "س",
  "ط": "ت",
  "ض": "د",
  "ظ": "ز",
  "ذ": "ز",
  "غ": "ج",
  "ڤ": "ف",
  "ك": "ق",
  "خ": "ق",
};
const MIN_WORD_LENGTH = 5;
const MIN_SOUND_LENGTH = 4;
// A short sound key is easy to match by accident, so accept it only in a short question.
const MIN_SHORT_QUERY_SOUND_LENGTH = 3;
const SHORT_QUERY_WORDS = 3;

/** Consonants only, with a leading vowel kept as "ا" so that "اسومين" and "سمين" differ. */
export function hymnSoundKey(value: string): string {
  const letters = [...normalizeArabicForSearch(value).replace(/\s+/g, "")]
    .map((letter) => SOUND_ALIKE[letter] ?? letter);
  const first = letters[0] ?? "";
  const consonants = letters.join("").replace(/[اويهء]/g, "").replace(/(.)\1+/gu, "$1");
  return /[اويه]/.test(first) ? first + consonants : consonants;
}

function words(value: string): string[] {
  return normalizeArabicForSearch(value).split(" ").filter(Boolean);
}

function wordRuns(values: string[]): string[][] {
  return values.flatMap((word, index) =>
    index + 1 < values.length ? [[word], [word, values[index + 1]]] : [[word]]
  );
}

function consonantCount(key: string): number {
  return key.replace(/^[اويه]/, "").length;
}

/**
 * Finds hymns whose name sounds like one or two words of the query. `ordinaryText` is text
 * from outside the hymn library: a word found there is everyday Arabic, not a hymn name.
 */
export function findHymnsBySound<T extends { title: string }>(
  normalizedQuery: string,
  hymns: T[],
  ordinaryText: () => string[],
): T[] {
  const queryWords = words(normalizedQuery);
  const minimum = queryWords.length <= SHORT_QUERY_WORDS
    ? MIN_SHORT_QUERY_SOUND_LENGTH
    : MIN_SOUND_LENGTH;
  const queryRuns = wordRuns(queryWords)
    // A word that starts with the Arabic article is almost always Arabic, not a hymn name.
    .filter((run) => run.join("").length >= MIN_WORD_LENGTH && !run[0].startsWith("ال"))
    .map((run) => ({ run, key: hymnSoundKey(run.join("")) }))
    .filter(({ key }) => consonantCount(key) >= minimum);
  if (!queryRuns.length) return [];

  const matches = hymns.flatMap((hymn) =>
    wordRuns(words(hymn.title)).flatMap((titleRun) => {
      const key = hymnSoundKey(titleRun.join(""));
      return queryRuns
        .filter((query) => query.key === key && query.run.join("") !== titleRun.join(""))
        .map((query) => ({ hymn, titleRun, queryRun: query.run }));
    })
  );
  if (!matches.length) return [];

  const ordinary = new Set(ordinaryText().flatMap(words));
  const isName = (run: string[]) => run.every((word) => !ordinary.has(word));
  return [...new Set(
    matches
      .filter(({ titleRun, queryRun }) => isName(titleRun) && isName(queryRun))
      .map(({ hymn }) => hymn),
  )];
}
