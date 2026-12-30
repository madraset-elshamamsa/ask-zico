import { describe, expect, test, vi } from "vitest";
import { detectMessageLanguage, isMeaningfullyArabic, isMeaningfullyEnglish, translateEnglishRetrievalQuery } from "../src/language";
import type { Env } from "../src/types";

describe("isMeaningfullyArabic with source text", () => {
  const answer = "المثال الأول يستخدم الرموز 5 s g h q فقط، والمثال الثاني يستخدم y z d j فقط";
  test("ignores Latin-keyed Coptic letters copied from the source", () => {
    expect(isMeaningfullyArabic(answer)).toBe(false);
    expect(isMeaningfullyArabic(answer, "رموز المثال: s g h q ثم y z d j")).toBe(true);
  });
  test("still rejects an English answer to an Arabic question", () =>
    expect(isMeaningfullyArabic("These symbols appear in the first example.", "رموز المثال: s g h q")).toBe(false));
});

describe("isMeaningfullyEnglish with source text", () => {
  const names = "طون سينا\nفول إيفول\nافرحي يا مريم\nتين أوأوشت\nالليلويا إي إي إيخون\nأرباع الناقوس\nمحير عيد الميلاد";
  test("ignores Arabic names listed from the source", () => {
    const answer = `The hymns of this class are:\n${names}`;
    expect(isMeaningfullyEnglish(answer)).toBe(false);
    expect(isMeaningfullyEnglish(answer, names)).toBe(true);
  });
  test.each([names, `PDF ${names}`, "الترانيم في الفصل ده كتير جدا والولاد بيحبوها the class"])("still rejects an Arabic answer: %j", (answer) =>
    expect(isMeaningfullyEnglish(answer, names)).toBe(false));
});

