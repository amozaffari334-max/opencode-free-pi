#!/usr/bin/env python3
"""Classify one `pi -p --mode json` attempt as a real success or a failure.

Pi 1.7.0 exits 0 after an error-only turn: the JSONL stream contains an
assistant message with `stopReason: "error"`, no content, and zero usage, and
the process still returns 0. A harness that trusts the exit code records those
as successes. This classifier is the authority for the soak: a real success
needs a final assistant `stopReason: "stop"` *and* positive token usage.

Exit status is 0 only for a real success, 1 for every failure, and 2 for a
classifier/input error. The JSON on stdout is deliberately small so the shell
harness can record it verbatim.
"""
import argparse
import json
import sys

STOP_SUCCESS = "stop"


def classify(path: str, pi_rc: int) -> dict:
    assistant_messages = 0
    assistant_with_usage = 0
    error_messages = 0
    total_tokens = 0
    stop_reasons = {}
    last_stop = ""
    error_text = ""
    seen = set()

    try:
        fh = open(path, encoding="utf-8", errors="replace")
    except OSError as exc:
        return {
            "true_success": False,
            "reason": f"output unreadable: {exc}",
            "pi_rc": pi_rc,
            "assistant_messages": 0,
            "assistant_with_usage": 0,
            "assistant_error_messages": 0,
            "total_tokens": 0,
            "stop_reasons": {},
            "final_stop_reason": "",
        }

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
            usage = message.get("usage")
            message_total = int(usage.get("totalTokens") or 0) if isinstance(usage, dict) else 0
            # Pi's JSONL stream repeats the same assistant turn in message_end
            # and turn_end. Count each turn once; otherwise tokens and error
            # counts are doubled.
            key = (
                message.get("responseId") or "",
                message.get("timestamp") or "",
                str(message.get("stopReason") or ""),
                message_total,
                len(message.get("content") or []),
            )
            if key in seen:
                continue
            seen.add(key)
            assistant_messages += 1
            total_tokens += message_total
            if message_total > 0:
                assistant_with_usage += 1
            stop = str(message.get("stopReason") or "")
            last_stop = stop
            if stop:
                stop_reasons[stop] = stop_reasons.get(stop, 0) + 1
            if stop == "error":
                error_messages += 1
                if not error_text:
                    content = message.get("content")
                    if isinstance(content, list):
                        for part in content:
                            if isinstance(part, dict) and part.get("type") == "text":
                                error_text = str(part.get("text") or "")[:300]
                                break
                    elif content:
                        error_text = str(content)[:300]

    true_success = (
        pi_rc == 0
        and assistant_messages > 0
        and total_tokens > 0
        and last_stop == STOP_SUCCESS
    )
    if pi_rc != 0:
        reason = f"pi exit {pi_rc}"
    elif assistant_messages == 0:
        reason = "no assistant message"
    elif total_tokens <= 0:
        reason = "zero tokens (error-only turn)"
    elif last_stop == "error":
        reason = "final assistant message is an error"
    elif last_stop != STOP_SUCCESS:
        reason = f"final assistant stopReason={last_stop or 'missing'}"
    else:
        reason = "ok"

    return {
        "true_success": true_success,
        "reason": reason,
        "pi_rc": pi_rc,
        "assistant_messages": assistant_messages,
        "assistant_with_usage": assistant_with_usage,
        "assistant_error_messages": error_messages,
        "total_tokens": total_tokens,
        "stop_reasons": stop_reasons,
        "final_stop_reason": last_stop,
        "error_text": error_text,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True,
                        help="Pi --mode json stdout JSONL file")
    parser.add_argument("--rc", type=int, required=True, help="Pi exit code")
    args = parser.parse_args()

    result = classify(args.output, args.rc)
    print(json.dumps(result, separators=(",", ":"), sort_keys=True))
    return 0 if result["true_success"] else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # classifier failure must never look like success
        print(json.dumps({"true_success": False,
                          "reason": f"classifier error: {exc}"}))
        sys.exit(2)
