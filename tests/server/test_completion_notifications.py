import asyncio
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests
from pydantic import ValidationError

from omnigent.server.completion_notifications import (
    CompletionAck,
    CompletionClaim,
    CompletionNotificationService,
    DeviceEnrollment,
    PushKeys,
    PushSubscription,
    send_web_push,
)


def enrollment(*, native: bool, push: bool = False) -> DeviceEnrollment:
    subscription = None
    if push:
        subscription = PushSubscription(
            endpoint="https://updates.push.services.mozilla.com/subscription",
            keys=PushKeys(p256dh="public", auth="secret"),
        )
    return DeviceEnrollment(
        mode="system",
        platform="windows" if native else "ios",
        native_capable=native,
        push=subscription,
    )


async def test_completion_emits_without_client_and_native_claim_acks(tmp_path: Path) -> None:
    events = []
    service = CompletionNotificationService(
        tmp_path / "notifications.db",
        settle_seconds=0,
        acknowledgement_seconds=0.1,
        event_sender=lambda user, event: events.append((user, event)),
    )
    service.enroll("owner", "desktop", enrollment(native=True))
    completion_id = service.record_completion("owner", "session", "response")
    await asyncio.sleep(0.05)

    assert events[0][0] == "owner"
    assert events[0][1]["type"] == "completion.notification"
    lease = service.claim(
        "owner", completion_id, CompletionClaim(device_id="desktop", client="native")
    )
    assert lease is not None
    token, remaining = lease
    assert remaining > 0
    assert (
        service.claim(
            "owner", completion_id, CompletionClaim(device_id="desktop", client="native")
        )
        is None
    )
    assert service.acknowledge(
        "owner",
        completion_id,
        CompletionAck(device_id="desktop", lease_token=token, outcome="notified"),
    )
    await service.close()


async def test_push_fallback_after_unclaimed_completion(tmp_path: Path) -> None:
    pushes = []
    service = CompletionNotificationService(
        tmp_path / "notifications.db",
        settle_seconds=0,
        acknowledgement_seconds=0,
        vapid_private_key="private",
        vapid_public_key="public",
        push_sender=lambda subscription, completion_id: pushes.append(
            (subscription, completion_id)
        ),
    )
    service.enroll("owner", "phone", enrollment(native=False, push=True))
    completion_id = service.record_completion("owner", "session", "response")
    await asyncio.gather(*service._tasks)

    assert len(pushes) == 1
    assert pushes[0][1] == completion_id


async def test_device_and_completion_are_user_bound(tmp_path: Path) -> None:
    service = CompletionNotificationService(tmp_path / "notifications.db")
    service.enroll("owner", "desktop", enrollment(native=True))
    completion_id = service.record_completion("owner", "session", "response")

    assert not service.enrolled("intruder", "desktop")
    assert (
        service.claim(
            "intruder", completion_id, CompletionClaim(device_id="desktop", client="native")
        )
        is None
    )
    await service.close()


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://fcm.googleapis.com/fcm/send/token",
        "https://updates.push.services.mozilla.com/wpush/v2/token",
        "https://web.push.apple.com/QPush/token",
    ],
)
def test_push_subscription_accepts_known_provider_endpoint(endpoint: str) -> None:
    assert PushSubscription(
        endpoint=endpoint, keys=PushKeys(p256dh="public", auth="secret")
    ).endpoint.host


@pytest.mark.parametrize(
    "endpoint",
    [
        "http://fcm.googleapis.com/fcm/send/token",
        "https://evil.googleapis.com/fcm/send/token",
        "https://foo.push.apple.com/QPush/token",
        "https://user@fcm.googleapis.com/fcm/send/token",
        "https://fcm.googleapis.com:444/fcm/send/token",
        "https://fcm.googleapis.com.evil.test/fcm/send/token",
    ],
)
def test_push_subscription_rejects_untrusted_endpoint(endpoint: str) -> None:
    with pytest.raises(ValidationError):
        PushSubscription(endpoint=endpoint, keys=PushKeys(p256dh="public", auth="secret"))


