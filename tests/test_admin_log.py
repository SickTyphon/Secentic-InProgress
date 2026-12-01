"""Accountability for administrators: each has their own token, and every change made through the
control plane is recorded with who made it, in the same commit as the change."""
from datetime import datetime, timedelta, timezone

import pytest

from app.admin_auth import AdminConfigError, parse_admin_tokens
from app.models import Agent
from app.routers.agents import set_agent_status
from app.schemas import AgentStatusUpdate
from secentic_sdk import AgentKey

ALI, SARA = "ali-token-0123456789", "sara-token-0123456789"
S = "sara@example.com"  # an email address is a valid name


@pytest.fixture
def named_admins(monkeypatch):
    monkeypatch.setenv("SECENTIC_ADMIN_TOKENS", f"ali:{ALI}, sara@example.com:{SARA}")
    return {"ali": {"Authorization": f"Bearer {ALI}"}, "sara": {"Authorization": f"Bearer {SARA}"}}


def in_days(days: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).replace(microsecond=0).isoformat()


def actions(client, headers, **filters):
    return client.get("/admin/actions", params=filters, headers=headers).json()


def test_each_token_names_its_administrator(client, admin, named_admins):
    assert client.get("/admin/whoami", headers=named_admins["ali"]).json() == {"actor": "ali"}
    assert client.get("/admin/whoami", headers=named_admins["sara"]).json() == {"actor": "sara@example.com"}
    assert client.get("/admin/whoami", headers=admin).json() == {"actor": "admin"}  # SECENTIC_ADMIN_TOKEN
    assert client.get("/admin/whoami", headers={"Authorization": "Bearer ali-token-012345678"}).status_code == 401
    assert client.get("/admin/whoami").status_code == 401


def test_every_kind_of_change_is_recorded_with_its_actor(client, named_admins, make_agent, trust):
    ali, sara = named_admins["ali"], named_admins["sara"]
    _, agent = make_agent(name="ops-bot", approve=False)
    client.post(f"/agents/{agent['id']}/approve", params={"owner": "ali"}, headers=ali).raise_for_status()
    client.put(f"/agents/{agent['id']}/owner", json={"owner": "sara"}, headers=sara).raise_for_status()
    delegation = client.post(f"/agents/{agent['id']}/delegations", headers=sara, json={
        "delegator": "sara", "task": "Rotate the logs", "actions": ["read"], "resources": ["logs:*"],
        "expires_at": in_days(1)}).json()
    client.post(f"/agents/{agent['id']}/delegations/{delegation['id']}/revoke", json={"reason": "done"}, headers=ali)
    client.post("/tools", headers=ali, json={"name": "logs", "kind": "tool", "provider": "p", "endpoint": "https://l.example",
                                             "version": "1", "capabilities": ["read"], "resources": ["logs:*"]})
    reviewed = client.get("/tools/logs", headers=sara).json()["definition_hash"]
    client.post("/tools/logs/trust", headers=sara, json={"trust_state": "trusted", "reviewed_definition": reviewed})
    client.put(f"/agents/{agent['id']}/tools/logs", headers=ali)
    client.put(f"/agents/{agent['id']}/tools/logs", headers=ali)  # already assigned: nothing changes, nothing recorded
    client.delete(f"/agents/{agent['id']}/tools/logs", headers=sara)
    key = client.get(f"/agents/{agent['id']}/keys", headers=ali).json()[0]["key_id"]
    client.post(f"/agents/{agent['id']}/keys/{key}/revoke", json={"reason": "laptop lost"}, headers=sara)
    client.post(f"/agents/{agent['id']}/keys", json={"public_key": AgentKey.generate().public_key}, headers=ali)
    client.post(f"/agents/{agent['id']}/status", json={"status": "disabled"}, headers=sara)
    client.put("/policy", headers=ali, json={"rules": [], "comment": "empty for now"})
    client.post("/policy/versions/1/restore", headers=sara)
    onboarded = client.post("/agents", headers=ali, json={"name": "cron-bot", "owner": "ali"}).json()
    _, pending = make_agent(name="squatter", approve=False)
    client.delete(f"/agents/{pending['id']}", headers=sara)

    log = actions(client, ali, limit=500)[::-1]  # oldest first
    assert [(entry["actor"], entry["action"]) for entry in log] == [
        ("ali", "agent.approve"), (S, "agent.owner"), (S, "delegation.create"), ("ali", "delegation.revoke"),
        ("ali", "tool.register"), (S, "tool.trust"), ("ali", "tool.assign"), (S, "tool.unassign"),
        (S, "key.revoke"), ("ali", "key.bind"), (S, "agent.status"), ("ali", "policy.update"),
        (S, "policy.restore"), ("ali", "agent.onboard"), (S, "agent.reject"),
    ]
    by_action = {entry["action"]: entry for entry in log}
    assert by_action["agent.owner"]["details"] == {"previous": "ali", "owner": "sara"}
    assert by_action["tool.trust"]["details"]["definition_hash"] == reviewed
    assert by_action["key.revoke"]["target_id"] == key and by_action["key.revoke"]["details"]["reason"] == "laptop lost"
    assert by_action["agent.status"]["details"] == {"previous": "active", "status": "disabled"}
    assert by_action["policy.restore"]["details"]["restored"] == 1 and by_action["policy.restore"]["target_id"] == "2"
    assert by_action["agent.onboard"]["target_id"] == onboarded["id"]
    assert by_action["agent.reject"]["details"]["name"] == "squatter"

    assert {entry["actor"] for entry in actions(client, ali, actor=S)} == {S}
    assert [entry["action"] for entry in actions(client, ali, target_id=delegation["id"])] == \
        ["delegation.revoke", "delegation.create"]
    assert [entry["action"] for entry in actions(client, ali, action="tool.trust")] == ["tool.trust"]


