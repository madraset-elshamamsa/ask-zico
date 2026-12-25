import { normalizeArabicForSearch } from "./arabic";
import type { ValidatedGroundedAnswer } from "./answer";
import { hymnSoundKey } from "./hymn-sound";
import type { Env, RetrievedChunk } from "./types";

const METADATA_KEY = "lexical:metadata";
const MAX_QUESTION_WORDS = 3;
const MIN_WORD_LENGTH = 4;
// Too many short words are one letter apart to guess which one was meant.
const MIN_SUGGESTION_WORD_LENGTH = 5;
const MAX_SUGGESTIONS = 3;
const ARABIC_LETTERS = /^[\u0621-\u064A]+$/;
// Longest first, so that "وال" is tried before "و".
const PREFIXES = ["وال", "بال", "لل", "ال", "و", "ب", "ل", "ف"];
const QUESTION_WORDS = new Set([
  "ايه", "ماذا", "الذي", "اللي", "ازاي", "كيف", "امتي", "فين", "يعني", "معني", "اشرح", "شرح", "عايز",
]);

type LibraryRecord = {
  title: string;
  url: string;
  section?: string;
  summary?: string;
  keywords?: string[];
  aliases?: string[];
  entities?: string[];
};

export type UnfamiliarQuestion = {
  words: string[];
  /** True when most of the question is unfamiliar, so an answer could only be a guess. */
  mostlyUnfamiliar: boolean;
  suggestions: Array<{ title: string; url: string }>;
};

/**
 * Finds words in a short Arabic question that appear neither in the library's titles and
 * keywords nor in the pages the search returned. Longer questions give the search and the
 * model enough other words to work with, and often contain everyday verbs no page uses.
 */
export async function findUnfamiliarWords(
  env: Env,
  message: string,
  chunks: RetrievedChunk[],
): Promise<UnfamiliarQuestion | null> {
  if (env.ASSISTANT_CLARIFY_ENABLED !== "true") return null;

  const questionWords = splitWords(message);
  if (questionWords.length > MAX_QUESTION_WORDS) return null;
  const contentWords = questionWords.filter((word) =>
    word.length >= MIN_WORD_LENGTH && ARABIC_LETTERS.test(word) && !QUESTION_WORDS.has(word)
  );
  const pages = normalizeArabicForSearch(chunks.map((chunk) => `${chunk.title} ${chunk.text}`).join(" "));
  const notInPages = contentWords.filter((word) => !contains(pages, word));
  if (!notInPages.length) return null;

  const records = await loadLibraryRecords(env);
  // Without the library list, every word would look unfamiliar.
  if (!records.length) return null;
  const library = normalizeArabicForSearch(records.map(recordText).join(" "));
  const foundTitleSounds = new Set(chunks.flatMap((chunk) => {
    const titleWords = splitWords(chunk.title);
    return titleWords.flatMap((word, index) => [word, word + (titleWords[index + 1] ?? "")]).map(hymnSoundKey);
  }));
  // A hymn found by the sound of its whole name makes each word of the question familiar.
  if (foundTitleSounds.has(hymnSoundKey(questionWords.join("")))) return null;
  const words = notInPages.filter((word) =>
    !contains(library, word) && !foundTitleSounds.has(hymnSoundKey(word))
  );
  if (!words.length) return null;

  // Show each word as the visitor typed it, not in its normalized spelling.
  const typed = message.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return {
    words: words.map((word) => typed.find((value) => normalizeArabicForSearch(value) === word) ?? word),
    mostlyUnfamiliar: words.length * 2 > contentWords.length,
    suggestions: suggestTitles(words, records),
  };
}

export function createClarifyAnswer(question: UnfamiliarQuestion): ValidatedGroundedAnswer {
  const words = question.words.map((word) => `«${word}»`).join(" و");
  const titles = question.suggestions.map(({ title }) => `«${title}»`).join(" أو ");
  return {
    answer: titles
      ? `مش لاقي ${words} في المصادر المتاحة. تقصد ${titles}؟ لو لأ، جرّب تكتب الكلمة بطريقة تانية أو توضّح سؤالك أكتر.`
      : `مش لاقي ${words} في المصادر المتاحة. ممكن تكتب الكلمة بطريقة تانية أو توضّح تقصد إيه؟`,
    citations: [],
    cited_chunk_ids: [],
    confidence: "low",
  };
}

async function loadLibraryRecords(env: Env): Promise<LibraryRecord[]> {
  try {
    const stored = await env.ASSISTANT_CHUNKS?.get(METADATA_KEY, { type: "json" });
    return Array.isArray(stored) ? stored.filter(isLibraryRecord) : [];
  } catch {
    return [];
  }
}

function isLibraryRecord(value: unknown): value is LibraryRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.title === "string" && typeof record.url === "string";
}

function recordText(record: LibraryRecord): string {
  return [record.title, record.section, record.summary, record.keywords, record.aliases, record.entities]
    .flat()
    .filter((value) => typeof value === "string")
    .join(" ");
}

function splitWords(value: string): string[] {
  return normalizeArabicForSearch(value).split(" ").filter(Boolean);
}

function withoutPrefix(word: string): string {
  const prefix = PREFIXES.find((value) => word.startsWith(value) && word.length - value.length >= 3);
  return prefix ? word.slice(prefix.length) : word;
}

function contains(text: string, word: string): boolean {
  return text.includes(word) || text.includes(withoutPrefix(word));
}

function suggestTitles(words: string[], records: LibraryRecord[]): UnfamiliarQuestion["suggestions"] {
  const closest = new Map<string, { title: string; url: string; distance: number }>();
  for (const { title, url } of records) {
    const distance = Math.min(...splitWords(title).flatMap((titleWord) =>
      words.map((word) => closeness(withoutPrefix(word), withoutPrefix(titleWord)))
    ));
    if (Number.isFinite(distance) && !closest.has(url)) closest.set(url, { title, url, distance });
  }
  return [...closest.values()]
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ title, url }) => ({ title, url }));
}

/** Edit distance when the words are close enough to be the same name, otherwise Infinity. */
function closeness(a: string, b: string): number {
  const limit = Math.min(a.length, b.length) >= 6 ? 2 : 1;
  if (Math.min(a.length, b.length) < MIN_SUGGESTION_WORD_LENGTH || Math.abs(a.length - b.length) > limit) return Infinity;
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length] <= limit ? row[b.length] : Infinity;
}
