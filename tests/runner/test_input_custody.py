"""Who holds a sent message, and whether it can still reach its agent.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import pytest

from omnigent.runner.input_custody import InputCustody

S = "session"


@pytest.fixture
def processes() -> dict[str, object]:
    return {S: "agent 1"}


@pytest.fixture
def custody(processes: dict[str, object]) -> InputCustody:
    return InputCustody(processes.get)


def test_only_messages_nobody_can_read_any_more_are_unreachable(custody, processes):
    for held in ("here", "handed over"):
        assert custody.receive(S, held)
    custody.hand_over(S, "handed over")
    asked = ["here", "handed over", "never came"]
    assert custody.unreachable(S, asked) == ["never came"]
    processes[S] = "agent 2"
    assert custody.unreachable(S, asked) == ["handed over", "never came"]
    del processes[S]
    assert custody.unreachable(S, asked) == ["handed over", "never came"]


def test_message_reported_unread_is_never_accepted_afterwards(custody):
    assert custody.refuse(S, ["late"]) == ["late"]
    # Its request was still on the way when the server asked.
    assert not custody.receive(S, "late")
    assert custody.receive(S, "other")
    custody.forget_session(S)
    assert custody.receive(S, "late")


def test_waiting_messages_follow_their_process_into_another_session(custody, processes):
    for message in ("moves", "stays"):
        custody.receive(S, message)
    custody.hand_over(S, "moves")
    processes["next"] = processes.pop(S)
    assert custody.follow_process(S, "next") == ["moves"]
    assert custody.unreachable("next", ["moves", "stays"]) == ["stays"]
    assert custody.unreachable(S, ["moves", "stays"]) == ["moves"]


def test_history_names_each_message_once_a_model_has_it(custody):
    custody.receive(S, "first")
    assert not custody.never_arrived(S, "first")
    assert custody.never_arrived(S, "unknown")
    custody.add_to_history(S, ["first", None])
    assert not custody.was_read(S, "first")
    assert custody.read_history(S) == ["first"]
    assert custody.was_read(S, "first")
    # A reloaded history shows an old message again, which is no news.
    custody.add_to_history(S, ["first", "second"])
    assert custody.read_history(S) == ["second"]
    assert custody.read_history(S) == []


def test_dropped_message_can_be_sent_again(custody):
    custody.receive(S, "refused")
    custody.drop(S, ["refused", None])
    assert custody.never_arrived(S, "refused")
    assert custody.receive(S, "refused")
