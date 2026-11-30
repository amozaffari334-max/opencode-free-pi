#!/usr/bin/env python3
"""Regression tests for the rc=0 masking fix.

Run with: python3 audit-evidence/test-soak-classify.py
"""
import importlib.util
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    "soak_classify", os.path.join(HERE, "soak-classify.py")
)
CLASSIFY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLASSIFY)


def assistant(stop, total_tokens=0, text=""):
    content = [{"type": "text", "text": text}] if text else []
    return {
        "type": "message",
        "message": {
            "role": "assistant",
            "stopReason": stop,
            "content": content,
            "usage": {
                "input": total_tokens,
                "output": 0,
                "cacheRead": 0,
                "cacheWrite": 0,
                "reasoning": 0,
                "totalTokens": total_tokens,
            },
        },
    }


class ClassifierTest(unittest.TestCase):
    def classify(self, messages, rc=0):
        with tempfile.NamedTemporaryFile(
            "w", suffix=".jsonl", delete=False, encoding="utf-8"
        ) as fh:
            for message in messages:
                fh.write(json.dumps(message) + "\n")
            path = fh.name
        try:
            return CLASSIFY.classify(path, rc)
        finally:
            os.unlink(path)

    def test_error_only_turn_with_rc0_is_not_success(self):
        result = self.classify([assistant("error")], rc=0)
        self.assertFalse(result["true_success"])
        self.assertEqual(result["total_tokens"], 0)
        self.assertEqual(result["assistant_error_messages"], 1)
        self.assertIn("zero tokens", result["reason"])

    def test_completed_turn_with_usage_is_success(self):
        result = self.classify(
            [assistant("toolUse", 100), assistant("stop", 250)], rc=0
        )
        self.assertTrue(result["true_success"])
        self.assertEqual(result["total_tokens"], 350)
        self.assertEqual(result["final_stop_reason"], "stop")

    def test_message_end_and_turn_end_are_counted_once(self):
        turn = assistant("stop", 250)
        turn["message"]["responseId"] = "resp-1"
        turn["message"]["timestamp"] = 123
        duplicate = json.loads(json.dumps(turn))
        duplicate["type"] = "turn_end"
        result = self.classify([turn, duplicate], rc=0)
        self.assertTrue(result["true_success"])
        self.assertEqual(result["assistant_messages"], 1)
        self.assertEqual(result["total_tokens"], 250)

    def test_nonzero_pi_exit_is_failure_even_with_usage(self):
        result = self.classify([assistant("stop", 250)], rc=1)
        self.assertFalse(result["true_success"])
        self.assertIn("pi exit 1", result["reason"])

    def test_empty_output_with_rc0_is_failure(self):
        result = self.classify([], rc=0)
        self.assertFalse(result["true_success"])
        self.assertIn("no assistant message", result["reason"])

    def test_final_error_after_a_good_turn_is_failure(self):
        result = self.classify(
            [assistant("stop", 250), assistant("error")], rc=0
        )
        self.assertFalse(result["true_success"])
        self.assertIn("final assistant message is an error", result["reason"])

    def test_zero_token_stop_is_failure(self):
        result = self.classify([assistant("stop", 0)], rc=0)
        self.assertFalse(result["true_success"])
        self.assertIn("zero tokens", result["reason"])

    def test_stop_without_usage_is_failure(self):
        result = self.classify([assistant("stop", 0, text="done")], rc=0)
        self.assertFalse(result["true_success"])
        self.assertIn("zero tokens", result["reason"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
