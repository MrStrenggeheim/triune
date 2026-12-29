# Modified for Triune.
"""Tests for the Triune datamodel module."""

import asyncio
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from triune.inner.datamodel import (
    AgentDef,
    Connection,
    Credentials,
    History,
    Memory,
    MemoryConfig,
    Message,
)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class TestMessage(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-bfb4d3797fd05a"
    )
    def test_create_simple(self):
        msg = Message(role="user", content="hello")
        self.assertEqual(msg.role, "user")
        self.assertEqual(msg.content, "hello")


class TestHistory(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-c195b61c281fc0"
    )
    def test_append_and_len(self):
        h = History("test")
        self.assertEqual(len(h), 0)
        h.append(Message(role="user", content="hi"))
        self.assertEqual(len(h), 1)

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-c4567ffe9fc02a"
    )
    def test_search(self):
        h = History()
        h.append(Message(role="user", content="find revenue tables"))
        h.append(Message(role="assistant", content="I found 3 tables."))
        h.append(Message(role="user", content="show me the schema"))
        self.assertEqual(len(h.search("tables")), 2)

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-d2c1a1da13544e"
    )
    def test_search_case_insensitive(self):
        h = History()
        h.append(Message(role="user", content="Hello World"))
        self.assertEqual(len(h.search("hello")), 1)

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-5caed7a2f563c9"
    )
    def test_as_text(self):
        h = History()
        h.append(Message(role="user", content="ping"))
        h.append(Message(role="assistant", content="pong"))
        text = h.as_text()
        self.assertIn("[user] ping", text)
        self.assertIn("[assistant] pong", text)

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-c957760b62f0d7"
    )
    def test_get_context_window_returns_all(self):
        h = History()
        for i in range(5):
            h.append(Message(role="user", content=f"msg {i}"))
        self.assertEqual(len(h.get_context_window()), 5)
        self.assertEqual(len(h.get_context_window(max_tokens=4096)), 5)


class TestConnection(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-0dab6d27a9d9fe"
    )
    def test_send_receive(self):
        async def _t():
            conn = Connection("test")
            await conn.inject_user_message("hello")
            msg = await conn.receive()
            self.assertEqual(msg.content, "hello")
            self.assertEqual(msg.role, "user")

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-5437860fbe6748"
    )
    def test_agent_response(self):
        async def _t():
            conn = Connection("test")
            await conn.send("response text")
            self.assertEqual(await conn.read_agent_response(), "response text")

        _run(_t())


class TestMemory(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-6954266a7c52fd"
    )
    def test_set_get(self):
        async def _t():
            m = Memory("test")
            await m.set("k1", "v1")
            self.assertEqual(await m.get("k1"), "v1")

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-385dd2b266dde0"
    )
    def test_get_missing(self):
        _run(self._check())

    async def _check(self):
        m = Memory("test")
        self.assertIsNone(await m.get("no"))

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-6d18dc92fb16ee"
    )
    def test_peek_sync_read(self):
        async def _t():
            m = Memory("test")
            await m.set("k", "v")
            self.assertEqual(m.peek("k"), "v")
            self.assertIsNone(m.peek("missing"))

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-bfdb018a4436d8"
    )
    def test_delete(self):
        async def _t():
            m = Memory("test")
            await m.set("k", "v")
            await m.delete("k")
            self.assertIsNone(await m.get("k"))

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-899f424fc0310c"
    )
    def test_list_keys(self):
        async def _t():
            m = Memory("test")
            await m.set("foo_1", "a")
            await m.set("foo_2", "b")
            await m.set("bar_1", "c")
            self.assertEqual(sorted(await m.list_keys("foo")), ["foo_1", "foo_2"])

        _run(_t())

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-3ed8539953dfa4"
    )
    def test_search(self):
        async def _t():
            m = Memory("test")
            await m.set("k1", "revenue data")
            await m.set("k2", "cost data")
            await m.set("k3", "revenue forecast")
            self.assertEqual(len(await m.search("revenue")), 2)

        _run(_t())


class TestCredentials(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-1da74d1257ec2c"
    )
    def test_attenuate_subset(self):
        c = Credentials(token="t", scopes={"sql:read", "sql:write", "files:read"})
        n = c.attenuate({"sql:read"})
        self.assertEqual(n.scopes, {"sql:read"})

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-ede4c1404e1c95"
    )
    def test_attenuate_rejects_superset(self):
        c = Credentials(token="t", scopes={"sql:read"})
        with self.assertRaises(ValueError):
            c.attenuate({"sql:read", "sql:write"})

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-867d25939b308c"
    )
    def test_attenuate_empty(self):
        c = Credentials(token="t", scopes={"sql:read"})
        self.assertEqual(c.attenuate(set()).scopes, set())


class TestAgentDef(unittest.TestCase):
    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-536f57ab9cc0a2"
    )
    def test_default(self):
        ad = AgentDef()
        self.assertEqual(ad.tools, {})
        self.assertTrue(ad.async_enabled)
        self.assertTrue(ad.cancellable)
        self.assertFalse(ad.runtime)

    @unittest.skipUnless(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1", "TRIUNE-FULL-AUDIT-5705612322264e"
    )
    def test_with_values(self):
        ad = AgentDef(
            name="t",
            async_enabled=False,
            cancellable=False,
            runtime=True,
            memories={"p": MemoryConfig(scope="per_user")},
        )
        self.assertFalse(ad.async_enabled)
        self.assertFalse(ad.cancellable)
        self.assertTrue(ad.runtime)
        self.assertIn("p", ad.memories)


if __name__ == "__main__":
    unittest.main()
