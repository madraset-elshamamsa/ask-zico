import { hydrateChunksByIds } from "./retrieval";
import type { AssistantMessageRequest, Env, RetrievedChunk } from "./types";

const METADATA_KEY = "lexical:metadata";
const MAX_PAGE_CHUNKS = 3;
const PAGE_PARAMETERS = ["id", "q"];

/**
 * Loads the page a question is about, for questions asked from that page ("What does it
 * mean?"). Search alone can miss it, because such a question says little about its topic.
 */
export async function loadSubjectPageChunks(
  env: Env,
  pageContext: AssistantMessageRequest["page_context"],
  retrievedChunks: RetrievedChunk[],
): Promise<RetrievedChunk[]> {
  const page = pageContext?.is_subject ? pageKey(pageContext.url) : null;
  if (!page) return [];

  try {
    const records: unknown = await env.ASSISTANT_CHUNKS?.get(METADATA_KEY, { type: "json" });
    if (!Array.isArray(records)) return [];
    const pageChunkIds: string[] = records
      .filter((record) => typeof record?.chunk_id === "string" && pageKey(record.url) === page)
      .map((record) => record.chunk_id);
    // On a long page, start with the parts that the search also found.
    const found = retrievedChunks.map((chunk) => chunk.chunk_id).filter((id) => pageChunkIds.includes(id));
    return await hydrateChunksByIds(env, [...new Set([...found, ...pageChunkIds])].slice(0, MAX_PAGE_CHUNKS));
  } catch {
    // The search results can still answer without the page.
    return [];
  }
}

/**
 * Path without the host, so that a preview copy of the site matches too, plus the query
 * parameters that pick the page: `id` for a verse, `q` for a day of the Seneksar.
 */
function pageKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const { pathname, searchParams } = new URL(value);
    const query = PAGE_PARAMETERS.map((name) => `${name}=${searchParams.get(name) ?? ""}`).join("&");
    return `${decodeURIComponent(pathname).toLowerCase()}?${query}`;
  } catch {
    return null;
  }
}
