type SearchAlias = {
  canonical: string;
  variants: string[];
};

const SAINT_TITLES = ["القديس", "القديسه", "الانبا", "البابا", "مار"];
const DEACON_RANKS = ["الابصالتس", "الاغنسطس", "الشماس"];
const IS_ORDAINED = ["يترسم", "بيترسم", "اترسم", "هيترسم"];
// After the noun, "بيرسم" usually means that the deacon makes the sign of the cross.
const ORDAINS = ["يرسم", "بيرسم"];

const SEARCH_ALIASES: SearchAlias[] = [
  {
    canonical: "القديس جورجيوس",
    variants: ["مار جرجس", "مارجرجس"],
  },
  ...contextualAliases("استشهاد", ["شهاده"], ["القديس", "القديسه"]),
  ...contextualAliases("نياحه", ["موت", "انتقال"], SAINT_TITLES),
  {
    canonical: "ملكي صادق",
    variants: ["ملشي صادق", "ملشيصادق", "ملكيصادق"],
  },
  {
    canonical: "اومونوجينيس",
    variants: ["اومونوجينس"],
  },
  // Deacon ranks: the library uses the Coptic names, which visitors spell in many ways. An
  // English question reaches search as a translation that keeps the English word.
  ...rankAliases("ابصالتس", ["ابسالتس", "ابصلتس", "ابسلتس"], ["psaltos", "Psaltos"]),
  ...rankAliases("اغنسطس", ["اناغنوستيس", "اناغنوسيس"]),
  ...DEACON_RANKS.map((rank) => ({
    canonical: `رسامه ${rank}`,
    variants: [
      ...[...IS_ORDAINED, ...ORDAINS].map((verb) => `${verb} ${rank}`),
      ...IS_ORDAINED.map((verb) => `${rank} ${verb}`),
    ],
  })),
];

function contextualAliases(
  canonicalEvent: string,
  eventVariants: string[],
  titles: string[],
): SearchAlias[] {
  return titles.map((title) => ({
    canonical: `${canonicalEvent} ${title}`,
    variants: eventVariants.map((variant) => `${variant} ${title}`),
  }));
}

function rankAliases(canonical: string, spellings: string[], latinNames: string[] = []): SearchAlias[] {
  return [
    { canonical, variants: [...spellings, ...latinNames] },
    { canonical: `ال${canonical}`, variants: spellings.map((spelling) => `ال${spelling}`) },
  ];
}

// Compiled once: this runs for every text field of every record scored in a search. Grouped by
// first word, because looking for that word is what costs time.
const ALIAS_RULES = new Map<string, Array<{ pattern: RegExp; replacement: string }>>();
for (const { canonical, variants } of SEARCH_ALIASES) {
  for (const variant of variants) {
    const words = variant.trim().split(/\s+/);
    const rules = ALIAS_RULES.get(words[0]) ?? [];
    rules.push({
      pattern: new RegExp(`(^|\\s)${words.map(escapeRegExp).join("\\s+")}(?=\\s|$)`, "gu"),
      replacement: `$1${canonical}`,
    });
    ALIAS_RULES.set(words[0], rules);
  }
}

export function applySearchAliases(input: string): string {
  let value = input;

  for (const [firstWord, rules] of ALIAS_RULES) {
    if (!value.includes(firstWord)) continue;
    for (const { pattern, replacement } of rules) value = value.replace(pattern, replacement);
  }

  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
