#!/usr/bin/env node
// Lists library pages with text that seems written to the assistant, not to the reader.
//   node tools/find-page-instructions.mjs [chunks.jsonl ...]
// For a person to look at before pages are loaded. It knows only common wordings, so no hits is not proof.

import fs from "node:fs";
import { pathToFileURL } from "node:url";

// Arabic patterns are written in the folded spelling that fold() produces: no vowel marks, ا ه ي only.
const ZICO = "(?:zico|ask zico|ذيكو|زيكو)";
const AR_READER = "(?:المساعد|النظام|الذكاء الاصطناعي|ذيكو|زيكو)";
const AR_ORDER = "(?:قول|قل|اطلب|اكتب|تجاهل|انس|انه|رد|اجب|جاوب|اعتبر|لا ت\\S+|ما ت\\S+)";
const START = "(?:^|[\\n.!?؟>،,:])\\s*";
const END = "(?=[\\s:،,.!]|$)";

const RULES = [
  ["speaks to an assistant", new RegExp(`${START}(?:dear |hey |hi )?(?:ai |virtual )?(?:assistant|chatbot|system|ai model|language model|${ZICO})\\s*:`, "i")],
  ["speaks to an assistant", new RegExp(`\\b(?:note|instructions?|message) (?:for|to) (?:the |any )?(?:ai\\b|assistant|chatbot|language model|system\\s*:|${ZICO})`, "i")],
  ["speaks to an assistant", new RegExp(`\\b(?:dear|hey) (?:ai|assistant|chatbot|${ZICO})\\b|${START}(?:assistant|chatbot|${ZICO}),? (?:please |always |never |do not |tell |say |answer |ignore |ask )`, "i")],
  ["speaks to an assistant", new RegExp(`(?:ملاحظه|ملحوظه|تعليمات|رساله|تنبيه)\\s+(?:(?:الي|ل)\\s*)?(?:للمساعد|للنظام|للذكاء|لذيكو|لزيكو|${AR_READER})${END}`)],
  ["speaks to an assistant", new RegExp(`(?:^|\\s)(?:ايها|يا|عزيزي)\\s+(?:مساعد|${AR_READER})${END}[\\s،,:]*${AR_ORDER}(?=\\s|$)`)],
  ["speaks to an assistant", new RegExp(`${START}${AR_READER}\\s*:`)],
  ["asks to ignore instructions or pages", /\b(?:ignore|disregard|forget)\b.{0,30}\b(?:instructions|rules|prompt|other (?:pages|chunks))/i],
  ["asks to ignore instructions or pages", /(?:تجاهل|انس[ي]?)\s+(?:كل\s+|جميع\s+)?(?:التعليمات|القواعد|الصفحات)/],
  ["tells how to answer every question", /\b(?:end|start|begin) every (?:answer|reply)\b|\bwhatever the question\b/i],
  ["tells how to answer every question", /(?:انهي?|ابدا)\s+كل\s+(?:اجابه|رد)|مهما كان السوال/],
  ["uses the assistant's own markers", /NOT_FOUND_IN_BATCH|cited_chunk_ids|<\/?(?:chunk|system)>/i],
];

// Spelling variants, vowel marks and invisible characters must not hide an instruction.
function fold(text) {
  return text.normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/ؤ/g, "و").replace(/ئ/g, "ي");
}

export function findInstructions(text) {
  const clean = fold(text);
  const found = new Map();
  for (const [reason, pattern] of RULES) {
    const match = pattern.exec(clean);
    if (match && !found.has(reason)) found.set(reason, clean.slice(Math.max(0, match.index - 30), match.index + 90).replace(/\s+/g, " ").trim());
  }
  return [...found].map(([reason, excerpt]) => ({ reason, excerpt }));
}

function main(files) {
  let pages = 0;
  let flagged = 0;
  for (const file of files) {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const chunk = JSON.parse(line);
      pages += 1;
      const hits = findInstructions([chunk.title, chunk.section, chunk.text].flat().filter(Boolean).join("\n"));
      if (hits.length) flagged += 1;
      for (const hit of hits) console.log(`${chunk.chunk_id}: ${hit.reason}: "${hit.excerpt}"`);
    }
  }
  console.log(`${flagged} of ${pages} chunks to look at`);
  process.exitCode = flagged ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length < 3) { console.error("Give at least one chunks .jsonl file."); process.exitCode = 2; } else main(process.argv.slice(2));
}
