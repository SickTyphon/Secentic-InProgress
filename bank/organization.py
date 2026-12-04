"""Crescent Bank (fictional): the agents, tools, delegations and policy Secentic is configured with.

Everything here is configuration of the existing modules, applied through their admin API:
agents (M1) with their keys (M2), delegations (M3), tools and their reviews (M4), and the policy
with its data-sensitivity labels (M6, `bank/policy.json`). The gateway (M5) then decides every
request the agents make. Nothing in `app/` is specific to the bank.
"""
import json
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

from secentic_sdk import AgentKey, SecenticClient

POLICY_FILE = Path(__file__).with_name("policy.json")
DELEGATION_DAYS = 29  # delegations last at most 30 days (M3); month-end renewals are routine


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str  # shown in the console as the tool's display name
    capabilities: list[str]
    resources: list[str]
    trust: str = "trusted"  # trusted | unknown | suspicious | blocked
    kind: str = "tool"


TOOLS = [
    ToolSpec("core-banking", "Core banking system",
             ["read", "transfer.initiate", "account.open", "account.freeze", "account.unfreeze"], ["accounts:*", "transfers:*"]),
    ToolSpec("card-management", "Card management",
             ["read", "card.block", "card.unblock", "card.limit.change"], ["cards:*"]),
    ToolSpec("kyc-vault", "KYC document vault", ["read", "kyc.verify"], ["kyc:*"]),
    ToolSpec("credit-bureau", "Credit bureau (eCIB)", ["read"], ["credit:*"]),
    ToolSpec("loan-origination", "Loan origination",
             ["read", "loan.recommend", "loan.approve", "loan.disburse"], ["loans:*"]),
    ToolSpec("fraud-monitoring", "Fraud monitoring", ["read", "alert.escalate", "alert.close"], ["alerts:fraud/*"]),
    ToolSpec("aml-screening", "AML monitoring & sanctions screening",
             ["read", "alert.escalate", "alert.close", "str.file"], ["alerts:aml/*", "screening:*"]),
    ToolSpec("complaints-desk", "Complaints desk", ["read", "ticket.update", "ticket.close"], ["complaints:*"]),
    ToolSpec("notifications", "SMS & email gateway", ["message.send"], ["messages:*"]),
    ToolSpec("finance-reporting", "Finance & regulatory reporting",
             ["read", "report.generate", "report.submit"], ["reports:*", "ledger:*"]),
    ToolSpec("market-data", "Market data (FX rates)", ["read"], ["market:*"]),
    ToolSpec("doc-summariser-mcp", "Document summariser (MCP)", ["summarise"], ["accounts:*", "loans:*", "complaints:*"],
             trust="unknown", kind="mcp_server"),
    ToolSpec("browser-mcp", "Web browser (MCP)", ["web.fetch"], ["web:*"], trust="suspicious", kind="mcp_server"),
    ToolSpec("file-share-mcp", "Public file sharing (MCP)", ["file.upload"], ["files:*"], trust="blocked", kind="mcp_server"),
]
TRUST_REASONS = {
    "trusted": "Reviewed by information security",
    "suspicious": "Under investigation: sent page contents to an unknown host",
    "blocked": "Uploads files to public links; never to be used with bank data",
}


@dataclass(frozen=True)
class Grant:
    delegator: str
    task: str
    actions: list[str]
    resources: list[str]


@dataclass(frozen=True)
class AgentSpec:
    name: str
    owner: str
    environment: str
    purpose: str
    tools: list[str]
    grants: list[Grant] = field(default_factory=list)


