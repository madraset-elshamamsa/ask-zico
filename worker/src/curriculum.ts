import { normalizeArabicForSearch } from "./arabic";
import { hydrateChunksByIds } from "./retrieval";
import type { Env, RetrievedChunk } from "./types";

const CURRICULUM_CHUNK_ID = "about:Books:0";
// All patterns match text from normalizeArabicForSearch. A level is a school class only with
// its number: hymn pages also have a "المستوى", which says how hard the hymn is.
const CLASS_LEVEL = /(?:^|\s)(?:[وفب]?ال|لل)?مستوي (?:رقم )?(?:ال)?(?:[1-5١-٥]|اول|اولي|تاني|ثاني|تالت|ثالث|رابع|خامس)(?=\s|$)/;
const SCHOOL_STAGE = /(?:^|\s)(?:[وفب]?ال|[وفبل]|لل)?(?:حضانه|ابتدايي|اعدادي|ثانوي)(?=\s|$)/;
const TAUGHT_SUBJECT = /(?:^|\s)(?:[وفب]?ال|[وفبل]|لل)?(?:منهج|مناهج|مقرر|كتاب|كتب|دروس|الحان|طقس|قبطي)(?=\s|$)/;

/** True for a question about what one class of the school learns, such as "ألحان تانية ابتدائي". */
export function asksAboutClassCurriculum(normalizedQuery: string): boolean {
  return CLASS_LEVEL.test(normalizedQuery) ||
    (SCHOOL_STAGE.test(normalizedQuery) && TAUGHT_SUBJECT.test(normalizedQuery));
}

/**
 * Loads the page that lists the curriculum of every class. Search alone misses it, because
 * many hymn pages match "ألحان" and "المستوى" better than one long list does.
 */
export async function loadCurriculumChunks(env: Env, normalizedQuery: string): Promise<RetrievedChunk[]> {
  if (!asksAboutClassCurriculum(normalizedQuery)) return [];
  try {
    return await hydrateChunksByIds(env, [CURRICULUM_CHUNK_ID]);
  } catch {
    // The search results can still answer without the page.
    return [];
  }
}

/**
 * Leaves out hymn pages that search found only because their difficulty number equals the
 * class number. A hymn that the question names stays.
 */
export function withoutUnnamedHymns(chunks: RetrievedChunk[], normalizedQuery: string): RetrievedChunk[] {
  return chunks.filter((chunk) =>
    chunk.content_type !== "hymn" || normalizedQuery.includes(normalizeArabicForSearch(chunk.title))
  );
}
