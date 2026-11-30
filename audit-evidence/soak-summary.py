#!/usr/bin/env python3
"""Summarize soak-events.jsonl, including token usage from Pi session files.

Pi's `--mode json` stdout sometimes omits usage, but every `pi -p` invocation
writes a session JSONL under ~/.pi/agent/sessions/--<cwd>--/ with per-message
usage. We match each attempt to the session file created at its start time and
sum assistant-message usage, which is the most complete token record.
"""
import json
import os
import re
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone

SESSION_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_"
)


def parse_iso(value):
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(
        tzinfo=timezone.utc
    )


def parse_session_time(name):
    match = SESSION_RE.match(name)
    if not match:
        return None
    year, month, day, hour, minute, second, millis = (int(part) for part in match.groups())
    return datetime(
        year, month, day, hour, minute, second, millis * 1000, tzinfo=timezone.utc
    )


def encode_cwd(path):
    return "--" + path.strip("/").replace("/", "-") + "--"


def session_usage(path):
    usage = {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0,
        "reasoning": 0,
        "totalTokens": 0,
        "assistantMessages": 0,
        "assistantErrors": 0,
        "assistantWithUsage": 0,
    }
    try:
        fh = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return usage
    with fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                data = json.loads(line)
            except Exception:
                continue
            message = data.get("message") if isinstance(data, dict) else None
            if not isinstance(message, dict) or message.get("role") != "assistant":
                continue
            message_usage = message.get("usage")
            if not isinstance(message_usage, dict):
                continue
            usage["assistantMessages"] += 1
            message_total = int(message_usage.get("totalTokens") or 0)
            if message_total > 0:
                usage["assistantWithUsage"] += 1
            if message.get("stopReason") == "error":
                usage["assistantErrors"] += 1
            for key in ("input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"):
                usage[key] += int(message_usage.get(key) or 0)
    return usage


def list_sessions(root, worker):
    directory = os.path.join(
        os.path.expanduser("~"),
        ".pi",
        "agent",
        "sessions",
        encode_cwd(os.path.join(root, "work%s" % worker)),
    )
    sessions = []
    try:
        names = os.listdir(directory)
    except OSError:
        return sessions
    for name in names:
        if not name.endswith(".jsonl"):
            continue
        started = parse_session_time(name)
        if started is None:
            continue
        sessions.append((started, os.path.join(directory, name)))
    sessions.sort()
    return sessions