def test_push_transport_disables_redirects(monkeypatch: pytest.MonkeyPatch) -> None:
    observed = {}

    def send_request(
        _self: requests.Session, request: requests.PreparedRequest, **kwargs: object
    ) -> object:
        observed.update(url=request.url, **kwargs)
        return object()

    monkeypatch.setattr(requests.Session, "send", send_request)
    subscription = PushSubscription(
        endpoint="https://fcm.googleapis.com/fcm/send/token",
        keys=PushKeys(p256dh="public", auth="secret"),
    )

    def send(*, requests_session, subscription_info, data, **kwargs):
        assert data == '{"completion_id": "opaque"}'
        assert kwargs["ttl"] == 300
        request = requests.Request("POST", subscription_info["endpoint"]).prepare()
        requests_session.send(request, allow_redirects=True)
        return SimpleNamespace(status_code=201)

    monkeypatch.setattr(
        "omnigent.server.completion_notifications.import_module",
        lambda _name: SimpleNamespace(webpush=send),
    )
    assert send_web_push(subscription, "opaque", "private", "mailto:admin@example.com") == 201
    assert observed["allow_redirects"] is False


@pytest.mark.parametrize("status_code", [404, 410])
async def test_stale_push_response_removes_enrollment(tmp_path: Path, status_code: int) -> None:
    class Response:
        pass

    response = Response()
    response.status_code = status_code
    service = CompletionNotificationService(
        tmp_path / "notifications.db",
        settle_seconds=0,
        acknowledgement_seconds=0,
        vapid_private_key="private",
        vapid_public_key="public",
        push_sender=lambda _subscription, _completion_id: response,
    )
    service.enroll("owner", "phone", enrollment(native=False, push=True))
    service.record_completion("owner", "session", "response")
    await asyncio.gather(*service._tasks)

    assert not service.remove("owner", "phone")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-00ea363fa79485"
)
async def test_status_transition_and_api_lease_suppress_phone_fallback(
    app, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import anyio
    import httpx
    from fastapi import FastAPI

    from omnigent.server import session_live_state
    from omnigent.server.completion_notifications import account_key, bind_completion_service
    from omnigent.server.routes._sessions.helpers import _publish_status
    from omnigent.server.routes.completion_notifications import (
        create_completion_notifications_router,
    )

    store = session_live_state.conversation_store()
    assert store is not None
    conversation = store.create_conversation()
    owner = account_key(None)
    pushes = []
    published = asyncio.Queue()
    service = CompletionNotificationService(
        tmp_path / "routing.db",
        settle_seconds=0.02,
        acknowledgement_seconds=0.1,
        vapid_private_key="private",
        vapid_public_key="public",
        push_sender=lambda *args: pushes.append(args),
        event_sender=lambda key, event: published.put_nowait((key, event)),
        owner_lookup=lambda session_id: owner if session_id == conversation.id else None,
    )
    monkeypatch.setattr("omnigent.server.completion_notifications._services", {})
    bind_completion_service(store, service)
    api_app = FastAPI()
    api_app.include_router(create_completion_notifications_router(service, None), prefix="/v1")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=api_app), base_url="http://test"
    ) as client:
        api = "/v1/completion-notifications"
        assert (
            await client.put(
                f"{api}/devices/phone",
                json=enrollment(native=False, push=True).model_dump(mode="json"),
            )
        ).status_code == 204
        assert (
            await client.patch(
                f"{api}/devices/desktop",
                json=enrollment(native=True)
                .model_copy(update={"mode": "both"})
                .model_dump(mode="json"),
            )
        ).status_code == 204

        _publish_status(conversation.id, "running", response_id="response")
        _publish_status(conversation.id, "idle", response_id="response")
        with anyio.fail_after(2):
            key, event = await published.get()
        assert key == owner
        assert event["type"] == "completion.notification"
        assert event["session_id"] == conversation.id

        notice = f"{api}/completions/{event['completion_id']}"
        claim = await client.post(
            f"{notice}/claim", json={"device_id": "desktop", "client": "native"}
        )
        assert claim.status_code == 200
        ack = await client.post(
            f"{notice}/ack",
            json={
                "device_id": "desktop",
                "lease_token": claim.json()["lease_token"],
                "outcome": "silenced",
            },
        )
        assert ack.status_code == 204
        await asyncio.gather(*service._tasks)
        assert pushes == []
        assert (
            await client.post(f"{notice}/claim", json={"device_id": "phone", "client": "browser"})
        ).status_code == 409
