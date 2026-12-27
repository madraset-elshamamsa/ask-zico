import { applySearchAliases } from "./aliases";

const ARABIC_DIACRITICS = /[\u064B-\u065F]/g;
// The strokes above Coptic letters: a visitor may type them or leave them out.
const COPTIC_MARKS = /[\u0300-\u036F\uFE24-\uFE26]/g;
const TATWEEL = /\u0640/g;
// "المسيحيون" and "المسيحيين" are one word in two grammatical cases. The minimum length keeps
// words such as "القانون" and "الزيتون", which are not plurals.
const SUBJECT_PLURAL = /(?<=^|\s)((?:[وفبل])?ال[\u0621-\u064A]{4,})ون(?=\s|$)/g;
const SEARCH_PUNCTUATION = /[^\p{L}\p{N}]+/gu;

export function normalizeArabicForSearch(input: string): string {
  const words = input
    .normalize("NFKC")
    .replace(ARABIC_DIACRITICS, "")
    .replace(COPTIC_MARKS, "")
    .replace(TATWEEL, "")
    .replace(/[إأآٱ]/g, "ا")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(SEARCH_PUNCTUATION, " ")
    .replace(/\s+/g, " ")
    .trim();
  return applySearchAliases(words.includes("ون") ? words.replace(SUBJECT_PLURAL, "$1ين") : words);
}
