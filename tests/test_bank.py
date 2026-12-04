"""Crescent Bank (bank/): Secentic configured for a fintech organisation. Every simulated scenario
must get its expected outcome, every policy rule must be exercised and must matter, and the
documentation must describe the policy that is configured."""
import re
from pathlib import Path

import pytest

from app.schemas import PolicyUpdate
from bank import organization, simulate
from evaluation.run_evaluation import in_process_server

ROOT = Path(__file__).resolve().parent.parent
POLICY = organization.load_policy()
RULE_IDS = [rule["id"] for rule in POLICY["rules"]]


@pytest.fixture(scope="module")
def report():
    with in_process_server() as (http, token):
        yield simulate.run(http, token)


def test_every_bank_scenario_gets_its_expected_outcome(report):
    failures = [f"{s.id} {s.title}: expected {s.expected} ({s.rule}), got {s.observed} {s.matched_rules} ({s.detail})"
                for s in report.scenarios if not s.passed]
    assert not failures, failures
    assert report.metrics["attacks_allowed"] == 0
    assert {s.category for s in report.scenarios} == set(simulate.CATEGORY_TITLES)


def test_every_policy_rule_is_exercised_by_a_scenario(report):
    exercised = {rule for s in report.scenarios for rule in s.matched_rules}
    assert set(RULE_IDS) <= exercised, sorted(set(RULE_IDS) - exercised)
    expected = {s.rule for s in report.scenarios if s.rule}
    assert set(RULE_IDS) <= expected, f"Give these rules a scenario that names them: {sorted(set(RULE_IDS) - expected)}"


def test_every_policy_rule_changes_an_outcome():
    # Without the rules (the labels stay), each rule's scenario gets a different answer: no rule is
    # dead weight hidden behind a delegation or another check.
    with in_process_server() as (http, token):
        bank = organization.set_up(http, token)
        bank.call("PUT", "/policy", json={"rules": [], "classifications": POLICY["classifications"], "comment": "no rules"})
        for s in (s for s in simulate.SCENARIOS if s.rule and s.run is None):
            decision = bank.call("POST", "/gateway/simulate", json={
                "agent_id": bank.agent_ids[s.agent], "tool": s.tool, "action": s.action, "resource": s.resource}).json()
            assert decision["decision"] != s.expected, f"{s.id}: rule {s.rule} makes no difference"


def test_the_bank_policy_is_valid_and_realistic_in_size():
    PolicyUpdate.model_validate(POLICY)  # what PUT /policy accepts
    assert 10 <= len(RULE_IDS) <= 20 and len(set(RULE_IDS)) == len(RULE_IDS)
    assert {c["sensitivity"] for c in POLICY["classifications"]} == {"public", "internal", "confidential", "restricted"}


def test_the_deployment_page_documents_every_rule_agent_and_scenario():
    page = (ROOT / "docs" / "fintech-deployment.md").read_text(encoding="utf-8")
    missing = [f"rule {r}" for r in RULE_IDS if f"`{r}`" not in page]
    missing += [f"agent {a.name}" for a in organization.AGENTS if f"`{a.name}`" not in page]
    missing += [f"scenario {s.id}" for s in simulate.SCENARIOS if not re.search(rf"^\| {s.id} \|", page, re.M)]
    assert not missing, f"Document these in docs/fintech-deployment.md: {missing}"
