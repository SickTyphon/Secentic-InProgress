"""The security evaluation (evaluation/run_evaluation.py) must keep passing: every labelled benign
and attack scenario gets its expected outcome, and no attack is ever allowed."""
from evaluation.run_evaluation import in_process_server, run


def test_every_evaluation_scenario_gets_its_expected_outcome():
    with in_process_server() as (http, token):
        report = run(http, token, latency_requests=5)
    failures = [f"{s.id} {s.description}: expected {s.expected}, got {s.observed} ({s.detail})"
                for s in report.scenarios if not s.passed]
    assert not failures, failures
    assert report.metrics["attacks_allowed"] == 0
    assert report.metrics["sensitive_actions_covered_by_policy_pct"] == 100.0
    assert {s.category for s in report.scenarios} == {"benign", "prompt_injection", "tool_misuse", "identity"}