def test_policy_versions_name_who_saved_them(client, named_admins):
    client.put("/policy", headers=named_admins["sara"], json={"rules": [], "comment": "baseline"}).raise_for_status()
    assert client.get("/policy", headers=named_admins["ali"]).json()["created_by"] == "sara@example.com"
    assert client.get("/policy/versions", headers=named_admins["ali"]).json()[0]["created_by"] == "sara@example.com"


def test_refused_changes_are_not_recorded(client, admin, make_agent):
    _, agent = make_agent(name="ops-bot")
    assert client.post(f"/agents/{agent['id']}/approve", params={"owner": "x"}, headers=admin).status_code == 409
    assert client.post(f"/agents/{agent['id']}/delegations/{agent['id']}/revoke", headers=admin).status_code == 404
    assert [e["action"] for e in actions(client, admin)] == ["agent.approve"]  # only make_agent's own approval


def test_a_change_and_its_record_are_committed_together(client, admin, make_agent, session_factory, monkeypatch):
    # If the commit fails, neither the change nor its entry is stored.
    _, agent = make_agent(name="ops-bot")
    with session_factory() as db:
        def failing_commit():
            raise RuntimeError("database lost")
        monkeypatch.setattr(db, "commit", failing_commit)
        with pytest.raises(RuntimeError):
            set_agent_status(agent["id"], AgentStatusUpdate(status="disabled"), actor="admin", db=db)
    with session_factory() as db:
        assert db.get(Agent, agent["id"]).status.value == "active"
    assert [e["action"] for e in actions(client, admin)] == ["agent.approve"]


def test_reads_and_simulations_are_not_recorded(client, admin, make_agent):
    _, agent = make_agent(name="ops-bot")
    client.get("/agents", headers=admin)
    client.post("/gateway/simulate", headers=admin, json={"agent_id": agent["id"], "tool": "x", "action": "read",
                                                          "resource": "crm:accounts/1"})
    client.post(f"/agents/{agent['id']}/check-authority", headers=admin, json={"action": "read", "resource": "crm:a/1"})
    assert [e["action"] for e in actions(client, admin)] == ["agent.approve"]


@pytest.mark.parametrize("shared, named, problem", [
    ("", "", "set SECENTIC_ADMIN_TOKENS"),
    ("short", "", "shorter than 16"),
    ("", f"ali:{ALI},sara:short", "the token of sara is shorter"),
    ("", f"ali{ALI}", "must be name:token"),
    ("", f"al i:{ALI}", "must be name:token"),
    ("", f"ali:{ALI},ALI:{SARA}", "their own name"),
    ("", f"ali:{ALI},sara:{ALI}", "their own token"),
    (ALI, f"admin:{SARA}", "their own name"),
])
def test_malformed_admin_tokens_disable_admin_access(client, admin, monkeypatch, shared, named, problem):
    monkeypatch.setenv("SECENTIC_ADMIN_TOKEN", shared)
    monkeypatch.setenv("SECENTIC_ADMIN_TOKENS", named)
    with pytest.raises(AdminConfigError, match=problem):
        parse_admin_tokens(shared, named)
    for headers in ({"Authorization": f"Bearer {ALI}"}, {"Authorization": f"Bearer {SARA}"}, admin):
        response = client.get("/agents", headers=headers)
        assert response.status_code == 503 and response.json()["detail"].startswith("Admin access is disabled")
        assert ALI not in response.text and SARA not in response.text

