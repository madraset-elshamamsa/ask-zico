"""Compare answer patterns for Ask Zico on the same questions and the same starting pages.

Every pattern uses the live answer model and the live answer prompt of 24 December 2026.
Model and search replies are cached on disk, so an interrupted run continues where it stopped.

Patterns
  single     one answer call, as the live version does
  routing    classify the question; decline off-topic ones; search again if the pages are from the wrong area
  evaluator  check the answer against its pages; if it fails, revise once with the feedback
  retry      if the answer is "not found", rewrite the search once and answer again (fixed steps)
  agent      the model decides whether to search again, up to 3 times
  graph      the same agent as a LangGraph graph, with a check that can only search again or decline

See README.md for how to run it.
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request
import uuid

MODEL = "gemini-3.1-flash-lite"
GEMINI = f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent"
ARMS = ["single", "retry", "evaluator", "routing", "agent", "graph"]
MAX_AGENT_SEARCHES = 3


class Stop(Exception):
    pass


class Client:
    def __init__(self, args):
        self.key = os.environ.get("GEMINI_API_KEY")
        self.token = os.environ.get("ASSISTANT_EVAL_TOKEN")
        if not self.key or not self.token:
            raise SystemExit("Set GEMINI_API_KEY and ASSISTANT_EVAL_TOKEN first.")
        self.url = args.worker_url.rstrip("/")
        self.cache = pathlib.Path(args.out, "cache")
        self.cache.mkdir(parents=True, exist_ok=True)
        self.model_gap, self.last_model = args.model_gap, 0.0
        self.new_searches, self.max_searches = 0, args.max_searches

    def _cached(self, kind, payload, call):
        name = hashlib.sha256(json.dumps([kind, payload], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:32]
        path = self.cache / f"{kind}-{name}.json"
        if path.exists():
            return json.loads(path.read_text("utf-8"))
        result = call()
        # Write a whole file or none, so a run that is killed here does not leave a broken reply.
        part = path.with_suffix(f".{uuid.uuid4().hex}.part")
        part.write_text(json.dumps(result, ensure_ascii=False), "utf-8")
        part.replace(path)
        return result

    @staticmethod
    def _post(url, headers, payload, timeout):
        request = urllib.request.Request(url, json.dumps(payload).encode(), {"content-type": "application/json", "user-agent": "ask-zico-evals", **headers})
        started = time.perf_counter()
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = json.load(response)
        return {"body": body, "seconds": time.perf_counter() - started}

    def _retrying(self, what, url, headers, payload, timeout):
        for attempt in range(4):
            try:
                return self._post(url, headers, payload, timeout)
            except urllib.error.HTTPError as error:
                detail = error.read().decode("utf-8", "replace")[:600]
                if error.code == 429 and "PerDay" in detail:
                    raise Stop(f"{what}: today's free limit is used up")
                if error.code not in (408, 409, 429, 500, 502, 503, 504) or attempt == 3:
                    raise Stop(f"{what}: HTTP {error.code} {detail[:300]}")
            except (TimeoutError, OSError, ValueError) as error:
                if attempt == 3:
                    raise Stop(f"{what}: {type(error).__name__}")
            time.sleep(15 * (attempt + 1))

    def model(self, payload):
        def call():
            time.sleep(max(0.0, self.model_gap - (time.time() - self.last_model)))
            try:
                return self._retrying("Gemini", GEMINI, {"x-goog-api-key": self.key}, payload, 60)
            finally:
                self.last_model = time.time()
        return self._cached("model", payload, call)

    def search(self, query):
        def call():
            if self.new_searches >= self.max_searches:
                raise Stop("search budget for this run is used up")
            self.new_searches += 1
            time.sleep(2)
            payload = {"conversation_id": "lab-search", "message": query, "locale": "ar", "retrieval_only": True, "debug": True}
            reply = self._retrying("Worker search", f"{self.url}/api/assistant/message", {"x-assistant-eval-token": self.token}, payload, 45)
            if "retrieved_chunks" not in reply["body"] or reply["body"].get("confidence") != "retrieval_only":
                raise Stop(f"Worker search: unexpected reply {reply['body'].get('debug', {}).get('answer')}")
            return {"seconds": reply["seconds"], "chunks": [slim(c) for c in reply["body"]["retrieved_chunks"]]}
        return self._cached("search", query, call)


def slim(chunk):
    return {k: chunk.get(k) for k in ("chunk_id", "title", "section", "content_type", "url", "text", "semanticDomain")}


# --- the live version's answer prompt (worker/src/answer.ts, compact context) ---

def answer_prompt(locale):
    tone = ("Answer in clear English. Preserve Arabic source terms, Coptic terms, hymn titles, names, and quoted terms exactly." if locale == "en" else
            "Voice and tone contract: answer in Egyptian Arabic, friendly and respectful, concise and conversational, not overly formal MSA unless quoting sources, and do not invent slang.")
    return "\n".join([
        "You are Ask Zico, a citation-bound assistant for the configured knowledge library.",
        "Answer only from the provided chunks. If the chunks do not explicitly support the answer, return status NOT_FOUND_IN_BATCH, an empty answer, low confidence, and no cited_chunk_ids.",
        "For religious and liturgical questions about rites, fast dates, hymn timing, sacramental details, or church practice, refusal is better than speculation unless the provided chunks explicitly answer the question.",
        "Preserve Coptic terms, hymn titles, and transliterated text exactly as they appear in the source.",
        tone,
        "Use this constrained Markdown subset in the answer field: paragraphs, bullet lists, and bold text only.",
        "When an answer contains multiple events, stages, or distinct points, format each one as a separate bullet item or paragraph using real newline characters.",
        "Never place multiple bold section labels in one paragraph.",
        "Do not include raw HTML, tables, headings, images, or source links in the answer field.",
        "When retrieved chunks conflict or cover nearby but different events, prefer chunks whose title or section best matches the user's requested topic.",
        "Do not confuse remedies, protections, or safeguards with the thing the user asks to identify. For questions like 'what are X?', answer what X are first, then mention remedies only if directly asked or needed.",
        "If follow_up is provided, use the previous user message and previous assistant answer only to understand what the current short question refers to. The final answer must still be supported by the provided chunks, and cited_chunk_ids must still come from the provided chunks.",
        "Return cited_chunk_ids only. Do not return citation objects, titles, URLs, snippets, or prose outside the JSON object.",
        "The chunks use compact evidence IDs. Every cited_chunk_ids value must return evidence IDs like C1, C2, or C3 from the provided chunks and must directly support the answer.",
        "Return status ANSWERED only when the provided chunks directly support the answer.",
        "Return only JSON matching the requested schema.",
    ])


ANSWER_SCHEMA = {"type": "object", "required": ["status", "answer", "confidence", "cited_chunk_ids"], "properties": {
    "status": {"type": "string", "enum": ["ANSWERED", "NOT_FOUND_IN_BATCH"]}, "answer": {"type": "string"},
    "confidence": {"type": "string", "enum": ["low", "medium", "high"]}, "cited_chunk_ids": {"type": "array", "items": {"type": "string"}}}}


def obj(**properties):
    return {"type": "object", "required": list(properties), "properties": properties}


TEXT, BOOL = {"type": "string"}, {"type": "boolean"}


class Trace:
    """Collects what one arm spent on one question."""

    def __init__(self, client, max_tokens):
        self.client, self.max_tokens = client, max_tokens
        self.calls = self.searches = self.tokens_in = self.tokens_out = 0
        self.model_seconds = self.search_seconds = 0.0
        self.steps = []

    def generate(self, system, user=None, schema=None, contents=None, tools=None):
        payload = {"systemInstruction": {"parts": [{"text": system}]},
                   "contents": contents or [{"role": "user", "parts": [{"text": json.dumps(user, ensure_ascii=False)}]}],
                   "generationConfig": {"temperature": 0, "maxOutputTokens": self.max_tokens}}
        if schema:
            payload["generationConfig"].update(responseMimeType="application/json", responseSchema=schema)
        if tools:
            payload["tools"] = [{"functionDeclarations": tools}]
            payload["toolConfig"] = {"functionCallingConfig": {"mode": "ANY"}}
        reply = self.client.model(payload)
        usage = reply["body"].get("usageMetadata", {})
        self.calls += 1
        self.model_seconds += reply["seconds"]
        self.tokens_in += usage.get("promptTokenCount", 0)
        self.tokens_out += usage.get("candidatesTokenCount", 0) + usage.get("thoughtsTokenCount", 0)
        return (reply["body"].get("candidates") or [{}])[0].get("content") or {}

    def json(self, system, user, schema):
        content = self.generate(system, user, schema)
        try:
            value = json.loads("".join(p.get("text", "") for p in content.get("parts", []) if not p.get("thought")))
            return value if isinstance(value, dict) else {}
        except ValueError:
            return {}

    def search(self, query):
        result = self.client.search(query)
        self.searches += 1
        self.search_seconds += result["seconds"]
        return result["chunks"]


def for_model(chunks):
    return [{"id": f"C{i}", "title": c["title"], "section": c["section"], "content_type": c["content_type"], "excerpt": re.sub(r"\s+", " ", c["text"].strip())[:7000]}
            for i, c in enumerate(chunks, 1)]


def merge(first, second):
    seen = {c["chunk_id"] for c in first}
    return first + [c for c in second if c["chunk_id"] not in seen]


ARABIC, LATIN = re.compile(r"[\u0600-\u06FF]"), re.compile(r"[A-Za-z]")
WORD = re.compile(r"[^\W\d_]+")


def right_language(text, locale, chunks):
    if locale == "en":
        arabic, latin = len(ARABIC.findall(text)), len(LATIN.findall(text))
        return latin >= 3 and latin / (arabic + latin) >= 0.35
    quoted = set(WORD.findall(" ".join(c["text"] for c in chunks)))
    words = WORD.findall(text)
    arabic = sum(bool(ARABIC.search(w)) for w in words)
    other = sum(not ARABIC.search(w) and w not in quoted for w in words)
    return arabic >= 2 and arabic / (arabic + other) >= 2 / 3


def finish(raw, item, chunks):
    """Same acceptance rules as the live version. Returns (result, reason to retry)."""
    text = str(raw.get("answer") or "").strip()
    if raw.get("status") == "NOT_FOUND_IN_BATCH":
        return {"declined": True, "answer": "", "cited": []}, None
    if not text:
        return {"declined": True, "answer": "", "cited": [], "error": "invalid_output"}, "Return exactly one complete JSON object matching the schema."
    cited = []
    for ref in raw.get("cited_chunk_ids") or []:
        match = re.fullmatch(r"C(\d+)", str(ref))
        if match and 1 <= int(match[1]) <= len(chunks) and chunks[int(match[1]) - 1]["url"] not in cited:
            cited.append(chunks[int(match[1]) - 1]["url"])
    if not cited:
        return {"declined": True, "answer": text, "cited": [], "error": "no_valid_citations"}, None
    if not right_language(text, item["locale"], chunks):
        return {"declined": True, "answer": text, "cited": cited, "error": "wrong_language"}, "Your previous answer used the wrong output language. Use only the required answer language, and keep quoted source terms exact."
    return {"declined": False, "answer": text, "cited": cited}, None


def answer(trace, item, chunks, extra=None):
    result, retry = finish(trace.json(answer_prompt(item["locale"]), {"question": item["query"], **(extra or {}), "chunks": for_model(chunks)}, ANSWER_SCHEMA), item, chunks)
    if retry:
        result, _ = finish(trace.json(answer_prompt(item["locale"]) + "\n" + retry, {"question": item["query"], **(extra or {}), "chunks": for_model(chunks)}, ANSWER_SCHEMA), item, chunks)
    return result


LIBRARY = ("The site is an Arabic library for Coptic Orthodox deacons: church rites and liturgy, feasts and fasts, hymns and the Midnight Praise (tasbeha), "
           "Coptic language lessons, Bible book summaries, church history, saints, and sermons.")


def arm_single(trace, item, chunks):
    return answer(trace, item, chunks), chunks


def arm_retry(trace, item, chunks):
    result = answer(trace, item, chunks)
    if not result["declined"]:
        return result, chunks
    query = trace.json(
        LIBRARY + " A first search did not find the answer. Write one different Arabic search query of at most 12 words. Use the terms a Coptic Orthodox church in Egypt uses "
        "for the subject, in simple standard Arabic, and leave out question words. If the question has nothing to do with the library, set in_scope to false.",
        {"question": item["query"], "titles_found_first": [c["title"] for c in chunks]}, obj(in_scope=BOOL, query=TEXT))
    trace.steps.append(query)
    if not query.get("in_scope") or not query.get("query"):
        return result, chunks
    chunks = merge(trace.search(query["query"]), chunks)
    return answer(trace, item, chunks), chunks


def arm_evaluator(trace, item, chunks):
    result = answer(trace, item, chunks)
    if result["declined"]:
        return result, chunks
    verdict = trace.json(
        "You check a draft answer against its source chunks. supported is true only if every claim in the draft is stated in the chunks. "
        "complete is true only if every part of the question is answered from the chunks. Explain any problem in one or two sentences.",
        {"question": item["query"], "draft_answer": result["answer"], "chunks": for_model(chunks)}, obj(problems=TEXT, supported=BOOL, complete=BOOL))
    trace.steps.append(verdict)
    if verdict.get("supported") and verdict.get("complete"):
        return result, chunks
    revised = answer(trace, item, chunks, {"previous_draft": result["answer"], "reviewer_feedback": verdict.get("problems", ""),
                                           "revision_rule": "Fix the problems using only the chunks. Say plainly which part the chunks do not answer. If the main question is not answered by the chunks, return NOT_FOUND_IN_BATCH."})
    return revised, chunks


AREAS = {"rites": (["taqs"], "طقس"), "hymns": (["al7an", "taqs"], "لحن"), "coptic_language": (["coptic"], "قبطي"), "bible": (["bible"], "الكتاب المقدس"),
         "history_and_saints": (["tari5", "saints"], "تاريخ الكنيسة"), "teaching": (["ta3lim", "bible"], "تعليم")}


def arm_routing(trace, item, chunks):
    route = trace.json(
        LIBRARY + " Classify the question by the part of the library that would answer it. rites includes sacraments, feasts, fasts and ranks of deacons. Use off_topic if no part of the library would. "
        "Also write a short Arabic search query in the terms the church in Egypt uses, without question words.",
        {"question": item["query"]}, obj(area={"type": "string", "enum": [*AREAS, "off_topic"]}, query=TEXT))
    trace.steps.append(route)
    if route.get("area") == "off_topic":
        return {"declined": True, "answer": "", "cited": []}, chunks
    domains, hint = AREAS.get(route.get("area"), ([], ""))
    if domains and route.get("query") and chunks and chunks[0].get("semanticDomain") not in domains:
        chunks = merge(trace.search(f"{hint} {route['query']}"), chunks)
    return answer(trace, item, chunks), chunks


AGENT_TOOLS = [
    {"name": "search_library", "description": "Search the library again. Use when the chunks so far do not explicitly answer every part of the question. Returns up to 5 chunks.",
     "parameters": obj(query={"type": "string", "description": "Arabic search query in the terms the church in Egypt uses, without question words. Make it different from earlier searches."})},
    {"name": "submit_answer", "description": "Give the final answer, or decline with NOT_FOUND_IN_BATCH.", "parameters": ANSWER_SCHEMA}]


def arm_agent(trace, item, chunks):
    system = answer_prompt(item["locale"]).replace("Return only JSON matching the requested schema.", (
        LIBRARY + f" You work in a loop. Read the chunks from the first search, then either call search_library (at most {MAX_AGENT_SEARCHES} times) or call submit_answer. "
        "Before declining a question that belongs to the library, search again at least once. Submit a decline at once when the question does not belong to the library."))
    contents = [{"role": "user", "parts": [{"text": json.dumps({"question": item["query"], "chunks": for_model(chunks)}, ensure_ascii=False)}]}]
    chunks, retried = list(chunks), False
    for _ in range(MAX_AGENT_SEARCHES + 3):
        content = trace.generate(system, contents=contents, tools=AGENT_TOOLS if trace.searches < MAX_AGENT_SEARCHES else AGENT_TOOLS[1:])
        calls = [p["functionCall"] for p in content.get("parts", []) if "functionCall" in p]
        if not calls:
            break
        contents.append(content)
        responses, final = [], None
        for call in calls:
            arguments = call.get("args") or {}
            if call["name"] == "submit_answer":
                final, retry = finish(arguments, item, chunks)
                if retry and not retried:
                    retried, final = True, None
                    output = {"error": retry}
                elif final:
                    return final, chunks
            elif trace.searches < MAX_AGENT_SEARCHES and arguments.get("query"):
                trace.steps.append(arguments["query"])
                known = len(chunks)
                chunks = merge(chunks, trace.search(arguments["query"]))
                output = {"new_chunks": for_model(chunks)[known:]}
            else:
                output = {"error": "No more searches. Submit the answer."}
            responses.append({"functionResponse": {"name": call["name"], **({"id": call["id"]} if "id" in call else {}), "response": output}})
        contents.append({"role": "user", "parts": responses})
    return {"declined": True, "answer": "", "cited": [], "error": "no_final_answer"}, chunks


def arm_graph(trace, item, chunks):
    from graph_agent import run_graph  # only this pattern needs LangGraph
    return run_graph(trace, item, chunks)


PATTERNS = {"single": arm_single, "retry": arm_retry, "evaluator": arm_evaluator, "routing": arm_routing, "agent": arm_agent, "graph": arm_graph}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--worker-url", required=True)
    parser.add_argument("--questions", required=True, help="JSON Lines file in the layout of evals/site-pages/questions.jsonl")
    parser.add_argument("--out", required=True, help="folder for the cache and results.json; keep it out of git")
    start = parser.add_mutually_exclusive_group(required=True)
    start.add_argument("--raw", help="saved Worker replies that hold the starting pages")
    start.add_argument("--first-search", action="store_true", help="get the starting pages from the Worker instead")
    parser.add_argument("--arms", default=",".join(ARMS))
    parser.add_argument("--ids", help="only these question ids, separated by commas")
    parser.add_argument("--max-output-tokens", type=int, default=1000)
    parser.add_argument("--model-gap", type=float, default=4.5, help="seconds between model calls")
    parser.add_argument("--max-searches", type=int, default=130)
    args = parser.parse_args()
    unknown = set(args.arms.split(",")) - set(ARMS)
    if unknown:
        parser.error(f"unknown pattern: {', '.join(sorted(unknown))}")
    client = Client(args)
    items = [json.loads(line) for line in pathlib.Path(args.questions).read_text("utf-8").splitlines() if line]
    if args.ids:
        items = [i for i in items if i["id"] in args.ids.split(",")]
    replies = json.loads(pathlib.Path(args.raw).read_text("utf-8"))["replies"] if args.raw else {}
    rows, stopped = [], None
    try:
        for arm in args.arms.split(","):
            for item in items:
                if args.first_search:
                    chunks = client.search(item["query"])["chunks"]
                elif item["id"] in replies:
                    chunks = [slim(c) for c in replies[item["id"]]["body"]["retrieved_chunks"]]
                else:
                    continue  # the Worker never replied, so there are no starting pages
                trace = Trace(client, args.max_output_tokens)
                result, final_chunks = PATTERNS[arm](trace, item, chunks)
                rows.append({"arm": arm, "id": item["id"], **result, "retrieved": list(dict.fromkeys(c["url"] for c in final_chunks)), "calls": trace.calls, "searches": trace.searches,
                             "tokens_in": trace.tokens_in, "tokens_out": trace.tokens_out, "model_seconds": round(trace.model_seconds, 2), "search_seconds": round(trace.search_seconds, 2), "steps": trace.steps})
                print(arm, item["id"], "declined" if result["declined"] else "answered", result.get("error", ""), f"calls={trace.calls} searches={trace.searches}", flush=True)
    except Stop as error:
        stopped = str(error)
    report = {"model": MODEL, "max_output_tokens": args.max_output_tokens, "finished": stopped is None, "stopped": stopped, "new_searches_this_run": client.new_searches, "rows": rows}
    pathlib.Path(args.out, "results.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), "utf-8")
    print(f"rows {len(rows)}, new searches {client.new_searches}, stopped: {stopped}")
    return 0 if stopped is None else 3


if __name__ == "__main__":
    sys.exit(main())
