#!/usr/bin/env python3
"""Turn soak events into the numbers quoted in the report.

The soak itself writes one JSONL record per Pi attempt. This script adds the
task-level view (a task can take several attempts), rotation latency parsed
from the OUC supervisor log, and the gaps between completions. It never
invents a success: an event counts only if its recorded `true_success` is true
or, for old evidence without the classifier, if it has positive token usage.
"""
import argparse
import json
import re
import statistics
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

ROTATION_RE = re.compile(
    r"^(\S+) .*rotation done in ([0-9.]+)s via ([^\s(]+)"
)


def parse_ts(value):
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc
        )
    except Exception:
        return None


def is_success(event, tokens):
    recorded = event.get("true_success")
    if recorded is not None:
        return bool(recorded)
    return int(tokens or 0) > 0


def percentile(values, fraction):
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round(fraction * (len(ordered) - 1))))
    return ordered[index]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--events", required=True)
    parser.add_argument("--summary", default="",
                        help="summary.json produced by soak-summary.py")
    parser.add_argument("--supervisor", default="",
                        help="OUC supervisor.log for rotation latencies")
    parser.add_argument("--json", action="store_true",
                        help="emit one JSON object instead of a text report")
    args = parser.parse_args()

    events = []
    with open(args.events, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                events.append(json.loads(line))
            except Exception:
                continue

    tokens = [0] * len(events)
    if args.summary:
        try:
            summary = json.load(open(args.summary, encoding="utf-8"))
            if len(summary.get("per_event_tokens") or []) == len(events):
                tokens = [int(value or 0)
                          for value in summary["per_event_tokens"]]
        except Exception:
            pass

    successes = [is_success(event, tokens[index])
                 for index, event in enumerate(events)]
    task_attempts = defaultdict(list)
    for index, event in enumerate(events):
        task_attempts[(event.get("worker"), event.get("task"))].append(index)
    task_ok = {key: any(successes[index] for index in indexes)
               for key, indexes in task_attempts.items()}

    gaps = []
    for previous, current in zip(events, events[1:]):
        left = parse_ts(previous.get("ts"))
        right = parse_ts(current.get("ts"))
        if left and right:
            gaps.append((int((right - left).total_seconds()), previous.get("ts")))

    success_gaps = []
    success_times = [parse_ts(event.get("ts"))
                     for index, event in enumerate(events) if successes[index]]
    success_times = [value for value in success_times if value]
    for previous, current in zip(success_times, success_times[1:]):
        success_gaps.append((
            int((current - previous).total_seconds()),
            previous.strftime("%Y-%m-%dT%H:%M:%SZ"),
        ))

    rotations = [max(0, int(event.get("rot_after", 0))
                     - int(event.get("rot_before", 0))) for event in events]
    surviving = sum(1 for index, delta in enumerate(rotations)
                    if delta > 0 and successes[index])
    failing = sum(1 for index, delta in enumerate(rotations)
                  if delta > 0 and not successes[index])

    walls = [round(int(event.get("wall_ms") or 0) / 1000)
             for event in events]
    start_candidates = []
    for event in events:
        end = parse_ts(event.get("ts"))
        if end:
            start_candidates.append(
                end.timestamp() - int(event.get("wall_ms") or 0) / 1000
            )
    first_ts = events[0].get("ts") if events else None
    last_ts = events[-1].get("ts") if events else None
    wall_seconds = None
    if events:
        first_end = parse_ts(events[0].get("ts"))
        last_end = parse_ts(events[-1].get("ts"))
        if first_end and last_end:
            wall_seconds = int(
                (last_end - first_end).total_seconds()
                + int(events[0].get("wall_ms") or 0) / 1000
            )

    run_start = min(start_candidates) if start_candidates else None
    run_end = parse_ts(last_ts).timestamp() if last_ts else None
    rotation_latencies = []
    rotation_backends = Counter()
    rotation_lines_total = 0
    if args.supervisor:
        try:
            fh = open(args.supervisor, encoding="utf-8", errors="replace")
        except OSError:
            fh = None
        if fh:
            with fh:
                for line in fh:
                    match = ROTATION_RE.match(line.strip())
                    if not match:
                        continue
                    rotation_lines_total += 1
                    if run_start and run_end:
                        raw_stamp = match.group(1)
                        stamp = parse_ts(
                            raw_stamp if raw_stamp.endswith("Z")
                            else raw_stamp + "Z"
                        )
                        if stamp and not (run_start - 5 <= stamp.timestamp()
                                          <= run_end + 5):
                            continue
                    latency = float(match.group(2))
                    via = match.group(3).split("@")[0].lower()
                    if via.startswith("psiphon"):
                        backend = "psiphon"
                    elif via.startswith("riseup"):
                        backend = "riseup"
                    else:
                        backend = "warp"
                    rotation_latencies.append(latency)
                    rotation_backends[backend] += 1

    rc0_failures = [index for index, event in enumerate(events)
                    if event.get("rc") == 0 and not successes[index]]
    rc0_zero = [index for index in rc0_failures if int(tokens[index]) == 0]

    result = {
        "attempts": len(events),
        "true_successes": sum(successes),
        "true_failures": len(events) - sum(successes),
        "attempt_success_rate": round(sum(successes) / len(events), 4)
        if events else 0,
        "tasks_started": len(task_attempts),
        "tasks_completed": sum(1 for ok in task_ok.values() if ok),
        "tasks_failed": sum(1 for ok in task_ok.values() if not ok),
        "task_success_rate": round(
            sum(1 for ok in task_ok.values() if ok) / len(task_attempts), 4
        ) if task_attempts else 0,
        "tasks_needing_retry": sum(
            1 for indexes in task_attempts.values()
            if len(indexes) > 1 and any(successes[index] for index in indexes)
        ),
        "attempts_per_completed_task": round(
            len(events) / sum(1 for ok in task_ok.values() if ok), 2
        ) if any(task_ok.values()) else None,
        "failure_reasons": dict(Counter(
            str(event.get("failure_reason") or "unknown")
            for index, event in enumerate(events) if not successes[index]
        )),
        "final_stop_reasons": dict(Counter(
            str(event.get("final_stop_reason") or "unknown")
            for event in events
        )),
        "backends": dict(Counter(
            str(event.get("backend") or "unknown") for event in events
        )),
        "rate_limited_attempts": sum(
            1 for event in events if event.get("rate_limit")
        ),
        "timeouts": sum(1 for event in events if event.get("timeout")),
        "rc0_failures": len(rc0_failures),
        "rc0_zero_token_failures": len(rc0_zero),
        "rc0_partial_token_failures": len(rc0_failures) - len(rc0_zero),
        "events_with_tokens": sum(1 for value in tokens if value > 0),
        "total_tokens": sum(tokens),
        "tokens_per_success": round(sum(tokens) / sum(successes))
        if sum(successes) else None,
        # A global rotation counter must be read as max-min. Summing each
        # attempt's delta double-counts a rotation that two workers both saw.
        "rotations": (
            max(int(event.get("rot_after", 0)) for event in events)
            - min(int(event.get("rot_before", 0)) for event in events)
        ) if events else 0,
        "rotation_deltas_seen_by_attempts": sum(rotations),
        "requests_surviving_rotation": surviving,
        "requests_failing_during_rotation": failing,
        "rotation_log_lines_total": rotation_lines_total,
        "rotation_latency_seconds": {
            "count": len(rotation_latencies),
            "median": round(statistics.median(rotation_latencies), 2)
            if rotation_latencies else None,
            "p95": round(percentile(rotation_latencies, 0.95), 2)
            if rotation_latencies else None,
            "min": round(min(rotation_latencies), 2)
            if rotation_latencies else None,
            "max": round(max(rotation_latencies), 2)
            if rotation_latencies else None,
            "by_backend": dict(rotation_backends),
        },
        "attempt_wall_seconds": {
            "median": round(statistics.median(walls), 1) if walls else None,
            "p95": round(percentile(walls, 0.95), 1) if walls else None,
            "max": max(walls) if walls else None,
        },
        "largest_completion_gaps_seconds": sorted(gaps, reverse=True)[:5],
        "largest_success_gaps_seconds": sorted(success_gaps, reverse=True)[:5],
        "first_ts": first_ts,
        "last_ts": last_ts,
        "wall_seconds": wall_seconds,
        "estimated_start_epoch": run_start,
    }

    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0

    print(f"attempts: {result['attempts']}")
    print(f"true successes: {result['true_successes']} "
          f"({result['attempt_success_rate'] * 100:.1f}%)")
    print(f"true failures: {result['true_failures']}")
    print(f"tasks: {result['tasks_completed']}/{result['tasks_started']} "
          f"completed, {result['tasks_needing_retry']} needed a retry, "
          f"{result['attempts_per_completed_task']} attempts/task")
    print(f"backends: {result['backends']}")
    print(f"rotations: {result['rotations']}, "
          f"survived {result['requests_surviving_rotation']}, "
          f"failed during rotation {result['requests_failing_during_rotation']}")
    latency = result["rotation_latency_seconds"]
    print(f"rotation latency: median {latency['median']}s, "
          f"p95 {latency['p95']}s, n={latency['count']}, "
          f"by backend {latency['by_backend']}")
    print(f"rate-limited attempts: {result['rate_limited_attempts']}, "
          f"timeouts: {result['timeouts']}")
    print(f"rc=0 failures: {result['rc0_failures']} "
          f"({result['rc0_zero_token_failures']} zero-token, "
          f"{result['rc0_partial_token_failures']} partial)")
    print(f"total tokens: {result['total_tokens']}, "
          f"per success: {result['tokens_per_success']}")
    print(f"largest gaps: {result['largest_completion_gaps_seconds']}")
    print(f"largest success gaps: {result['largest_success_gaps_seconds']}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"analyze-soak: {exc}", file=sys.stderr)
        sys.exit(2)
