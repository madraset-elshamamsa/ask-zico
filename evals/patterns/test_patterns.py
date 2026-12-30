"""Offline tests: a scripted model and a fake search, so no key or network is needed."""
import pathlib

import pytest
from langgraph.checkpoint.memory import InMemorySaver

import graph_agent
import run_patterns
import score

HERE = pathlib.Path(__file__).parent
ITEM = {"id": "q1", "locale": "en", "query": "What is read first?"}


def chunk(name):
    return {"chunk_id": name, "title": name, "section": None, "content_type": "article", "url": f"https://example.test/{name}", "text": f"Text of {name}.", "semanticDomain": "taqs"}


def call(name, **args):
    return {"role": "model", "parts": [{"functionCall": {"name": name, "args": args}}]}


def submit(answer="The Epistle is read first.", cited=("C1",), status="ANSWERED"):
    return call("submit_answer", status=status, answer=answer, confidence="high", cited_chunk_ids=list(cited))


class FakeTrace:
    """Plays back model turns and check verdicts in order. An exception in the script is raised."""

    def __init__(self, turns, verdicts=()):
        self.turns, self.verdicts = list(turns), list(verdicts)
        self.steps, self.queries, self.tools_offered, self.searches = [], [], [], 0

    def generate(self, system, user=None, schema=None, contents=None, tools=None):
        self.tools_offered.append([tool["name"] for tool in tools])
        turn = self.turns.pop(0)
        if isinstance(turn, Exception):
            raise turn
        return turn

    def json(self, system, user, schema):
        return self.verdicts.pop(0)

    def search(self, query):
        self.queries.append(query)
        self.searches += 1
        return [chunk(f"found-{len(self.queries)}")]


GOOD, BAD = {"problem": "", "supported": True}, {"problem": "The chunks do not say it.", "supported": False}


def run(trace):
    return graph_agent.run_graph(trace, ITEM, [chunk("start")])


def test_supported_answer_is_accepted_unchanged():
    result, _ = run(FakeTrace([submit()], [GOOD]))
    assert result == {"declined": False, "answer": "The Epistle is read first.", "cited": ["https://example.test/start"]}


def test_unsupported_answer_sends_the_agent_back_to_search():
    trace = FakeTrace([submit("A guess that is wrong."), call("search_library", query="القراءات"), submit(cited=["C2"])], [BAD, GOOD])
    result, chunks = run(trace)
    assert trace.queries == ["القراءات"]
    assert result["cited"] == ["https://example.test/found-1"]
    assert len(chunks) == 2


def test_an_answer_that_never_passes_the_check_is_declined():
    result, _ = run(FakeTrace([submit("A stubborn guess.")] * 20, [BAD] * 20))
    assert result["declined"] and result["error"] == "not_supported" and result["answer"] == ""


def test_a_missing_verdict_counts_as_unsupported():
    result, _ = run(FakeTrace([submit()] * 20, [{}] * 20))
    assert result["declined"]


def test_searches_stop_at_the_limit():
    trace = FakeTrace([call("search_library", query=f"q{n}") for n in range(3)] + [submit(status="NOT_FOUND_IN_BATCH", cited=[])])
    result, _ = run(trace)
    assert result["declined"] and trace.searches == 3
    assert trace.tools_offered[-1] == ["submit_answer"]


def test_citations_to_unknown_pages_are_declined():
    result, _ = run(FakeTrace([submit(cited=["C9"])]))
    assert result["declined"] and result["error"] == "no_valid_citations"


def test_wrong_language_gets_one_more_try():
    result, _ = run(FakeTrace([submit("تُقرأ الرسالة أولاً في القداس."), submit()], [GOOD]))
    assert not result["declined"]


def test_a_turn_without_a_tool_call_is_declined():
    result, _ = run(FakeTrace([{"role": "model", "parts": [{"text": "Hello"}]}]))
    assert result["error"] == "no_final_answer"


def test_a_failed_run_resumes_without_repeating_the_search():
    trace = FakeTrace([call("search_library", query="القراءات"), run_patterns.Stop("daily limit"), submit(cited=["C2"])], [GOOD])
    graph = graph_agent.build_graph(trace, ITEM, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "q1"}}
    with pytest.raises(run_patterns.Stop):
        graph.invoke(graph_agent.first_state(ITEM, [chunk("start")]), config)
    final = graph.invoke(None, config)
    assert final["draft"]["cited"] == ["https://example.test/found-1"]
    assert trace.queries == ["القراءات"]


def test_plain_agent_searches_then_answers():
    trace = FakeTrace([call("search_library", query="القراءات"), submit(cited=["C2"])])
    result, _ = run_patterns.arm_agent(trace, ITEM, [chunk("start")])
    assert result["cited"] == ["https://example.test/found-1"]


def test_published_scorecard_matches_its_results_file():
    table = {row["pattern"]: row for row in score.scorecard(HERE / "results" / "2026-12-24.csv")}
    assert {name: [row[g] for g in ("right", "partly", "wrong", "declined")] for name, row in table.items()} == {
        "single": [51, 3, 0, 4], "retry": [53, 4, 0, 1], "evaluator": [49, 3, 1, 5], "routing": [51, 4, 0, 3], "agent": [54, 1, 2, 1]}
    assert {row["off_topic_declined"] for row in table.values()} == {"19/19"}


def test_graph_scorecard_matches_the_readme():
    row = score.scorecard(HERE / "results" / "2026-12-30-graph.csv")[0]
    assert [row[key] for key in ("right", "partly", "wrong", "declined", "off_topic_declined")] == [33, 0, 0, 24, "19/19"]
