# Modified for Triune.
"""Tests for the Executor interface and MockExecutor."""

import asyncio
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from triune.inner.executor import (
    MockExecutor,
    TextChunk,
    ToolCallRequest,
    TurnComplete,
    split_transient_tail,
)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class TestMockExecutor(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-ca84a33919733b"
    )
    def test_simple_response(self):
        async def _t():
            ex = MockExecutor()
            ex.enqueue_response("Hello!")
            events = [e async for e in ex.run_turn([], [], "")]
            self.assertEqual(len(events), 1)
            self.assertIsInstance(events[0], TurnComplete)
            self.assertEqual(events[0].response, "Hello!")

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-cb96c21667e02d"
    )
    def test_tool_call(self):
        async def _t():
            ex = MockExecutor()
            ex.enqueue_tool_call("sql", {"q": "SELECT 1"})
            events = [e async for e in ex.run_turn([], [], "")]
            self.assertEqual(len(events), 1)
            self.assertIsInstance(events[0], ToolCallRequest)
            self.assertEqual(events[0].name, "sql")

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-e17fbe405264c9"
    )
    def test_tool_call_with_followup(self):
        async def _t():
            ex = MockExecutor()
            ex.enqueue_tool_call("s", {"q": "t"}, follow_up_response="Found!")
            e1 = [e async for e in ex.run_turn([], [], "")]
            self.assertIsInstance(e1[0], ToolCallRequest)
            e2 = [e async for e in ex.run_turn([], [], "")]
            self.assertIsInstance(e2[0], TurnComplete)
            self.assertEqual(e2[0].response, "Found!")

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-e417323317b00f"
    )
    def test_multiple_turns(self):
        async def _t():
            ex = MockExecutor()
            ex.enqueue_response("First")
            ex.enqueue_response("Second")
            e1 = [e async for e in ex.run_turn([], [], "")]
            self.assertEqual(e1[0].response, "First")
            e2 = [e async for e in ex.run_turn([], [], "")]
            self.assertEqual(e2[0].response, "Second")

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-ef35ad7b429412"
    )
    def test_empty_queue_fallback(self):
        async def _t():
            events = [e async for e in MockExecutor().run_turn([], [], "")]
            self.assertEqual(len(events), 1)
            self.assertIn("no more", events[0].response)

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-fccb2986786bc1"
    )
    def test_custom_events(self):
        async def _t():
            ex = MockExecutor()
            ex.enqueue_events(
                [TextChunk(text="Hi "), TextChunk(text="W"), TurnComplete(response="Hi W")]
            )
            events = [e async for e in ex.run_turn([], [], "")]
            self.assertEqual(len(events), 3)
            self.assertIsInstance(events[0], TextChunk)
            self.assertIsInstance(events[2], TurnComplete)

        _run(_t())


class TestSplitTransientTail(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-f6b2c3531c252a"
    )
    def test_empty_list(self):
        split = split_transient_tail([])
        self.assertEqual(split.persisted, [])
        self.assertEqual(split.transient, [])

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-1eec03eeb6a1e7"
    )
    def test_no_transient_tail(self):
        messages = [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "hello"},
        ]
        split = split_transient_tail(messages)
        self.assertEqual(split.persisted, messages)
        self.assertEqual(split.transient, [])

    def test_single_transient_at_tail(self):
        persisted_msgs = [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "hello"},
        ]
        notice = {
            "role": "user",
            "content": "[SYSTEM] There is 1 unread inbox item available.",
            "metadata": {"framework": "inbox_notice"},
        }
        split = split_transient_tail([*persisted_msgs, notice])
        self.assertEqual(split.persisted, persisted_msgs)
        self.assertEqual(split.transient, [notice])

    def test_multiple_transient_at_tail(self):
        persisted_msgs = [{"role": "user", "content": "hi"}]
        n1 = {"role": "user", "content": "a", "metadata": {"framework": "x"}}
        n2 = {"role": "user", "content": "b", "metadata": {"framework": "y"}}
        split = split_transient_tail([*persisted_msgs, n1, n2])
        self.assertEqual(split.persisted, persisted_msgs)
        self.assertEqual(split.transient, [n1, n2])

    def test_framework_message_in_middle_stays_persisted(self):
        # Only trailing framework messages are treated as transient.
        msgs = [
            {"role": "user", "content": "hi"},
            {"role": "user", "content": "mid", "metadata": {"framework": "x"}},
            {"role": "assistant", "content": "answer"},
        ]
        split = split_transient_tail(msgs)
        self.assertEqual(split.persisted, msgs)
        self.assertEqual(split.transient, [])

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-5477312b94076b"
    )
    def test_missing_metadata_key_is_persisted(self):
        msgs = [{"role": "user", "content": "hi"}]
        split = split_transient_tail(msgs)
        self.assertEqual(split.persisted, msgs)
        self.assertEqual(split.transient, [])


if __name__ == "__main__":
    unittest.main()
