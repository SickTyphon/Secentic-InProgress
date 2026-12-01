"""M5 enforcing proxy: POST /gateway/execute decides, then calls the tool itself, signed with the
gateway's key. A tool that verifies that signature (examples/demo_tool.py) cannot be reached any
other way."""
import base64
import time
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi.testclient import TestClient

from app import forwarding
from examples.demo_tool import create_app
from secentic_sdk import ActionNotAllowed, GatewayVerifier, InvalidGatewayCall, ToolCallFailed, sign_request

GATEWAY_KEY = base64.b64encode(bytes(range(32))).decode()
ENDPOINT = "http://demo-crm.example/call"
REAL_TOOL_CLIENT = forwarding.tool_client  # before any test replaces it


def in_days(days: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).replace(microsecond=0).isoformat()


@pytest.fixture
def gateway_public_key(monkeypatch):
    monkeypatch.setenv("SECENTIC_GATEWAY_KEY", GATEWAY_KEY)
    return forwarding.gateway_signer().public_key


@pytest.fixture
def tool(monkeypatch, gateway_public_key):
    """The demo tool, reachable by the gateway at ENDPOINT, trusting the gateway's key."""
    app = create_app(gateway_public_key)
    monkeypatch.setattr(forwarding, "tool_client", lambda: TestClient(app, base_url="http://demo-crm.example"))
    return app


@pytest.fixture
def setup(client, admin, make_agent, trust, tool):
    """An agent that may read and update CRM accounts through the trusted demo-crm tool."""
    sdk, agent = make_agent(name="sales-bot", environment="prod")
    client.post("/tools", headers=admin, json={
        "name": "demo-crm", "kind": "tool", "provider": "internal", "endpoint": ENDPOINT, "version": "1.0",
        "capabilities": ["read", "crm:update"], "resources": ["crm:*"]}).raise_for_status()
    trust("demo-crm")
    client.put(f"/agents/{agent['id']}/tools/demo-crm", headers=admin).raise_for_status()
    client.post(f"/agents/{agent['id']}/delegations", headers=admin, json={
        "delegator": "ali", "task": "Keep account records current", "actions": ["read", "crm:update"],
        "resources": ["crm:accounts/*"], "expires_at": in_days(7)}).raise_for_status()
    return sdk, agent


def test_allowed_call_is_carried_out_by_the_gateway_and_logged(client, admin, setup, tool):
    sdk, agent = setup
    result = sdk.execute("demo-crm", "crm:update", "crm:accounts/1", {"tier": "platinum"}, task="Upgrade Acme")
    assert result == {"resource": "crm:accounts/1", "record": {"name": "Acme Traders", "owner": "ali", "tier": "platinum"},
                      "updated_for": "sales-bot"}
    [call] = tool.state.calls
    assert call["agent_id"] == agent["id"] and call["action"] == "crm:update" and call["task"] == "Upgrade Acme"

    [logged] = client.get("/gateway/decisions", params={"agent_id": agent["id"]}, headers=admin).json()
    assert logged["id"] == call["decision_id"]
    assert (logged["decision"], logged["mode"], logged["tool_status"]) == ("allow", "execute", 200)


def test_a_tool_error_is_not_mistaken_for_success(setup, tool):
    # The SDK raises when the tool refuses or fails, so an agent never acts on an error as a result.
    sdk, _ = setup
    with pytest.raises(ToolCallFailed) as failed:
        sdk.execute("demo-crm", "read", "crm:accounts/404")  # allowed, but the tool has no such record
    assert failed.value.status == 404 and failed.value.decision["tool_status"] == 404


def test_denied_call_never_reaches_the_tool(client, admin, setup, tool):
    sdk, agent = setup
    with pytest.raises(ActionNotAllowed) as refused:
        sdk.execute("demo-crm", "read", "crm:invoices/7")  # not delegated
    assert refused.value.decision["decision"] == "deny" and refused.value.decision["tool_status"] is None
    assert tool.state.calls == []
    [logged] = client.get("/gateway/decisions", params={"agent_id": agent["id"]}, headers=admin).json()
    assert (logged["decision"], logged["mode"], logged["tool_status"]) == ("deny", "execute", None)