describe("detectMessageLanguage", () => {
  test("classifies Arabic-script messages as Arabic", () => expect(detectMessageLanguage("ما معنى الطريق الداخلي؟")).toBe("ar"));
  test("classifies Latin-script messages as English", () => expect(detectMessageLanguage("What does the inner path mean?")).toBe("en"));
  test("keeps mixed Arabic questions in the Arabic retrieval path", () => expect(detectMessageLanguage("ما معنى inner path؟")).toBe("ar"));
  test("rejects unsupported scripts", () => expect(detectMessageLanguage("こんにちは")).toBe("unsupported"));
  test("rejects messages containing unsupported letter scripts", () => expect(detectMessageLanguage("hello こんにちは")).toBe("unsupported"));
  test("does not classify French or Spanish prose as English merely because it uses Latin script", () => {
    expect(detectMessageLanguage("Bonjour, comment allez-vous ?")).toBe("unsupported");
    expect(detectMessageLanguage("¿Qué significa el camino interior?")).toBe("unsupported");
    expect(detectMessageLanguage("Dimmi il significato")).toBe("unsupported");
    expect(detectMessageLanguage("Explique le bapteme")).toBe("unsupported");
    expect(detectMessageLanguage("Dime el significado")).toBe("unsupported");
    expect(detectMessageLanguage("Was ist Taufe")).toBe("unsupported");
    expect(detectMessageLanguage("Diga o significado")).toBe("unsupported");
    expect(detectMessageLanguage("baptême")).toBe("unsupported");
    expect(detectMessageLanguage("resurrección")).toBe("unsupported");
  });
  test("keeps English questions and compact hymn or proper-name lookups supported", () => {
    expect(detectMessageLanguage("What does the inner path mean?")).toBe("en");
    expect(detectMessageLanguage("Omonogenis")).toBe("en");
    expect(detectMessageLanguage("Saint Athanasius")).toBe("en");
    expect(detectMessageLanguage("baptism")).toBe("en");
    expect(detectMessageLanguage("explain baptism")).toBe("en");
    expect(detectMessageLanguage("resurrection")).toBe("en");
    expect(detectMessageLanguage("hymn timing")).toBe("en");
    expect(detectMessageLanguage("when is the hymn chanted")).toBe("en");
    expect(detectMessageLanguage("what does baptism mean")).toBe("en");
    expect(detectMessageLanguage("Jesus miracles")).toBe("en");
    expect(detectMessageLanguage("vespers incense")).toBe("en");
    expect(detectMessageLanguage("martyrdom")).toBe("en");
    expect(detectMessageLanguage("Bible genealogy")).toBe("en");
  });

  test("translates English retrieval queries through Gemini", async () => {
    const result = await translateEnglishRetrievalQuery("What is the inner path?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async (_url, init) => {
        expect(JSON.stringify(init?.body)).toContain("What is the inner path?");
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ما هو الطريق الداخلي؟" }] } }] }));
      },
    } as Env);
    expect(result).toMatchObject({ ok: true, query: "ما هو الطريق الداخلي؟", provider: "gemini", estimatedModelCostUsd: 0.001 });
  });

  test("moves to the backup translator when the first call times out", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const result = await translateEnglishRetrievalQuery("What is the inner path?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_API_KEY: "backup-key",
      ASSISTANT_LLM_FETCH: async (url) => {
        if (String(url).includes("generateContent")) throw new DOMException("timed out", "TimeoutError");
        return Response.json({ choices: [{ message: { content: "ما هو الطريق الداخلي؟" } }] });
      },
    } as Env);

    expect(result).toMatchObject({ ok: true, provider: "openrouter" });
    expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
    timeout.mockRestore();
  });

  test("asks the translator to preserve source terms and add canonical Arabic aliases without extra details", async () => {
    const result = await translateEnglishRetrievalQuery("When is the Omonogenis hymn chanted?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { contents?: Array<{ parts?: Array<{ text?: string }> }> };
        const prompt = request.contents?.[0]?.parts?.[0]?.text ?? "";
        const followsRetrievalContract = prompt.includes("add its canonical Arabic spelling or transliteration")
          && prompt.includes("Do not add facts, titles, or qualifiers");
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{
            text: followsRetrievalContract
              ? "متى يُقال لحن أومونوجينيس (Omonogenis)؟"
              : "متى يُقال لحن Omonogenis؟",
          }] } }],
        }));
      },
    } as Env);

    expect(result).toMatchObject({
      ok: true,
      query: "متى يُقال لحن أومونوجينيس (Omonogenis)؟",
      provider: "gemini",
    });
  });

  test("does not embed a query-specific terminology glossary in the translation prompt", async () => {
    const result = await translateEnglishRetrievalQuery("How is the Anaphora prayed?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { contents?: Array<{ parts?: Array<{ text?: string }> }> };
        const prompt = request.contents?.[0]?.parts?.[0]?.text ?? "";
        expect(prompt).not.toContain("Anaphora = الأنافورا");
        expect(prompt).not.toContain("Omonogenis = أومونوجينيس");
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "كيف تُصلى الأنافورا (Anaphora)؟" }] } }] }));
      },
    } as Env);

    expect(result).toMatchObject({ ok: true, query: "كيف تُصلى الأنافورا (Anaphora)؟" });
  });

  test("asks for literal retrieval translation without paraphrasing or broadening", async () => {
    const result = await translateEnglishRetrievalQuery("What were the main events in David's life?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { contents?: Array<{ parts?: Array<{ text?: string }> }> };
        const prompt = request.contents?.[0]?.parts?.[0]?.text ?? "";
        const translated = prompt.includes("Translate literally without paraphrasing or broadening")
          ? "ما أهم الأحداث في حياة داود (David)؟"
          : "ما هي الأحداث الرئيسية في حياة داود النبي (David)؟";
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: translated }] } }] }));
      },
    } as Env);

    expect(result).toMatchObject({ ok: true, query: "ما أهم الأحداث في حياة داود (David)؟" });
  });

  test.each([
    {
      label: "canonical hymn terminology",
      english: "What does the hymn title Omonogenis mean?",
      providerOutput: "ما معنى عنوان الترتيلة أومونوجينيس (Omonogenis)؟",
      expected: "ما معنى عنوان الترتيلة أومونوجينيس (Omonogenis)؟",
    },
    {
      label: "literal main-events phrasing",
      english: "What were the main events in David's life?",
      providerOutput: "ما هي الأحداث الرئيسية في حياة داود (David)؟",
      expected: "ما هي الأحداث الرئيسية في حياة داود (David)؟",
    },
  ])("returns the provider's $label translation without hardcoded rewriting", async ({ english, providerOutput, expected }) => {
    const result = await translateEnglishRetrievalQuery(english, {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: providerOutput }] } }],
      })),
    } as Env);

    expect(result).toMatchObject({ ok: true, query: expected });
  });

  test("uses OpenRouter when Gemini has a provider failure", async () => {
    const result = await translateEnglishRetrievalQuery("What is the inner path?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key", ASSISTANT_LLM_API_KEY: "openrouter-key", ASSISTANT_CHAT_MODEL: "test/model",
      ASSISTANT_LLM_FETCH: async (url) => String(url).includes("generativelanguage") ? new Response("busy", { status: 503 }) : new Response(JSON.stringify({ choices: [{ message: { content: "ما هو الطريق الداخلي؟" } }] })),
    } as Env);
    expect(result).toMatchObject({ ok: true, query: "ما هو الطريق الداخلي؟", provider: "openrouter" });
  });

  test("uses OpenRouter when Gemini returns invalid non-Arabic output", async () => {
    const result = await translateEnglishRetrievalQuery("What is the inner path?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key", ASSISTANT_LLM_API_KEY: "openrouter-key",
      ASSISTANT_LLM_FETCH: async (url) => String(url).includes("generativelanguage")
        ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "inner path" }] } }] }))
        : new Response(JSON.stringify({ choices: [{ message: { content: "ما هو الطريق الداخلي؟" } }] })),
    } as Env);
    expect(result).toMatchObject({ ok: true, query: "ما هو الطريق الداخلي؟", provider: "openrouter" });
  });

  test.each(["المعمودية", "القيامة", "صوم", "صلاة", "صليب", "قداس"])("accepts a substantive one-word Arabic translation: %s", async (translatedQuery) => {
    const result = await translateEnglishRetrievalQuery("baptism", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: translatedQuery }] } }],
      })),
    } as Env);
    expect(result).toMatchObject({ ok: true, provider: "gemini", query: translatedQuery });
  });

  test("rejects a non-substantive two-letter Arabic translation", () => {
    expect(isMeaningfullyArabic("ال")).toBe(false);
  });

  test.each([
    ["At which liturgy are the Commemoration of the Saints and the prayer for the departed left out?", "في أي قداس يتم حذف تذكار القديسين (Commemoration of the Saints) وصلاة الراقدين (prayer for the departed)؟"],
    ["When does the Midnight Praise start?", "متى تبدأ التسبحة (Midnight Praise)؟"],
    ["What is the Midnight Praise?", "ما هي التسبحة (Midnight Praise)؟"],
    ["When do we pray the Midnight Praise?", "متى نصلي التسبحة (Midnight Praise)؟"],
    ["When was the council (synod) of Nicaea held?", "متى عُقد مجمع نيقية (Council of Nicaea)؟"],
    ["How do you say 'this' and 'these' in Coptic?", 'كيف تقول "this" و "these" في القبطية (Coptic)؟'],
  ])("accepts a translation that repeats the question's words: %s", async (query, text) => {
    expect(await translateEnglishRetrievalQuery(query, {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async () => Response.json({ candidates: [{ content: { parts: [{ text }] } }] }),
    })).toMatchObject({ ok: true, provider: "gemini" });
  });

  test("adds a church term to the prompt only when the question names it", async () => {
    const promptFor = async (query: string) => {
      let prompt = "";
      await translateEnglishRetrievalQuery(query, {
        ASSISTANT_GEMINI_API_KEY: "gemini-key",
        ASSISTANT_LLM_FETCH: async (_url, init) => {
          prompt = JSON.parse(String(init?.body)).contents[0].parts[0].text;
          return Response.json({ candidates: [{ content: { parts: [{ text: "سؤال بالعربي" }] } }] });
        },
      });
      return prompt;
    };
    expect(await promptFor("Summarize the book of Acts")).toContain("Synaxarium السنكسار. Do not");
    expect(await promptFor("Why do we say the prayer for the departed?")).toContain("Synaxarium السنكسار. Do not");
    expect(await promptFor("Why is the reading from Acts mournful?")).toContain("Synaxarium السنكسار, the reading from Acts in the liturgy الإبركسيس. Do not");
    expect(await promptFor("When are the Commemoration of the Saints and the prayer for the departed left out?"))
      .toContain("السنكسار, Commemoration of the Saints المجمع, prayer for the departed الترحيم. Do not");
  });

  test("rejects an echo of the English question", async () => {
    const result = await translateEnglishRetrievalQuery("What is the Midnight Praise?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_FETCH: async () => Response.json({ candidates: [{ content: { parts: [{ text: "What is the Midnight Praise? التسبحة" }] } }] }),
    });
    expect(result.ok).toBe(false);
  });

  test("rejects mostly-English Gemini output containing only a token Arabic fragment", async () => {
    let calls = 0;
    const result = await translateEnglishRetrievalQuery("What is the inner path?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_API_KEY: "openrouter-key",
      ASSISTANT_LLM_FETCH: async (url) => {
        calls += 1;
        return String(url).includes("generativelanguage")
          ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ال inner path meaning and explanation" }] } }] }))
          : new Response(JSON.stringify({ choices: [{ message: { content: "ما معنى الطريق الداخلي؟" } }] }));
      },
    } as Env);
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: true, provider: "openrouter", query: "ما معنى الطريق الداخلي؟" });
  });

  test("requires Arabic to be the clear majority while allowing one preserved title", async () => {
    let calls = 0;
    const result = await translateEnglishRetrievalQuery("When is Omonogenis chanted?", {
      ASSISTANT_GEMINI_API_KEY: "gemini-key",
      ASSISTANT_LLM_API_KEY: "openrouter-key",
      ASSISTANT_LLM_FETCH: async (url) => {
        calls += 1;
        return String(url).includes("generativelanguage")
          ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ما معنى الطريق الداخلي inner path meaning" }] } }] }))
          : new Response(JSON.stringify({ choices: [{ message: { content: "متى يُقال لحن Omonogenis؟" } }] }));
      },
    } as Env);
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: true, provider: "openrouter", query: "متى يُقال لحن Omonogenis؟" });
  });

  test("returns a translation failure without inventing an Arabic query", async () => {
    const result = await translateEnglishRetrievalQuery("What is the inner path?", { ASSISTANT_GEMINI_API_KEY: "gemini-key", ASSISTANT_LLM_FETCH: async () => new Response("busy", { status: 503 }) } as Env);
    expect(result).toMatchObject({ ok: false, status: "failed", estimatedModelCostUsd: 0.001 });
  });

  test("returns missing_config without using OpenRouter as the primary translator", async () => {
    let calls = 0;
    const result = await translateEnglishRetrievalQuery("What is the inner path?", {
      ASSISTANT_LLM_API_KEY: "openrouter-key",
      ASSISTANT_LLM_FETCH: async () => { calls += 1; return new Response("unexpected"); },
    } as Env);
    expect(result).toMatchObject({ ok: false, status: "missing_config" });
    expect(calls).toBe(0);
  });
});
