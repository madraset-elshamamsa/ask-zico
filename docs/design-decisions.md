# Design decisions

The choices that shape Ask Zico, the alternatives, and what each choice costs. The
[product spec](product-spec.md) says what the system must do; the
[architecture](architecture.md) describes the parts. The linked articles go deeper.

| # | Decision | Main reason |
| --- | --- | --- |
| 1 | [Retrieval first, not a free-form agent](#1-retrieval-first-not-a-free-form-agent) | Every answer needs a source that can be checked |
| 2 | [Our own retrieval, not a managed search product](#2-our-own-retrieval-not-a-managed-search-product) | Stable identifiers and exact-word matches |
| 3 | [Two texts for every chunk](#3-two-texts-for-every-chunk) | Search needs normalized text; readers need the original |
| 4 | [The model returns source IDs, and the Worker checks them](#4-the-model-returns-source-ids-and-the-worker-checks-them) | A model can invent a link |
| 5 | [A backup model for outages, not for better answers](#5-a-backup-model-for-outages-not-for-better-answers) | A second model can't supply missing evidence |
| 6 | [Topics guide the search and stay hidden](#6-topics-guide-the-search-and-stay-hidden) | Visitors shouldn't have to pick a library |
| 7 | [Translate the question, not the content](#7-translate-the-question-not-the-content) | One reviewed source in one language |
| 8 | [A proxy between the browser and the Worker](#8-a-proxy-between-the-browser-and-the-worker) | A browser can't keep a secret |
| 9 | [Reserve quota before calling a model](#9-reserve-quota-before-calling-a-model) | A limit found afterwards is too late |
| 10 | [Give up on a slow model early, but not on translation](#10-give-up-on-a-slow-model-early-but-not-on-translation) | Speed matters, except where it costs the right page |
| 11 | [Write pass limits before looking at results](#11-write-pass-limits-before-looking-at-results) | A score on tuned questions proves little |

## 1. Retrieval first, not a free-form agent

**Choice.** Each question follows a fixed path: check the caller, reserve quota, search, load the
original text, answer from it, check the sources, reply.

**Alternative.** An agent that decides for itself which tools to call and when to stop.

**Cost.** It can't plan several steps, so a question that needs several searches is harder to
answer well. In return, any answer can be traced step by step.

## 2. Our own retrieval, not a managed search product

**Choice.** Vectorize suggests pages by meaning, and keyword lookups add exact names and titles. The
Worker merges and ranks both.

**Alternative.** Cloudflare AI Search, tested on 40 sermon questions. In that setup it returned its
own opaque IDs, its keyword search contributed no results, and its chunking could separate a
chunk's search text from its readable text. This was a check of fit for this project, not a general
benchmark of the product.

**Cost.** More code to maintain, and ranking that needs regression tests as the content grows.

[Read more: design alternatives and choices](https://emad-ashraf.vercel.app/articles/ask-zico/02-design-alternatives-and-choices)

## 3. Two texts for every chunk

**Choice.** Each chunk has a `search_text`, normalized for Arabic spelling and Egyptian dialect, and
the original `text`. Search uses the first. Answers and citations use only the second. One
`chunk_id` links them across every store.

**Alternative.** One text for both. Normalizing it would damage what readers see, and leaving it
untouched would miss common spellings.

**Cost.** Ingestion has to keep the two in step.

[Read more: ingestion](https://emad-ashraf.vercel.app/articles/ask-zico/03-ingestion-pipeline)

## 4. The model returns source IDs, and the Worker checks them

**Choice.** The model returns an answer and the IDs of the chunks it used. The Worker accepts only
IDs that it supplied, then builds each title and link from its own records.

**Alternative.** Ask the model to write its own citations.

**Cost.** Some usable answers are rejected because an ID is wrong. The check also proves only where a
citation came from, not that the page supports the sentence. That still takes a human reviewer.

[Read more: grounded answers](https://emad-ashraf.vercel.app/articles/ask-zico/05-grounded-answer-generation-and-guardrails)

## 5. A backup model for outages, not for better answers

**Choice.** Another model is tried when one fails, times out, or has no quota left. It is not tried
when a model read the evidence and found no answer.

**Alternative.** Keep asking models until one answers. That rewards the most confident model, not the
best evidence.

**Cost.** Some questions that another model could have answered are declined.

## 6. Topics guide the search and stay hidden

**Choice.** The Worker scores each question against internal topics such as hymns, rites, and the
Bible, and searches one or several.

**Alternative.** Let visitors choose a library, or search everything equally.

**Cost.** The topic rules need upkeep as libraries are added.

## 7. Translate the question, not the content

**Choice.** An English question is translated into Arabic for the search, and the model then answers in
English from the Arabic source.

**Alternatives.** Keep a translated copy of the content, or answer in Arabic and translate the
answer. The first needs review by people for every page. The second adds another step where
church terms can go wrong.

**Cost.** An extra model call for English questions, and source cards that stay in Arabic.

## 8. A proxy between the browser and the Worker

**Choice.** The browser talks to the website, and the website's server talks to the Worker. The
server holds the key, checks the request, and sends opaque identifiers.

**Alternative.** Call the Worker directly from the page, which would expose its key and let anyone
use up the quota.

**Cost.** One more hop, and a contract to keep in step. That is why the
[OpenAPI contract](../contract/openapi.yaml), its fixtures, and a local stub are part of the project.

[Read more: architecture and integration](https://emad-ashraf.vercel.app/articles/ask-zico/01-idea-demo-architecture-and-website-integration)

## 9. Reserve quota before calling a model

**Choice.** Limits are reserved in D1 in one atomic step before any model call. If the reservation
fails, the visitor gets search or sources instead.

**Alternative.** Count usage afterwards, or wait for the provider to refuse.

**Cost.** If the quota store is down, no answers are generated.

[Read more: economics](https://emad-ashraf.vercel.app/articles/ask-zico/09-economics)

## 10. Give up on a slow model early, but not on translation

**Choice.** When a backup is left, an answer model gets 5 seconds before the next one is tried.
Translation keeps its full 10 seconds.

**Alternative.** The same short limit for both. It was tried in December 2026 and undone: the backup
translator chose a different word for "catechumens", and the question no longer found its page.

**Cost.** A slow translation makes the whole reply slow.

## 11. Write pass limits before looking at results

**Choice.** Development questions are for tuning. A holdout is a new set of questions, with its pass
limits and a hash of the questions locked before a single run. Failures are published.

**Alternative.** Report the score on the questions used for tuning.

**Cost.** Each holdout can be used once, and then new questions have to be written. No holdout has
been run yet. See [evaluation](evaluation.md).

[Read more: evaluation](https://emad-ashraf.vercel.app/articles/ask-zico/06-evaluation)