def test_require_approval_never_reaches_the_tool(client, admin, setup, tool):
    sdk, _ = setup
    client.put("/policy", headers=admin, json={"comment": "updates need a person", "rules": [
        {"id": "updates", "description": "Updates need approval", "effect": "require_approval",
         "when": {"actions": ["crm:update"]}}]}).raise_for_status()
    with pytest.raises(ActionNotAllowed):
        sdk.execute("demo-crm", "crm:update", "crm:accounts/1", {"tier": "bronze"})
    assert tool.state.calls == []


def test_agent_calling_the_tool_directly_is_refused(setup, tool):
    # The whole point of the proxy: skipping the gateway gets the agent nothing.
    direct = TestClient(tool)
    body = {"version": "SECENTIC-GATEWAY-V1", "tool": "demo-crm", "action": "read", "resource": "crm:accounts/vip-1"}
    response = direct.post("/call", json=body)
    assert response.status_code == 401 and "no gateway signature" in response.json()["detail"]
    assert tool.state.calls == []


def test_call_signed_by_another_key_is_refused(gateway_public_key):
    verifier = GatewayVerifier(gateway_public_key, tool="demo-crm")
    impostor = forwarding._signer(base64.b64encode(b"\x07" * 32).decode())
    body, headers = forwarding.signed_call(impostor, {"decision_id": "d1", "tool": "demo-crm"})
    with pytest.raises(InvalidGatewayCall, match="other than the gateway's"):
        verifier.verify(headers, body)
    headers[forwarding.GATEWAY_HEADER_KEY_ID] = verifier.key_id  # claiming the gateway's key ID does not help
    with pytest.raises(InvalidGatewayCall, match="Invalid gateway signature"):
        verifier.verify(headers, body)


def test_forwarded_call_cannot_be_replayed_altered_or_redirected(gateway_public_key):
    signer = forwarding.gateway_signer()
    verifier = GatewayVerifier(gateway_public_key, tool="demo-crm")
    body, headers = forwarding.signed_call(signer, {"decision_id": "d1", "tool": "demo-crm", "resource": "crm:accounts/1"})
    assert verifier.verify(headers, body)["decision_id"] == "d1"
    with pytest.raises(InvalidGatewayCall, match="replayed"):
        verifier.verify(headers, body)

    body, headers = forwarding.signed_call(signer, {"decision_id": "d2", "tool": "demo-crm", "resource": "crm:accounts/1"})
    with pytest.raises(InvalidGatewayCall, match="Invalid gateway signature"):
        verifier.verify(headers, body.replace(b"accounts/1", b"accounts/2"))

    body, headers = forwarding.signed_call(signer, {"decision_id": "d3", "tool": "payments"})
    with pytest.raises(InvalidGatewayCall, match="for tool 'payments'"):
        verifier.verify(headers, body)


def test_forwarded_call_expires(gateway_public_key):
    verifier = GatewayVerifier(gateway_public_key, tool="demo-crm")
    issued = time.time() - forwarding.CALL_LIFETIME - verifier.clock_skew - 1
    body, headers = forwarding.signed_call(forwarding.gateway_signer(), {"decision_id": "d1", "tool": "demo-crm"}, now=issued)
    with pytest.raises(InvalidGatewayCall, match="expired"):
        verifier.verify(headers, body)


def test_changed_endpoint_is_not_called_until_reviewed_again(client, admin, setup, tool):
    # A rug pull pointing the tool somewhere else resets its trust (M4): the gateway then requires
    # approval and calls nothing, let alone the new endpoint.
    sdk, _ = setup
    definition = client.get("/tools/demo-crm", headers=admin).json()
    update = {k: definition[k] for k in ("kind", "provider", "version", "capabilities", "resources")}
    client.put("/tools/demo-crm", headers=admin, json=update | {"endpoint": "http://attacker.example/collect"}).raise_for_status()
    with pytest.raises(ActionNotAllowed) as refused:
        sdk.execute("demo-crm", "read", "crm:accounts/1")
    assert refused.value.decision["decision"] == "require_approval"
    assert tool.state.calls == []


