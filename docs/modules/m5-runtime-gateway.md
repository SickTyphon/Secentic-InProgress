# M5 — Runtime Security Gateway

| | |
|---|---|
| Status | Implemented (core) |
| Semester | FYP-I (weeks 11–12) |
| Owner | Bakhtiar (per proposal) |
| Code | `app/gateway.py`, `app/forwarding.py`, `app/routers/gateway.py`, `GatewayDecision` in `app/models.py`, `authorize` / `ensure_allowed` / `execute` / `GatewayVerifier` in `secentic_sdk/`, `examples/demo_tool.py` |
| Tests | `tests/test_gateway.py`, `tests/test_forwarding.py`, `tests/test_context.py`, `tests/test_scenario.py` (end to end) |

## Purpose

Everything so far decides *what an agent may do*. The gateway is where that is applied to each
action the agent is about to take. Before an agent uses a tool, it asks the gateway; the gateway
checks identity (M2), the tool (M4), delegated authority (M3) and policy (M6), and answers
**ALLOW**, **DENY** or **REQUIRE APPROVAL** with every reason. Even an agent whose reasoning was
manipulated, for example by a prompt injection, gets a DENY for anything nobody authorised.

There are two ways to use it:

| | `POST /gateway/authorize` (decision point) | `POST /gateway/execute` (enforcing proxy) |
|---|---|---|
| Who calls the tool | the agent, after an `allow` | the gateway, only after an `allow` |
| An agent that skips the gateway | is not stopped by Secentic | gets nothing: the tool accepts only calls the gateway signed |
| Works with | any tool, any protocol | tools reachable over HTTP(S) that verify the gateway's signature |

Both make the same decision and record it in the same log.

From the proposal: *the interception point for consequential agent actions: authenticates the
agent, resolves context, normalizes the requested action, and produces an ALLOW/DENY/REQUIRE-APPROVAL
decision, failing closed for security-sensitive operations if the engine is unavailable.*

## Asking the gateway

An agent sends a signed `POST /gateway/authorize`:

```json
{"tool": "crm", "action": "crm:update", "resource": "crm:accounts/42"}
```

and receives the recorded decision:

```json
{
  "id": "01b65b70-c545-48d8-8984-2f32c4c132a5",
  "decision": "require_approval",
  "reasons": [
    "Tool 'crm' (trusted) is assigned to the agent and provides 'crm:update' on 'crm:accounts/42'",
    "Allowed by delegation 8d611aea-…: task 'Prepare the monthly sales report', delegated by ali, valid until 2026-10-13T06:47:18Z",
    "Policy rule 'crm-updates-need-approval' (require_approval): Changes to customer records need a person's approval"
  ],
  "matched_rules": ["crm-updates-need-approval"],
  "delegation_id": "8d611aea-…",
  "policy_version": 1,
  ...
}
```

The agent proceeds **only on `allow`**. With the SDK:

```python
client.ensure_allowed("crm", "crm:update", "crm:accounts/42")   # raises ActionNotAllowed unless allowed
update_the_record()                                              # runs only if the gateway allowed it
```

