#!/usr/bin/env python3
"""Append one soak attempt record as JSONL."""
import argparse
import json
import time

parser = argparse.ArgumentParser()
parser.add_argument("--events", required=True)
parser.add_argument("--worker", type=int, required=True)
parser.add_argument("--task", type=int, required=True)
parser.add_argument("--attempt", type=int, required=True)
parser.add_argument("--rc", type=int, required=True,
                    help="raw Pi exit code; not proof of success")
parser.add_argument("--classification", default="",
                    help="JSON from soak-classify.py")
parser.add_argument("--wall-ms", type=int, required=True)
parser.add_argument("--rot-before", type=int, default=0)
parser.add_argument("--rot-after", type=int, default=0)
parser.add_argument("--egress", default="")
parser.add_argument("--backend", default="")
parser.add_argument("--rate-limit", type=int, default=0)
parser.add_argument("--timeout", type=int, default=0)
parser.add_argument("--usage", default="{}")
parser.add_argument("--model", default="")
args = parser.parse_args()

try:
    usage = json.loads(args.usage)
except Exception:
    usage = {}
try:
    classification = json.loads(args.classification) if args.classification else {}
except Exception:
    classification = {}

record = {
    "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "worker": args.worker,
    "task": args.task,
    "attempt": args.attempt,
    "model": args.model,
    "rc": args.rc,
    "pi_rc": int(classification.get("pi_rc", args.rc)),
    "true_success": classification.get("true_success"),
    "failure_reason": classification.get("reason", ""),
    "stop_reasons": classification.get("stop_reasons", {}),
    "assistant_error_messages": classification.get("assistant_error_messages"),
    "final_stop_reason": classification.get("final_stop_reason", ""),
    "wall_ms": args.wall_ms,
    "rot_before": args.rot_before,
    "rot_after": args.rot_after,
    "egress": args.egress,
    "backend": args.backend,
    "rate_limit": bool(args.rate_limit),
    "timeout": bool(args.timeout),
    "usage": usage,
}
with open(args.events, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(record, separators=(",", ":")) + "\n")
