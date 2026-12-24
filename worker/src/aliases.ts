type SearchAlias = {
  canonical: string;
  variants: string[];
};

const SAINT_TITLES = ["القديس", "القديسه", "الانبا", "البابا", "مار"];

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

// Compiled once: this runs for every text field of every record scored in a search.
const ALIAS_RULES = SEARCH_ALIASES.flatMap(({ canonical, variants }) =>
  variants.map((variant) => {
    const words = variant.trim().split(/\s+/);
    return {
      firstWord: words[0],
      pattern: new RegExp(`(^|\\s)${words.map(escapeRegExp).join("\\s+")}(?=\\s|$)`, "gu"),
      replacement: `$1${canonical}`,
    };
  })
);

export function applySearchAliases(input: string): string {
  let value = input;

  for (const { firstWord, pattern, replacement } of ALIAS_RULES) {
    if (value.includes(firstWord)) value = value.replace(pattern, replacement);
  }

  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