def main():
    events_path = sys.argv[1]
    root = os.path.dirname(os.path.abspath(events_path))
    events = []
    with open(events_path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                events.append(json.loads(line))
            except Exception:
                continue

    sessions = {}
    for worker in sorted({str(event.get("worker")) for event in events}):
        sessions[worker] = list_sessions(root, worker)
    claimed = set()

    per_event = []
    for index, event in enumerate(events):
        worker = str(event.get("worker"))
        try:
            ended = parse_iso(event.get("ts"))
        except Exception:
            ended = None
        start = None
        if ended is not None:
            start = ended - timedelta(milliseconds=int(event.get("wall_ms") or 0))
        match = None
        if start is not None:
            best_delta = None
            for started, path in sessions.get(worker, []):
                if path in claimed:
                    continue
                delta = abs((started - start).total_seconds())
                if delta <= 30 and (best_delta is None or delta < best_delta):
                    best_delta = delta
                    match = (started, path)
        if match is None and event.get("usage"):
            usage = {
                "input": int(event["usage"].get("input") or 0),
                "output": int(event["usage"].get("output") or 0),
                "cacheRead": int(event["usage"].get("cacheRead") or 0),
                "cacheWrite": int(event["usage"].get("cacheWrite") or 0),
                "reasoning": int(event["usage"].get("reasoning") or 0),
                "totalTokens": int(event["usage"].get("totalTokens") or 0),
                "assistantMessages": 1 if int(event["usage"].get("totalTokens") or 0) else 0,
                "source": "stdout",
            }
        elif match is not None:
            claimed.add(match[1])
            usage = session_usage(match[1])
            usage["source"] = "session"
            usage["session"] = os.path.basename(match[1])
        else:
            usage = {"source": "missing", "totalTokens": 0}
        per_event.append(usage)

    def sum_field(key):
        return sum(int(usage.get(key) or 0) for usage in per_event)

    def true_success(index, event):
        recorded = event.get("true_success")
        if recorded is not None:
            return bool(recorded)
        # Old evidence predates the classifier: positive usage is the best
        # available proof that a turn really completed.
        return int(per_event[index].get("totalTokens") or 0) > 0

    successes = sum(1 for i, e in enumerate(events) if true_success(i, e))
    pi_exit_zero = sum(1 for e in events if e.get("rc") == 0)
    summary = {
        "attempts": len(events),
        "successes": successes,
        "failures": len(events) - successes,
        "pi_exit_zero": pi_exit_zero,
        "pi_nonzero": sum(1 for e in events if e.get("rc") != 0),
        # rc=0 is not proof of success. Keep the historical zero-token
        # counter, but also report every rc=0 failure: a partial turn can
        # spend tokens and still end with a final assistant error.
        "masked_rc0_zero_token": sum(
            1 for i, e in enumerate(events)
            if e.get("rc") == 0
            and not true_success(i, e)
            and int(per_event[i].get("totalTokens") or 0) == 0
        ),
        "rc0_masked_failures": sum(
            1 for i, e in enumerate(events)
            if e.get("rc") == 0 and not true_success(i, e)
        ),
        "rate_limit_attempts": sum(1 for e in events if e.get("rate_limit")),
        "timeouts": sum(1 for e in events if e.get("timeout")),
        "input_tokens": sum_field("input"),
        "output_tokens": sum_field("output"),
        "reasoning_tokens": sum_field("reasoning"),
        "cache_read_tokens": sum_field("cacheRead"),
        "cache_write_tokens": sum_field("cacheWrite"),
        "total_tokens": sum_field("totalTokens"),
        "assistant_messages": sum_field("assistantMessages"),
        "assistant_error_messages": sum_field("assistantErrors"),
        "events_with_assistant_errors": sum(
            1 for usage in per_event if int(usage.get("assistantErrors") or 0) > 0
        ),
        "events_with_tokens": sum(
            1 for usage in per_event if int(usage.get("totalTokens") or 0) > 0
        ),
        "zero_token_events": sum(
            1 for usage in per_event if int(usage.get("totalTokens") or 0) == 0
        ),
        "events_with_session_tokens": sum(
            1 for usage in per_event if usage.get("source") == "session"
        ),
        "events_with_stdout_tokens": sum(
            1 for usage in per_event if usage.get("source") == "stdout"
        ),
        "events_without_tokens": sum(
            1 for usage in per_event if usage.get("source") == "missing"
        ),
        "rotations": 0,
        "requests_surviving_rotation": 0,
        "requests_failing_during_rotation": 0,
        "first_rate_limit_index": None,
        "tokens_before_first_rate_limit": 0,
        "requests_before_first_rate_limit": 0,
    }

    if events:
        summary["rotations"] = max(e.get("rot_after", 0) for e in events) - min(
            e.get("rot_before", 0) for e in events
        )
        for index, event in enumerate(events):
            delta = max(0, int(event.get("rot_after", 0)) - int(event.get("rot_before", 0)))
            if delta > 0:
                if true_success(index, event):
                    summary["requests_surviving_rotation"] += 1
                else:
                    summary["requests_failing_during_rotation"] += 1
            if event.get("rate_limit") and summary["first_rate_limit_index"] is None:
                summary["first_rate_limit_index"] = index
                summary["tokens_before_first_rate_limit"] = sum(
                    int(usage.get("totalTokens") or 0) for usage in per_event[:index]
                )
                summary["requests_before_first_rate_limit"] = index
        summary["first_rate_limit_ts"] = next(
            (e.get("ts") for e in events if e.get("rate_limit")), None
        )
        summary["first_ts"] = events[0].get("ts")
        summary["last_ts"] = events[-1].get("ts")
        summary["first_rate_limit_ts"] = summary.get("first_rate_limit_ts")

    summary["true_successes"] = successes
    summary["true_failures"] = len(events) - successes
    summary["success_rate"] = (
        round(summary["true_successes"] / summary["attempts"], 4)
        if summary["attempts"]
        else 0
    )
    summary["tokens_per_success"] = (
        round(summary["total_tokens"] / summary["true_successes"])
        if summary["true_successes"]
        else 0
    )
    summary["by_worker"] = dict(Counter(str(e.get("worker")) for e in events))
    summary["by_model"] = dict(Counter(str(e.get("model")) for e in events))
    summary["by_backend"] = dict(Counter(
        str(e.get("backend") or "unknown") for e in events
    ))
    summary["failure_reasons"] = dict(Counter(
        str(e.get("failure_reason") or "unknown")
        for i, e in enumerate(events) if not true_success(i, e)
    ))
    summary["final_stop_reasons"] = dict(Counter(
        str(e.get("final_stop_reason") or "unknown") for e in events
    ))
    summary["per_event_tokens"] = [
        int(usage.get("totalTokens") or 0) for usage in per_event
    ]
    summary["per_event_source"] = [usage.get("source") for usage in per_event]
    summary["per_event"] = [
        {
            "ts": event.get("ts"),
            "worker": event.get("worker"),
            "task": event.get("task"),
            "attempt": event.get("attempt"),
            "rc": event.get("rc"),
            "pi_rc": event.get("pi_rc"),
            "true_success": true_success(index, event),
            "failure_reason": event.get("failure_reason", ""),
            "final_stop_reason": event.get("final_stop_reason", ""),
            "wall_ms": event.get("wall_ms"),
            "rate_limit": event.get("rate_limit"),
            "rot_before": event.get("rot_before"),
            "rot_after": event.get("rot_after"),
            "egress": event.get("egress"),
            "backend": event.get("backend", ""),
            "tokens": int(usage.get("totalTokens") or 0),
            "input": int(usage.get("input") or 0),
            "output": int(usage.get("output") or 0),
            "cache_read": int(usage.get("cacheRead") or 0),
            "assistant_errors": int(usage.get("assistantErrors") or 0),
            "token_source": usage.get("source"),
        }
        for index, (event, usage) in enumerate(zip(events, per_event))
    ]

    print(json.dumps(summary, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
