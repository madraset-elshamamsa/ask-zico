"""Build the scorecard from a results file: python score.py results/2026-12-24.csv"""
import csv
import json
import pathlib
import statistics
import sys

QUESTIONS = pathlib.Path(__file__).parent.parent / "site-pages" / "questions.jsonl"
# Gemini 3.1 Flash-Lite list price per million tokens, read on 30 December 2026.
USD_IN, USD_OUT = 0.25, 1.50


def scorecard(path):
    kinds = {q["id"]: q["kind"] for q in map(json.loads, QUESTIONS.read_text("utf-8").splitlines())}
    with open(path, encoding="utf-8", newline="") as file:
        rows = list(csv.DictReader(file))
    table = []
    for pattern in dict.fromkeys(row["pattern"] for row in rows):
        mine = [row for row in rows if row["pattern"] == pattern]
        answerable = [row for row in mine if kinds[row["id"]] == "answerable"]
        off_topic = [row for row in mine if kinds[row["id"]] != "answerable"]
        seconds = sorted(float(row["seconds"]) for row in mine)
        mean = lambda field: sum(int(row[field]) for row in mine) / len(mine)
        table.append({
            "pattern": pattern,
            **{grade: sum(row["grade"] == grade for row in answerable) for grade in ("right", "partly", "wrong", "declined")},
            "off_topic_declined": f"{sum(row['grade'] == 'declined' for row in off_topic)}/{len(off_topic)}",
            "calls": round(mean("calls"), 2),
            "median_s": round(statistics.median(seconds), 1),
            "p95_s": round(seconds[int(0.95 * len(seconds))], 1),
            "tokens_in": round(mean("tokens_in")),
            "usd_per_1000": round((mean("tokens_in") * USD_IN + mean("tokens_out") * USD_OUT) / 1000, 2),
        })
    return table


if __name__ == "__main__":
    table = scorecard(sys.argv[1])
    print("| " + " | ".join(table[0]) + " |\n|" + " --- |" * len(table[0]))
    for row in table:
        print("| " + " | ".join(map(str, row.values())) + " |")