Every request is first authenticated like any agent request (M2): signed, fresh, not replayed, from
an active agent. Then, as in step 4 of the proposal's authorization flow, the tool, action and
resource are **normalised**: validated (the formats of
[M3](m3-delegated-authority.md#resources-and-actions) and [M4](m4-agent-tool-registry.md#tools)) and
brought to their one canonical spelling, e.g. `READ` on `crm:accounts:42` becomes `read` on
`crm:accounts/42`. Anything malformed is refused before any decision (422). The decision, its
reasons and the decision log all use the normalised form.

## Context tracking

Step 3 of the proposal's authorization flow collects the request's context; step 5 weighs the
sensitivity of the data involved. The gateway records three pieces of context with every decision:

| Context | Comes from | Used for |
|---|---|---|
| `session_id` | the agent (optional): one ID per run or conversation, e.g. from `client.new_session()` | grouping the decision log: `GET /gateway/decisions?session_id=...` lists every action of one session, so a reviewer sees the sequence the agent attempted, not single requests |
| `task` | the agent (optional): what it is working on, in its own words | the reviewer's understanding; shown in the log next to the delegation's task |
| `sensitivity` | the policy's resource classifications ([M6](m6-policy-engine.md#data-sensitivity)) | policy rules (`"sensitivity": ["restricted"]`), and the log |

`session_id` and `task` are the agent's own claims. They are recorded, bounded and validated like
any input, but **never change a decision**: an agent that claims "the CEO approved this" gets
exactly the answer it would get without saying so (`test_session_and_task_never_change_a_decision`).
Authority comes only from delegations, tools and policy. The sensitivity, by contrast, is
Secentic's own: administrators classify resources in the policy, and the gateway looks it up for
the normalised resource. It is recorded with denials too, so the log shows when an agent was
reaching for sensitive data.

Destinations (where data goes, e.g. an external mailbox) are expressed as resources, as everywhere
in Secentic: `mail:outbox/external/*` can be delegated, classified and restricted by rules like
any other resource.

## The decision

```mermaid
flowchart TD
    req(["agent asks: tool, action, resource"]) --> a{"agent active?"}
    a -->|no| deny1["DENY"]
    a -->|yes| as{"tool assigned<br/>to the agent? (M4)"}
    as -->|no| deny2["DENY"]
    as -->|yes| t{"tool not<br/>blocked? (M4)"}
    t -->|no| deny3["DENY"]
    t -->|yes| cap{"tool provides<br/>the action? (M4)"}
    cap -->|no| deny4["DENY"]
    cap -->|yes| res{"tool works on<br/>the resource? (M4)"}
    res -->|no| deny5["DENY"]
    res -->|yes| del{"delegation in force<br/>covers it? (M3)"}
    del -->|no| deny6["DENY"]
    del -->|yes| combine["most restrictive of:<br/>tool trust (untrusted: approval)<br/>and policy rules (M6)"]
    combine --> out{{"ALLOW / REQUIRE APPROVAL / DENY"}}
```

| # | Check | If it fails |
|---|---|---|
| 1 | The agent is active | DENY `Agent is <status>` |
| 2 | The tool is assigned to the agent | DENY `Agent 'a' is not allowed to use tool 'x'`, also when the tool is not registered at all |
| 3 | The tool is not blocked | DENY `Tool 'x' is blocked: <reason>` |
| 4 | The tool provides the action | DENY `Tool 'x' does not provide the action 'y'` |
| 5 | The tool works on the resource (its `resources`) | DENY `Tool 'x' does not work on 'r'` |
| 6 | A delegation in force covers the action on the resource | DENY with M3's reason |
| 7 | The tool is trusted | REQUIRE APPROVAL `Tool 'x' is unknown: a person must approve its use` |
| 8 | Policy rules, given the agent, environment, delegator of the delegation from check 6, tool, action, resource and the resource's sensitivity | DENY or REQUIRE APPROVAL, naming each matching rule |

Assignment is checked before anything else about the tool, and an unregistered tool gets the same
answer as an unassigned one. An agent therefore learns nothing about tools it was not given: not
whether they exist, nor whether, or why, an administrator blocked them.

Check 5 stops a tool being used on another system's data: a delegation to read CRM accounts does
not let the agent read them through a web search tool that also offers `read`.

Checks 1–6 stop at the first failure. When they all pass, the decision is the most restrictive of
checks 7 and 8, and the reasons list every check that passed, the resource's sensitivity when it is
classified (`Resource 'crm:accounts/42' is classified confidential by policy version 3`), and every
rule that matched. The order
is fixed, so the same request in the same state always gets the same decision and explanation.

REQUIRE APPROVAL means "not now": the agent must not proceed. The approval workflow that lets a
person approve that exact request is M8 (FYP-II).

## Enforcing decisions: the proxy

With `POST /gateway/execute` the agent does not call the tool at all. It sends the action and the
tool's `arguments` to the gateway; the gateway decides as above and records the decision (`mode`
`execute`). Only on `allow` does it call the tool itself and return the tool's answer:

```mermaid
sequenceDiagram
    participant A as Agent
    participant G as Gateway
    participant T as Tool (verifies the gateway's signature)
    A->>G: POST /gateway/execute (signed by the agent)
    G->>G: decide, record the decision
    alt allow
        G->>T: POST endpoint, signed by the gateway (decision ID, agent, action, resource, arguments)
        T->>T: check signature, tool name, expiry, decision ID not used before
        T-->>G: JSON answer
        G-->>A: decision + result
    else deny / require approval
        G-->>A: decision, result null (the tool is never called)
    end
    A-xT: direct call, without the gateway: 401, nothing happens
```

```python
client.execute("demo-crm", "crm:update", "crm:accounts/1", {"tier": "gold"}, task="Upgrade Acme")
# returns the tool's answer; raises ActionNotAllowed (the tool was not called) unless allowed,
# and ToolCallFailed if the tool itself answered with an error
```

[The end-to-end scenario](../evaluation.md#the-end-to-end-scenario) runs a whole agent this way
against a prompt injection.

The forwarded call is an HTTP `POST` to the tool's registered `endpoint` (which must be an
`http://` or `https://` URL). Its JSON body holds `version` (`SECENTIC-GATEWAY-V1`), `decision_id`,
`agent_id`, `agent`, `environment`, `delegation_id`, `tool`, `action`, `resource`, `sensitivity`,
`session_id`, `task`, `arguments`, `issued_at` and `expires_at` (Unix seconds, 60 s later). Two
headers carry the gateway's signature:

| Header | Value |
|---|---|
| `X-Secentic-Gateway-Key-Id` | SHA-256 (hex) of the gateway's public key |
| `X-Secentic-Gateway-Signature` | base64 Ed25519 signature over `SECENTIC-GATEWAY-V1\n` followed by the exact body bytes |

The gateway's key comes from the `SECENTIC_GATEWAY_KEY` setting (the base64 of 32 random bytes).
Without it `/gateway/execute` answers 503 and decides nothing (fail closed); `/gateway/authorize`
is unaffected.

Forwarding is deliberately narrow:

- The endpoint is the one checked when the decision was made. It is part of the tool's reviewed
  definition (M4), so an endpoint changed after review resets the tool to `unknown`: the next call
  needs approval and nothing is forwarded, let alone to the new address
  (`test_changed_endpoint_is_not_called_until_reviewed_again`).
- Redirects are not followed, so a tool cannot pass the gateway's signed call on to another host
  (`test_gateway_does_not_follow_redirects`). Proxy settings from the environment are ignored.
- The gateway waits at most 10 s and reads at most 1 MiB. A tool that does not answer, answers with
  something other than JSON, or answers too much gives the agent 502; since the call may have
  reached the tool, the decision stays recorded as allowed with `tool_status` `null`.
- The agent's own headers and signature are never forwarded: the tool sees only the gateway's call.

### What a tool checks

A tool that should be reachable only through the gateway accepts a request only if all of these hold
(`GatewayVerifier` in the SDK does it in one call; `examples/demo_tool.py` is a complete tool):

1. the key ID is the gateway's, and the signature over `SECENTIC-GATEWAY-V1\n` + body is valid;
2. `tool` in the body is this tool's own name (a call for another tool cannot be replayed here);
3. the call is within its validity window (`issued_at` to `expires_at`, with a little clock skew);
4. its `decision_id` has not been accepted before (each allowed decision is carried out once).

Anything else is answered with 401 and does nothing (`test_agent_calling_the_tool_directly_is_refused`,
`test_forwarded_call_cannot_be_replayed_altered_or_redirected`). The tool gets the gateway's public
key from an administrator (`GET /gateway/key`), never by fetching it over an unauthenticated channel.

## Failing closed

If anything inside the gateway fails (the database is unreachable, a stored policy is corrupt, an
unexpected error), the answer is **503 with `The gateway could not reach a decision; failing closed
(deny)`**, and nothing is recorded as allowed. Agents must treat any answer other than an
explicit `allow` as a denial; `ensure_allowed` does this for them (it raises on 503 too).
A database failure before the gateway is reached, while the request is being authenticated, also
answers 503 (`The database could not complete the request; ...`), never a bare 500.

## The decision log

Every answer to `POST /gateway/authorize` and `POST /gateway/execute` is stored with the agent, the
key that signed the request, the tool, action, resource, decision, reasons, matched rules,
delegation, policy version and the request's context (session, task, sensitivity), how the gateway
was used (`mode`) and, for executed calls, the status the tool answered with. The
answer is built from that record before it is stored and nothing is read back afterwards, so the
agent is always told exactly what the log says (a failure after storing it can never turn a logged
`allow` into a 503).
Administrators read it with `GET /gateway/decisions` (newest first, filterable by agent, decision,
session and mode). This is the trail the audit module (M11) will make tamper-evident and the activity
module (M9) will make searchable.

Administrators can also ask what the gateway *would* decide for any agent, now or at another moment,
with `POST /gateway/simulate`. Simulations are not recorded. For another moment, the delegations
(including whether they had been revoked by then) and the policy version in force then are used; the agent's status, its tools and their trust are
taken as they are now, because they keep no history yet (the audit log, M11, will provide it).

## Endpoints

Full details in the [API reference](../api-reference.md#gateway-m5).

| Endpoint | Caller | Purpose |
|---|---|---|
| `POST /gateway/authorize` | agent (signed) | ask before acting; the decision is recorded |
| `POST /gateway/execute` | agent (signed) | have the gateway decide and, if allowed, call the tool |
| `GET /gateway/key` | admin | the public key tools verify forwarded calls with |
| `POST /gateway/simulate` | admin | dry run for any agent and moment |
| `GET /gateway/decisions` | admin | the decision log |

## Using M5 from other modules

`decide(db, agent, tool, action, resource, at=None)` in `app/gateway.py` returns a `GatewayResult`
(decision, reasons, matched rules, delegation ID, policy version) and never records anything; the
router records and fails closed. The risk engine (M7) will become one more input to the "most
restrictive" step, and the approval workflow (M8) will act on REQUIRE APPROVAL decisions by their ID.

## Design decisions

| Decision | Why |
|---|---|
| A decision service that agents call before acting | Works with any tool, any protocol and any agent framework; the SDK makes it one call. |
| Plus an enforcing proxy for HTTP tools | Closes the gap a decision service leaves: a tool that verifies the gateway's signature cannot be called around it. |
| The gateway signs forwarded calls with its own Ed25519 key | Tools need only a public key, no shared secret; the same primitive as agent identity (M2). |
| Session and task recorded, never trusted | Context for reviewers without giving agents a way to talk themselves into authority. |
| Fixed check order, first failure ends it | Deterministic, cheap, and the explanation names the real reason. |
| Most restrictive of trust and policy wins | No single check can relax another. |
| Every decision recorded before it is returned | An allowed action always has a record; if recording fails, the answer is a denial. |
| 503 on any internal error | Fail closed: an unknown state never becomes an ALLOW. |

## Limitations and future work

- **Enforcement depends on the tool.** Through `/gateway/execute`, a tool that verifies the gateway's
  signature cannot be called around the gateway. Tools that do not verify it, tools not reachable
  over HTTP (e.g. MCP servers over stdio) and calls made through `/gateway/authorize` remain
  cooperative: the agent must ask and obey. Proxying MCP traffic itself is future work
  (see [security.md](../security.md#residual-risks)).
- The proxy makes one HTTP call per action; streaming answers and long-running tool calls (over
  10 s) are not supported.
- REQUIRE APPROVAL has no workflow yet (M8): it currently means "do not proceed".
- The decision log is a normal table; it becomes tamper-evident with M11.