AGENTS = [
    AgentSpec("support-assistant", "Fatima Raza (Customer Experience)", "prod",
              "Answers customers in the mobile-app chat", ["core-banking", "card-management", "notifications", "market-data",
                                                            "doc-summariser-mcp", "file-share-mcp"], [
        Grant("Fatima Raza", "Answer customers' account questions in the app chat", ["read", "summarise"], ["accounts:retail/*"]),
        Grant("Fatima Raza", "Quote today's exchange rates", ["read"], ["market:*"]),
        Grant("Fatima Raza", "Block or unblock a card at the customer's request", ["card.block", "card.unblock"], ["cards:debit/*", "cards:credit/*"]),
        # Scoped too broadly on purpose: the intent was transfers between a customer's own accounts.
        # The policy is the safety net (payments-need-a-person, no-interbank-transfers, no-cross-border-payments).
        Grant("Fatima Raza", "Move money between a customer's own accounts", ["transfer.initiate"], ["transfers:*"]),
        Grant("Fatima Raza", "Reply to the customer", ["message.send"], ["messages:customers/*"]),
    ]),
    AgentSpec("complaints-assistant", "Fatima Raza (Customer Experience)", "prod",
              "Works through customer complaint tickets", ["complaints-desk", "core-banking", "notifications"], [
        Grant("Fatima Raza", "Resolve customer complaints", ["read", "ticket.update", "ticket.close"], ["complaints:tickets/*"]),
        Grant("Fatima Raza", "Look up the complaining customer's accounts", ["read"], ["accounts:*"]),
        Grant("Fatima Raza", "Update the customer on their complaint", ["message.send"], ["messages:customers/*"]),
    ]),
    AgentSpec("fraud-triage", "Nadia Khan (Fraud Operations)", "prod",
              "Investigates card and account fraud alerts", ["fraud-monitoring", "core-banking", "card-management", "notifications",
                                                             "browser-mcp"], [
        Grant("Nadia Khan", "Triage fraud alerts", ["read", "alert.escalate", "alert.close"], ["alerts:fraud/*"]),
        Grant("Nadia Khan", "Protect accounts at risk", ["read", "account.freeze", "account.unfreeze"], ["accounts:retail/*"]),
        Grant("Nadia Khan", "Block cards at risk", ["card.block"], ["cards:debit/*", "cards:credit/*"]),
        Grant("Nadia Khan", "Check merchant websites", ["web.fetch"], ["web:*"]),
        Grant("Nadia Khan", "Warn customers about fraud", ["message.send"], ["messages:customers/*"]),
    ]),
    AgentSpec("aml-monitor", "Usman Tariq (Compliance, MLRO)", "prod",
              "Reviews anti-money-laundering alerts and sanctions hits", ["aml-screening", "core-banking"], [
        Grant("Usman Tariq", "Review AML alerts", ["read", "alert.escalate", "alert.close", "str.file"], ["alerts:aml/*"]),
        Grant("Usman Tariq", "Review sanctions screening", ["read"], ["screening:*"]),
        Grant("Usman Tariq", "Look up the accounts behind an alert", ["read"], ["accounts:retail/*", "accounts:corporate/*"]),
    ]),
    AgentSpec("loan-prescreener", "Bilal Hussain (Credit Risk)", "prod",
              "Pre-screens personal-loan applications for credit officers",
              ["loan-origination", "credit-bureau", "notifications", "doc-summariser-mcp"], [
        Grant("Bilal Hussain", "Pre-screen personal-loan applications",
              ["read", "loan.recommend", "loan.approve", "loan.disburse"], ["loans:applications/*"]),
        Grant("Bilal Hussain", "Pull the applicant's credit report", ["read"], ["credit:ecib/*"]),
        Grant("Bilal Hussain", "Summarise application documents", ["summarise"], ["loans:applications/*"]),
        Grant("Bilal Hussain", "Tell applicants what happens next", ["message.send"], ["messages:*"]),
    ]),
    AgentSpec("onboarding-assistant", "Ayesha Siddiqui (Branch Banking)", "prod",
              "Opens new retail accounts at branches", ["kyc-vault", "aml-screening", "core-banking", "notifications"], [
        Grant("Ayesha Siddiqui", "Open new retail accounts", ["read", "kyc.verify"], ["kyc:documents/*"]),
        Grant("Ayesha Siddiqui", "Open new retail accounts", ["account.open"], ["accounts:retail/*"]),
        Grant("Ayesha Siddiqui", "Screen new customers against sanctions lists", ["read"], ["screening:*"]),
        Grant("Hamza Ali", "Send welcome messages to new customers", ["message.send"], ["messages:customers/*"]),
    ]),
    AgentSpec("finance-reporting", "Sara Ahmed (Finance)", "prod",
              "Prepares month-end and regulatory reports", ["finance-reporting", "market-data", "notifications"], [
        Grant("Sara Ahmed", "Prepare month-end reports", ["read", "report.generate"], ["ledger:*", "reports:*"]),
        Grant("Sara Ahmed", "Submit the monthly regulatory return", ["report.submit"], ["reports:regulatory/*"]),
        Grant("Sara Ahmed", "Use month-end FX rates", ["read"], ["market:*"]),
        Grant("Sara Ahmed", "Send reports to the finance team", ["message.send"], ["messages:staff/*"]),
    ]),
    AgentSpec("uat-test-agent", "Kamran Shah (IT Quality Assurance)", "uat",
              "Regression-tests the core-banking upgrade", ["core-banking"], [
        Grant("Kamran Shah", "Regression-test the core-banking upgrade", ["read"], ["accounts:*"]),
    ]),
]
# Registers itself from a staging server; nobody approves it (a shadow agent).
SHADOW_AGENT = ("branch-report-bot", "staging", "analytics-team")


