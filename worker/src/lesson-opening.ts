import { hydrateChunksByIds } from "./retrieval";
import type { Env, RetrievedChunk } from "./types";

/**
 * Adds the first part of the best page when search found only a later part. A long lesson
 * defines its topic at the start, and the later parts rely on that definition.
 */
export async function withLessonOpening(env: Env, chunks: RetrievedChunk[]): Promise<RetrievedChunk[]> {
  const [best, ...others] = chunks;
  if (!best) return chunks;
  const openingId = `${best.doc_id}:0`;
  if (chunks.some((chunk) => chunk.chunk_id === openingId)) return chunks;

  try {
    const [opening] = await hydrateChunksByIds(env, [openingId]);
    // Some documents, such as the site answers, hold separate entries under different titles.
    return opening?.title === best.title ? [best, opening, ...others] : chunks;
  } catch {
    // The search results can still answer without it.
    return chunks;
  }
}
