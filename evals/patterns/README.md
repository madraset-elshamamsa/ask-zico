# Which answer pattern works best?

Ask Zico searches once and asks the model for one answer. This experiment tested that setup against
four patterns that are often recommended instead, including an agent that calls tools. The simple
setup stayed.

## Result, 24 December 2026

77 questions from [`site-pages`](../site-pages/), once per pattern, on Gemini 3.1 Flash-Lite. 58 have
an answer on the site and 19 are off-topic. Three more questions had no saved search result to start
from. Every pattern declined all 19 off-topic questions.

| Pattern | Right | Partly right | Wrong | Declined | Model calls per question | Median time | Slowest 5% start at | Cost per 1,000 questions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| One answer (the live setup) | 51 | 3 | 0 | 4 | 1.00 | 2.8 s | 19.3 s | $2.07 |
| Search again after a decline | 53 | 4 | 0 | 1 | 1.35 | 3.3 s | 33.2 s | $2.29 |
| Answer checker | 49 | 3 | 1 | 5 | 1.96 | 5.2 s | 26.8 s | $3.75 |
| Routing by topic | 51 | 4 | 0 | 3 | 1.75 | 4.5 s | 16.7 s | $1.80 |
| Agent that decides when to search | 54 | 1 | 2 | 1 | 1.06 | 3.1 s | 24.7 s | $2.55 |

- **The agent** had the most right answers. It also gave two wrong ones where the live setup politely
  declines, both without searching again. On a site that teaches church rites, that is a bad trade.
- **The answer checker** rejected a correct answer and rewrote it into the opposite.
- **Search again** looked best here. On 49 real visitor questions its seven extra answers were three
  right, three weak and one wrong, so it did not ship either. Those questions are private.

Cost is what the calls would have cost at list price ($0.25 in and $1.50 out per million tokens, read
on 30 December 2026). The run itself used the free tier. Time covers model calls and extra searches,
not the first search.

## A LangGraph version, 30 December 2026

`graph_agent.py` is the same agent as a LangGraph graph, with one step more: a second model call
checks each draft. Unlike the answer checker above, it cannot rewrite an answer. It can only accept
it, send the agent back to search, or decline. It got the same questions and starting pages. One of
the 77 questions is missing, because the Worker returned an error twice.

| Pattern | Right | Partly right | Wrong | Declined | Model calls per question | Median time | Slowest 5% start at | Cost per 1,000 questions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| LangGraph agent with a check | 33 | 0 | 0 | 24 | 5.03 | 4.3 s | 41.9 s | $14.21 |

**It is safe and not useful.** Nothing it said was graded wrong, and it declined all 19 off-topic
questions. But it also declined 24 of 57 questions that the site answers, at about seven times the
cost of the live setup.

- The search was not the problem. The right page was there for 23 of those 24 questions, and the live
  setup had answered 20 of them correctly.
- The check was. In 22 of the 24, the last thing that happened was the check rejecting a draft. Often
  it contradicted itself: it said that "I=3=c" was wrong and that the page says "I=3=c", or placed a
  rite in one part of the liturgy and, on the next draft, in another.
- The check rejected at least one draft on 31 questions. Only 8 of them ended with an answer.

So a small model is a poor judge of its own drafts, whichever framework runs the loop. LangGraph
itself worked as expected. The limits and the order of steps are easier to read as a graph, but the
result comes from the check, not from the library.

## How the answers were scored

An AI model graded each distinct answer as right, partly right or wrong against the short `reference`
note in the question file. A declined answer is counted on its own, never as wrong.

- **24 December patterns:** the grader did not see which pattern wrote an answer. A person then checked
  the ones marked wrong or partly right.
- **LangGraph version:** the grader knew which pattern it was reading, and no person has checked the
  33 grades yet. All 33 were marked right, so read that number with care.

[`results/`](results/) holds one row per question and pattern: the grade, model calls, searches,
tokens and seconds. The answers themselves are not published, because they quote the library.

```sh
python score.py results/2026-12-24.csv
python score.py results/2026-12-30-graph.csv
```

## What this does not prove

- The gaps are one to three questions, from one run. They are hints.
- These questions had already been used to improve Ask Zico. A final verdict needs new ones.
- Another library, model or prompt could have a different winner.

## Run it

Python 3.13. You need a Gemini key and a deployed Worker with its evaluation token. The tests need
neither.

```sh
pip install -r requirements.txt
python -m pytest

export GEMINI_API_KEY=... ASSISTANT_EVAL_TOKEN=...
python run_patterns.py --worker-url https://your-worker.example --first-search \
  --questions ../site-pages/questions.jsonl --out ../../.local/patterns
```

Replies are cached in the output folder, so a run that stops at a daily limit continues where it
stopped. Extra searches use the Worker's evaluation quota.
