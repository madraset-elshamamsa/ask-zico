"""Reads a question set from the evals folder."""
import dataclasses
import hashlib
import json
import pathlib
import re

EVALS = pathlib.Path(__file__).resolve().parents[2]


class UnknownSet(Exception):
    pass


class FrozenHoldout(Exception):
    pass


class InvalidSet(Exception):
    pass


@dataclasses.dataclass(frozen=True)
class QuestionSet:
    name: str
    sha256: str
    questions: list


def load(name, folder=EVALS):
    path = pathlib.Path(folder, name, "questions.jsonl")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name) or not path.is_file():
        raise UnknownSet(name)
    # A frozen set may be asked only once, by tools/holdout-eval.mjs, which keeps the evidence.
    if path.with_name("lock.json").exists():
        raise FrozenHoldout(name)
    data = path.read_bytes()
    questions = [json.loads(line) for line in data.decode("utf-8").splitlines() if line.strip()]
    ids = {question.get("id") for question in questions}
    if not questions or len(ids) < len(questions) or not all(ids):
        raise InvalidSet(name)
    return QuestionSet(name, hashlib.sha256(data).hexdigest(), questions)
