#!/usr/bin/env python3
"""Seed a llama-swap activity database with dummy tool-call data (issue #30 preview).

Inserts plausible /v1/chat/completions activity rows plus tool_calls
observations so the Stats tab's "Tools & MCP" card renders with ranked
tables (by tool, by source, top targets). Use against a THROWAWAY or
dev database only — it appends rows to whatever DB you point it at.

Usage:
    python3 scripts/dev/seed-tool-stats.py --db /path/to/llama-swap.db
        [--requests 40] [--days 7]

Find the DB path: the `store.path` value in your llama-swap config. If
your config has no `store:` section the activity DB is in-memory and
cannot be seeded (the data dies with the process anyway).

Stop llama-swap first (or accept a brief write lock; the DB is WAL).
"""

import argparse
import json
import random
import sqlite3
import sys
import time

MODELS = ["qwen3-30b", "llama-3.3-70b", "devstral-24b"]

# (tool_name, offered_rate, called_rate, typical target or "")
# mcp__<server>__<tool> names group under "mcp:<server>"; <prefix>__<tool>
# groups under <prefix>; bare names group under "local" — the same
# convention toolstats.go applies to real traffic.
TOOLS = [
    ("mcp__github__search_repositories", 0.9, 0.5, ""),
    ("mcp__github__create_issue", 0.5, 0.2, "docs/TODO.md"),
    ("mcp__filesystem__read_file", 0.8, 0.7, "internal/server/fleet.go"),
    ("mcp__filesystem__list_directory", 0.6, 0.4, "internal/store"),
    ("web__search", 0.7, 0.3, ""),
    ("get_weather", 0.4, 0.15, ""),
]

PEERS = [("local", ""), ("local", ""), ("local", ""), ("peer", "box-a"), ("peer", "gpu-box")]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", required=True, help="path to the llama-swap activity sqlite DB (store.path)")
    parser.add_argument("--requests", type=int, default=40, help="how many dummy chat requests to insert")
    parser.add_argument("--days", type=int, default=7, help="spread the requests over this many past days")
    args = parser.parse_args()

    random.seed(20261224)
    now = int(time.time())
    span = max(args.days, 1) * 86400

    con = sqlite3.connect(args.db)
    try:
        tables = {r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        missing = {"activity", "tool_calls"} - tables
        if missing:
            print(f"error: {args.db} is missing table(s): {', '.join(sorted(missing))}", file=sys.stderr)
            print("is this a llama-swap activity DB (store.path)?", file=sys.stderr)
            return 1

        activity_ids = []
        with con:
            for i in range(args.requests):
                ts = now - random.randint(60, span)  # newest ~1 minute ago
                model = random.choice(MODELS)
                route, peer = random.choice(PEERS)
                inp = random.randint(400, 4000)
                cached = random.choice([0, 0, random.randint(100, min(inp, 2000))])
                out = random.randint(80, 900)
                decode = random.uniform(15, 60)
                prefill = random.uniform(200, 1500)
                # failure rows for a realistic activity table
                status = random.choices([200, 429, 500], weights=[94, 4, 2])[0]
                cur = con.execute(
                    """
                    INSERT INTO activity (
                        ts_created, src, model_id, req_path, resp_content_type,
                        resp_status_code, cache_tokens, draft_tokens, draft_acc_tokens,
                        input_tokens, output_tokens, prompt_per_second, tokens_per_second,
                        duration_ms, error_msg, metadata_json, task, route, peer_id,
                        reasoning_tokens, capture_id, draft_rounds, prompt_ms, decode_ms,
                        queue_ms, cache_restore_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        ts, f"10.0.0.{random.randint(2, 40)}:{random.randint(40000, 60000)}",
                        model, "/v1/chat/completions", "application/json", status,
                        cached, 0, 0, inp, out if status == 200 else 0,
                        round(prefill, 1), round(decode, 1) if status == 200 else 0,
                        random.randint(900, 25000), "", "{}", "chat", route, peer,
                        -1, "", -1, random.randint(120, 3000),
                        int(out / decode * 1000) if status == 200 else -1, -1, -1,
                    ),
                )
                activity_ids.append((cur.lastrowid, ts, model))

            offered = called = 0
            for activity_id, ts, model in activity_ids:
                for idx, (name, _, _, _) in enumerate(random.sample(TOOLS, k=random.randint(2, 4))):
                    con.execute(
                        "INSERT INTO tool_calls (activity_id, ts_created, model_id, tool_name, source, target, outcome, call_index) VALUES (?, ?, ?, ?, ?, ?, 'offered', ?)",
                        (activity_id, ts, model, name, tool_source(name), "", idx),
                    )
                    offered += 1
                for name, _, call_rate, target in TOOLS:
                    if random.random() > call_rate:
                        continue
                    con.execute(
                        "INSERT INTO tool_calls (activity_id, ts_created, model_id, tool_name, source, target, outcome, call_index) VALUES (?, ?, ?, ?, ?, ?, 'called', ?)",
                        (activity_id, ts, model, name, tool_source(name), target, random.randint(0, 3)),
                    )
                    called += 1

        print(f"seeded {len(activity_ids)} activity rows, {offered} offered + {called} called tool observations")
        print("open the Stats tab; the Tools & MCP card fills from the tool_calls table")
        return 0
    finally:
        con.close()


def tool_source(name: str) -> str:
    """Mirror toolstats.go's grouping: mcp__<server>__<tool> -> mcp:<server>,
    <prefix>__<tool> -> <prefix>, anything else -> local."""
    parts = name.split("__")
    if len(parts) >= 3 and parts[0] == "mcp":
        return "mcp:" + parts[1]
    if len(parts) == 2:
        return parts[0]
    return "local"


if __name__ == "__main__":
    sys.exit(main())
