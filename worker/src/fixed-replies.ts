import { normalizeArabicForSearch } from "./arabic";
import type { AssistantMessageResponse, DetectedLanguage, Env, SupportedLanguage } from "./types";

export const FIXED_REPLIES_KEY = "replies:fixed";

export type FixedReply = {
  id: string;
  phrases: string[];
  answer_ar: string;
  answer_en: string;
  link?: { url: string; title_ar: string; title_en: string };
};

/**
 * Site-owned replies for whole messages such as greetings, or facts the site chooses not to
 * give. They are optional data in KV, so a missing or broken list must never block an answer.
 */
export async function findFixedReply(env: Env, message: string): Promise<FixedReply | null> {
  if (env.ASSISTANT_FIXED_REPLIES_ENABLED !== "true") return null;

  let stored: unknown;
  try {
    stored = await env.ASSISTANT_CHUNKS?.get(FIXED_REPLIES_KEY, { type: "json" });
  } catch {
    return null;
  }
  if (!Array.isArray(stored)) return null;

  const key = messageKey(message);
  if (!key) return null;
  return stored.filter(isFixedReply).find((reply) =>
    reply.phrases.some((phrase) => messageKey(phrase) === key)
  ) ?? null;
}

export function createFixedReplyResponse(input: {
  conversationId?: string;
  query: string;
  reply: FixedReply;
  detectedLanguage: DetectedLanguage;
  answerLanguage: SupportedLanguage;
}): AssistantMessageResponse {
  const { reply, answerLanguage } = input;
  const link = reply.link
    ? { url: reply.link.url, title: answerLanguage === "en" ? reply.link.title_en : reply.link.title_ar }
    : null;
  return {
    message_id: crypto.randomUUID(),
    conversation_id: input.conversationId,
    answer: answerLanguage === "en" ? reply.answer_en : reply.answer_ar,
    citations: [],
    suggested_actions: link ? [{ type: "navigate_to_url", label: link.title, url: link.url }] : [],
    confidence: "high",
    detected_language: input.detectedLanguage,
    answer_language: answerLanguage,
    retrieved_chunks: [],
    debug: {
      query: input.query,
      normalized_query: normalizeArabicForSearch(input.query),
      retrieval_mode: "fixed_reply",
      answer: { mode: "fixed_reply", reply_id: reply.id },
    },
  };
}

// Letters stretched for emphasis ("ازيييك", "hiii") count as one.
function messageKey(value: string): string {
  return normalizeArabicForSearch(value).toLowerCase().replace(/(.)\1+/gu, "$1");
}

function isFixedReply(value: unknown): value is FixedReply {
  if (typeof value !== "object" || value === null) return false;
  const reply = value as Record<string, unknown>;
  return ["id", "answer_ar", "answer_en"].every((field) => typeof reply[field] === "string" && reply[field]) &&
    Array.isArray(reply.phrases) && reply.phrases.every((phrase) => typeof phrase === "string") &&
    (reply.link === undefined || isLink(reply.link));
}

function isLink(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const link = value as Record<string, unknown>;
  return typeof link.url === "string" && /^https:\/\//.test(link.url) &&
    typeof link.title_ar === "string" && typeof link.title_en === "string";
}
