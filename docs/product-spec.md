# Product spec

What Ask Zico is for, what it promises, and what it leaves out. The
[design decisions](design-decisions.md) explain how it keeps those promises.

## The problem

[Madraset El Shamamsa](https://madraset-elshamamsa.com) has more than 1,100 pages about Coptic
hymns, rites, language, history, and the Bible. Site search finds pages by their words, but
visitors often arrive with a question, written the way they speak: in Egyptian Arabic, with a
hymn's name spelled by ear, or in English.

A general chatbot will answer such a question fluently even when it doesn't know. For church
rites and teaching, a confident wrong answer is worse than no answer.

## Who it serves

- **Visitors with a question**, who want a short answer and the page it comes from.
- **English speakers**, who can ask and read the answer in English. The sources stay Arabic.
- **Site maintainers**, who need to see which questions fail, and why.
- **Developers**, who can study or adapt the code. It is a reference implementation, not a
  ready-made chatbot for any site.

## What it promises

| # | Requirement | How it is checked |
| --- | --- | --- |
| 1 | Every answer comes from the site's own content and links to its sources | `expected_source_cited` and `unretrieved_citations` in the [evaluation](evaluation.md) |
| 2 | When the content doesn't support an answer, it says so and offers a next step | `out_of_scope_handoff` |
| 3 | It doesn't decline questions that a page answers | `false_handoff` |
| 4 | Arabic and English questions find the same pages | `language_gap`, and the 25-pair bilingual set |
| 5 | The answer is in the language of the message, not of the interface | `answer_language_correct` |
| 6 | It replies within 15 seconds for 95% of questions | `p95_seconds` and `no_reply` |
| 7 | Usage stays within fixed limits, checked before a model is called | Quota tests in `worker/` |
| 8 | Visitors' browsers never hold a key to the Worker | [Contract](../contract/openapi.yaml) and proxy tests |

The limits for the first six are in
[`protocol.json`](../evals/site-pages/protocol.json).

## What a visitor can get back

| Situation | Response |
| --- | --- |
| The content supports an answer | A short answer with source cards |
| A greeting or a common question about the site | A reply written by the site's owner, without a model call |
| A short Arabic question with words the library doesn't contain | A question about what the visitor meant |
| Nothing found supports an answer | A plain "no answer", with site search as the next step |
| The daily limit is reached | Search or sources, without a model call |
| A language other than Arabic or English | Guidance to ask again in one of the two |

A visitor can ask a follow-up question, rate an answer up or down, and ask about the page they
are reading.

## Out of scope

- General knowledge, or anything the site's content doesn't cover.
- Personal spiritual guidance or rulings. Those belong with a priest.
- Translating the site's content. Source titles and excerpts stay in Arabic in both interfaces.
- Taking actions for the visitor.
- Replacing site search, which remains the better tool for browsing.

## Data and privacy

- The site sends opaque visitor and network identifiers, never a name, an email address, or a raw
  IP address.
- The Worker stores the question, how it was handled, and the rating, so that failures can be
  studied. A preview of each answer is cleared after 90 days.
- No corpus, visitor question, or production setting is kept in this repository.

## Current state

Launched on 18 July 2026.

In the [baseline of 24 December 2026](../evals/site-pages/baseline-2026-12-24.md) it met the limits
for finding and citing the right page and for declining out-of-scope questions, but it missed
requirement 6: replies took 15.2 seconds at the 95th percentile, and 3 of 80 questions got none. Counting those
three as misses, requirement 5 falls just short too.
The fixes made since are in the [changelog](../CHANGELOG.md). They have not yet been judged on a
fresh set of questions.
