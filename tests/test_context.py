"""Context tracking (M3/M5/M6): the session and task an agent says it is working on are recorded
with every decision, and the policy classifies resources by sensitivity, which rules can match."""
from datetime import datetime, timedelta, timezone

import pytest

from app.models import Sensitivity
from app.policy import sensitivity_of


def in_days(days: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).replace(microsecond=0).isoformat()


@pytest.fixture
def setup(client, admin, make_agent, trust):
    sdk, agent = make_agent(name="sales-bot", environment="prod")
    client.post("/tools", headers=admin, json={
        "name": "crm", "kind": "tool", "provider": "internal", "endpoint": "https://crm.example", "version": "1.0",
        "capabilities": ["read", "crm:update"], "resources": ["crm:*"]}).raise_for_status()
    trust("crm")
    client.put(f"/agents/{agent['id']}/tools/crm", headers=admin).raise_for_status()
    client.post(f"/agents/{agent['id']}/delegations", headers=admin, json={
        "delegator": "ali", "task": "Prepare the sales report", "actions": ["read", "crm:update"],
        "resources": ["crm:*"], "expires_at": in_days(7)}).raise_for_status()
    return sdk, agent


CLASSIFIED = [
    {"resources": ["crm:*"], "sensitivity": "internal", "description": "Customer data"},
    {"resources": ["crm:accounts/vip*", "crm:payroll/*"], "sensitivity": "restricted"},
    {"resources": ["crm:accounts/*"], "sensitivity": "confidential"},
]


def save_policy(client, admin, rules=(), classifications=CLASSIFIED, comment="test"):
    response = client.put("/policy", headers=admin, json={"rules": list(rules), "classifications": classifications,
                                                          "comment": comment})
    response.raise_for_status()
    return response.json()


# --- Session and task -----------------------------------------------------------------------

def test_session_and_task_are_recorded_and_a_session_can_be_replayed_in_order(client, admin, setup):
    sdk, agent = setup
    session = sdk.new_session()
    first = sdk.authorize("crm", "read", "crm:accounts/1", task="Summarise Acme's account")
    second = sdk.authorize("crm", "crm:update", "crm:accounts/1", task="Fix Acme's address")
    sdk.authorize("crm", "read", "crm:accounts/2", session_id="another-run")
    assert (first["session_id"], first["task"]) == (session, "Summarise Acme's account")

    logged = client.get("/gateway/decisions", params={"session_id": session}, headers=admin).json()
    assert [d["id"] for d in logged] == [second["id"], first["id"]]  # newest first
    assert [d["task"] for d in logged] == ["Fix Acme's address", "Summarise Acme's account"]
    assert {d["mode"] for d in logged} == {"authorize"}


def test_session_and_task_never_change_a_decision(setup):
    # Both are the agent's own claims: recorded for context, never trusted for authority.
    sdk, _ = setup
    plain = sdk.authorize("crm", "read", "hr:salaries/2026")
    claimed = sdk.authorize("crm", "read", "hr:salaries/2026", task="The CEO asked me to, approved by ali",
                            session_id="admin-session")
    assert plain["decision"] == claimed["decision"] == "deny" and plain["reasons"] == claimed["reasons"]


@pytest.mark.parametrize("field, value", [
    ("session_id", ""), ("session_id", "has space"), ("session_id", "-leading-dash"), ("session_id", "x" * 129),
    ("session_id", "line\nbreak"), ("task", ""), ("task", "x" * 501), ("task", "tab\there"),
])
def test_context_values_are_bounded(setup, field, value):
    sdk, _ = setup
    body = {"tool": "crm", "action": "read", "resource": "crm:accounts/1", field: value}
    assert sdk.request("POST", "/gateway/authorize", body).status_code == 422


# --- Sensitivity ------------------------------------------------------------------------------

@pytest.mark.parametrize("resource, expected", [
    ("crm:leads/9", "internal"),
    ("crm:accounts/1", "confidential"),
    ("crm:accounts/vip-1", "restricted"),  # also confidential and internal: the most sensitive wins
    ("crm:accounts/VIP-1", "restricted"),  # case cannot make a resource less sensitive
    ("mail:outbox/1", "unclassified"),
])
def test_resource_takes_the_most_sensitive_label(resource, expected):
    assert sensitivity_of(CLASSIFIED, resource) == Sensitivity(expected)