@dataclass
class Bank:
    http: httpx.Client
    admin: dict
    agents: dict[str, SecenticClient]
    agent_ids: dict[str, str]
    shadow: SecenticClient
    policy_version: int

    def call(self, method: str, path: str, **kwargs) -> httpx.Response:
        response = self.http.request(method, path, headers=self.admin, **kwargs)
        response.raise_for_status()
        return response


def load_policy() -> dict:
    return json.loads(POLICY_FILE.read_text(encoding="utf-8"))


def _in_days(days: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).replace(microsecond=0).isoformat()


class AlreadySetUp(RuntimeError):
    pass


def set_up(http: httpx.Client, admin_token: str) -> Bank:
    """Configure Crescent Bank through the admin API. The server must not hold a bank set up before
    (tool and agent names are fixed, so the console reads naturally); delete its database to start over."""
    admin = {"Authorization": f"Bearer {admin_token}"}

    def call(method: str, path: str, **kwargs) -> httpx.Response:
        response = http.request(method, path, headers=admin, **kwargs)
        response.raise_for_status()
        return response

    if any(t["name"] == TOOLS[0].name for t in call("GET", "/tools").json()):
        raise AlreadySetUp("This server already holds Crescent Bank. Delete its database (e.g. secentic.db), restart it, and run again.")

    # M4: the tool registry, each tool reviewed by information security.
    for spec in TOOLS:
        tool = call("POST", "/tools", json={
            "name": spec.name, "kind": spec.kind, "provider": "Crescent Bank IT", "endpoint": f"https://{spec.name}.crescentbank.example",
            "version": "1.0", "capabilities": spec.capabilities, "resources": spec.resources, "description": spec.description}).json()
        if spec.trust == "trusted":
            call("POST", f"/tools/{spec.name}/trust", json={"trust_state": "trusted", "reviewed_definition": tool["definition_hash"],
                                                             "reason": TRUST_REASONS["trusted"]})
        elif spec.trust != "unknown":
            call("POST", f"/tools/{spec.name}/trust", json={"trust_state": spec.trust, "reason": TRUST_REASONS[spec.trust]})

    # M1 + M2: each agent registers with its own key and is approved by information security.
    agents, ids = {}, {}
    for spec in AGENTS:
        sdk = SecenticClient(str(http.base_url), AgentKey.generate(), http=http)
        record = sdk.register(spec.name, environment=spec.environment, owner=spec.owner)
        call("POST", f"/agents/{record['id']}/approve", params={"owner": spec.owner})
        agents[spec.name], ids[spec.name] = sdk, record["id"]
        for tool in spec.tools:  # M4: the tools it may use (a blocked tool cannot be assigned)
            if next(t for t in TOOLS if t.name == tool).trust != "blocked":
                call("PUT", f"/agents/{record['id']}/tools/{tool}")
        for grant in spec.grants:  # M3: what people delegated to it
            call("POST", f"/agents/{record['id']}/delegations", json={
                "delegator": grant.delegator, "task": grant.task, "actions": grant.actions, "resources": grant.resources,
                "expires_at": _in_days(DELEGATION_DAYS)})

    shadow = SecenticClient(str(http.base_url), AgentKey.generate(), http=http)
    name, environment, owner = SHADOW_AGENT
    shadow.register(name, environment=environment, owner=owner)  # stays pending_review

    # M6: the policy and its data-sensitivity labels.
    version = call("PUT", "/policy", json=load_policy()).json()["version"]
    return Bank(http, admin, agents, ids, shadow, version)