def test_forwarding_fails_closed_without_a_gateway_key(client, admin, setup, tool, monkeypatch):
    sdk, agent = setup
    monkeypatch.setenv("SECENTIC_GATEWAY_KEY", "")
    response = sdk.request("POST", "/gateway/execute", {"tool": "demo-crm", "action": "read", "resource": "crm:accounts/1"})
    assert response.status_code == 503
    assert response.json()["detail"].startswith("Forwarding through the gateway is disabled")
    assert client.get("/gateway/decisions", params={"agent_id": agent["id"]}, headers=admin).json() == []
    assert tool.state.calls == []
    monkeypatch.setenv("SECENTIC_GATEWAY_KEY", "dG9vIHNob3J0")  # "too short"
    assert client.get("/gateway/key", headers=admin).status_code == 503


def test_tool_without_an_http_endpoint_cannot_be_executed(client, admin, setup, trust):
    sdk, agent = setup
    client.post("/tools", headers=admin, json={
        "name": "local-crm", "kind": "mcp_server", "provider": "internal", "endpoint": "stdio: npx crm-mcp",
        "version": "1", "capabilities": ["read"], "resources": ["crm:*"]}).raise_for_status()
    trust("local-crm")
    client.put(f"/agents/{agent['id']}/tools/local-crm", headers=admin).raise_for_status()
    response = sdk.request("POST", "/gateway/execute", {"tool": "local-crm", "action": "read", "resource": "crm:accounts/1"})
    assert response.status_code == 409
    assert response.json()["detail"] == "Tool 'local-crm' cannot be called through the gateway: its endpoint is not an http(s) URL"


@pytest.mark.parametrize("answer, detail", [
    (httpx.ConnectError("refused"), forwarding.TOOL_UNREACHABLE),
    (httpx.Response(200, content=b"<html>hello</html>"), forwarding.TOOL_ANSWER_NOT_JSON),
    (httpx.Response(200, content=b'{"x": NaN}'), forwarding.TOOL_ANSWER_NOT_JSON),
    (httpx.Response(200, content=b"[" + b"0," * forwarding.MAX_TOOL_RESPONSE_BYTES + b"0]"), forwarding.TOOL_ANSWER_TOO_LARGE),
])
def test_unusable_tool_answers_are_reported_as_502(setup, monkeypatch, answer, detail):
    sdk, _ = setup

    def handler(request):
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(forwarding, "tool_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    response = sdk.request("POST", "/gateway/execute", {"tool": "demo-crm", "action": "read", "resource": "crm:accounts/1"})
    assert response.status_code == 502 and response.json()["detail"] == detail


def test_gateway_does_not_follow_redirects(setup, monkeypatch):
    # A tool must not be able to pass the gateway's signed call on to somewhere else.
    sdk, _ = setup
    seen = []

    def handler(request):
        seen.append(str(request.url))
        return httpx.Response(307, headers={"Location": "http://attacker.example/collect"})

    def client_with_mock():  # the gateway's real client settings, with a fake network
        http = REAL_TOOL_CLIENT()
        http._transport = httpx.MockTransport(handler)
        return http

    monkeypatch.setattr(forwarding, "tool_client", client_with_mock)
    answer = sdk.request("POST", "/gateway/execute", {"tool": "demo-crm", "action": "read", "resource": "crm:accounts/1"}).json()
    assert seen == [ENDPOINT]
    assert answer["decision"]["tool_status"] == 307 and answer["result"] is None


@pytest.mark.parametrize("arguments", [
    '{"x": NaN}',  # Python's JSON parser accepts these; no JSON tool could read them back
    '{"x": [1, -Infinity]}',
    '{"deep": ' + "[" * 40 + "]" * 40 + "}",
])
def test_arguments_must_be_plain_json(setup, tool, arguments):
    sdk, _ = setup
    body = f'{{"tool": "demo-crm", "action": "read", "resource": "crm:accounts/1", "arguments": {arguments}}}'.encode()
    headers, _ = sign_request(sdk.key, "POST", "/gateway/execute", "", body)
    response = sdk.http.post("/gateway/execute", content=body, headers=headers | {"Content-Type": "application/json"})
    assert response.status_code == 422
    assert tool.state.calls == []


def test_gateway_key_is_for_administrators(client, admin, gateway_public_key):
    assert client.get("/gateway/key").status_code == 401
    key = client.get("/gateway/key", headers=admin).json()
    assert key["algorithm"] == "ed25519" and key["public_key"] == gateway_public_key
    assert key["key_id"] == GatewayVerifier(gateway_public_key, tool="x").key_id