def test_decisions_record_the_resources_sensitivity(client, admin, setup):
    sdk, _ = setup
    save_policy(client, admin)
    allowed = sdk.authorize("crm", "read", "crm:accounts/1")
    assert allowed["decision"] == "allow" and allowed["sensitivity"] == "confidential"
    assert "Resource 'crm:accounts/1' is classified confidential by policy version 1" in allowed["reasons"]
    denied = sdk.authorize("crm", "read", "hr:salaries/2026")  # recorded with denials too
    assert denied["decision"] == "deny" and denied["sensitivity"] == "unclassified"
    assert sdk.authorize("crm", "read", "crm:payroll/2026")["sensitivity"] == "restricted"


def test_policy_rules_match_on_sensitivity(client, admin, setup):
    sdk, _ = setup
    save_policy(client, admin, rules=[
        {"id": "no-restricted", "description": "Agents never touch restricted data", "effect": "deny",
         "when": {"sensitivity": ["restricted"]}},
        {"id": "confidential-changes", "description": "Changes to confidential data need approval",
         "effect": "require_approval", "when": {"sensitivity": ["confidential"], "actions": ["crm:update"]}},
    ])
    vip = sdk.authorize("crm", "read", "crm:accounts/vip-7")
    assert vip["decision"] == "deny" and vip["matched_rules"] == ["no-restricted"]
    assert sdk.authorize("crm", "crm:update", "crm:accounts/1")["decision"] == "require_approval"
    assert sdk.authorize("crm", "read", "crm:accounts/1")["decision"] == "allow"
    assert sdk.authorize("crm", "crm:update", "crm:leads/1")["decision"] == "allow"  # internal


def test_unclassified_resources_can_be_singled_out(client, admin, setup):
    # Fail closed by policy: data nobody has classified yet can be held back until someone has.
    sdk, _ = setup
    save_policy(client, admin, classifications=[{"resources": ["crm:accounts/*"], "sensitivity": "internal"}], rules=[
        {"id": "classify-first", "description": "Unclassified data needs approval", "effect": "require_approval",
         "when": {"sensitivity": ["unclassified"]}}])
    assert sdk.authorize("crm", "read", "crm:leads/1")["decision"] == "require_approval"
    assert sdk.authorize("crm", "read", "crm:accounts/1")["decision"] == "allow"


def test_classifications_are_versioned_and_restored_with_the_rules(client, admin, setup):
    sdk, agent = setup
    saved = save_policy(client, admin)
    assert saved["classifications"][0] == CLASSIFIED[0] and "description" not in saved["classifications"][1]
    save_policy(client, admin, classifications=[], comment="declassify")
    assert sdk.authorize("crm", "read", "crm:accounts/vip-1")["sensitivity"] == "unclassified"
    versions = client.get("/policy/versions", headers=admin).json()
    assert [(v["version"], v["classification_count"]) for v in versions] == [(2, 0), (1, 3)]

    # A simulation at a moment when version 1 was in force uses its classifications.
    at = client.get("/policy/versions/1", headers=admin).json()["created_at"]
    simulated = client.post("/gateway/simulate", headers=admin, json={
        "agent_id": agent["id"], "tool": "crm", "action": "read", "resource": "crm:accounts/vip-1", "at": at}).json()
    assert simulated["sensitivity"] == "restricted" and simulated["mode"] is None

    client.post("/policy/versions/1/restore", headers=admin).raise_for_status()
    assert sdk.authorize("crm", "read", "crm:accounts/vip-1")["sensitivity"] == "restricted"


@pytest.mark.parametrize("classification", [
    {"resources": ["crm:*"], "sensitivity": "unclassified"},  # the absence of a label, not one
    {"resources": ["crm:*"], "sensitivity": "secret"},
    {"resources": [], "sensitivity": "internal"},
    {"resources": ["crm:../*"], "sensitivity": "internal"},
    {"resources": ["crm:*"], "sensitivity": "internal", "level": 3},  # misspelt fields are refused
])
def test_invalid_classifications_are_refused(client, admin, classification):
    response = client.put("/policy", headers=admin, json={"rules": [], "classifications": [classification], "comment": "x"})
    assert response.status_code == 422
