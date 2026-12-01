import logging
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from .. import forwarding
from ..database import get_db
from ..gateway import FAIL_CLOSED_REASON, GatewayResult, decide
from ..identity import SIGNED_REQUEST, AgentPrincipal, authenticate_agent
from ..models import Decision, GatewayDecision, GatewayMode, utcnow
from ..schemas import (
    SESSION_ID_REGEX, UUID_PATTERN, ActionRequest, DecisionResponse, ExecuteRequest, ExecutionResponse, GatewayKeyResponse,
    SimulationRequest, error_responses,
)
from .common import ADMIN, ADMIN_ERRORS, get_agent_or_404

router = APIRouter(prefix="/gateway", tags=["gateway"])
logger = logging.getLogger("secentic.gateway")


def _decide_and_record(db: Session, principal: AgentPrincipal, payload: ActionRequest,
                       mode: GatewayMode) -> tuple[GatewayResult, DecisionResponse]:
    """Decide and record the decision; 503 (a denial) if either fails."""
    try:
        result = decide(db, principal.agent, payload.tool, payload.action, payload.resource)
        record = GatewayDecision(
            id=str(uuid.uuid4()),
            decided_at=utcnow(),
            agent_id=principal.agent.id,
            key_id=principal.key.key_id,
            tool=payload.tool,
            action=payload.action,
            resource=payload.resource,
            decision=result.decision,
            reasons=result.reasons,
            matched_rules=result.matched_rules,
            delegation_id=result.delegation_id,
            policy_version=result.policy_version,
            session_id=payload.session_id,
            task=payload.task,
            sensitivity=result.sensitivity,
            mode=mode,
            tool_status=None,
        )
        # The answer is built from the record before it is stored: once the commit succeeds, the
        # agent is told exactly what the decision log says, and nothing is read back afterwards
        # (a failure there would deny an action the log shows as allowed).
        answer = DecisionResponse.model_validate(record)
        db.add(record)
        db.commit()
    except Exception:  # anything unexpected: no decision can be trusted, so deny
        db.rollback()
        logger.exception("Gateway could not decide; failing closed")
        raise HTTPException(status_code=503, detail=FAIL_CLOSED_REASON) from None
    return result, answer


@router.post("/authorize", response_model=DecisionResponse, responses=error_responses(401, 403, 400, 413, 503),
             openapi_extra=SIGNED_REQUEST)
def authorize(payload: ActionRequest, principal: AgentPrincipal = Depends(authenticate_agent), db: Session = Depends(get_db)):
    """Ask before acting: may the calling agent use this tool to perform this action on this
    resource? Proceed only on `allow`. Every decision is recorded, with the optional `session_id`
    and `task` the agent sends. If the gateway cannot decide it answers 503, which the agent must
    treat as a denial (fail closed)."""
    return _decide_and_record(db, principal, payload, GatewayMode.authorize)[1]


@router.post("/execute", response_model=ExecutionResponse, responses=error_responses(401, 403, 400, 409, 413, 502, 503),
             openapi_extra=SIGNED_REQUEST)
def execute(payload: ExecuteRequest, principal: AgentPrincipal = Depends(authenticate_agent), db: Session = Depends(get_db)):
    """Have the gateway carry out the action: it decides exactly as /authorize does, records the
    decision, and only on `allow` calls the tool itself, signed with the gateway's key, and returns
    the tool's answer as `result`. Tools that accept only gateway-signed calls cannot be reached
    any other way. Any other decision is returned with `result` null, and the tool is not called."""
    try:
        signer = forwarding.gateway_signer()
    except forwarding.ForwardingDisabled as exc:  # checked before deciding: nothing is recorded
        raise HTTPException(status_code=503, detail=f"Forwarding through the gateway is disabled: {exc}") from None
    result, answer = _decide_and_record(db, principal, payload, GatewayMode.execute)
    if result.decision != Decision.allow:
        return ExecutionResponse(decision=answer)
    if not forwarding.is_http_url(result.endpoint):
        raise HTTPException(status_code=409, detail=f"Tool '{payload.tool}' cannot be called through the gateway: "
                                                    "its endpoint is not an http(s) URL")

    agent = principal.agent
    body, headers = forwarding.signed_call(signer, {
        "decision_id": answer.id, "agent_id": agent.id, "agent": agent.name, "environment": agent.environment,
        "delegation_id": result.delegation_id, "tool": payload.tool, "action": payload.action,
        "resource": payload.resource, "sensitivity": result.sensitivity.value, "session_id": payload.session_id,
        "task": payload.task, "arguments": payload.arguments,
    })
    try:
        tool_answer = forwarding.forward(result.endpoint, body, headers)
    except forwarding.ToolCallFailed as exc:
        raise HTTPException(status_code=502, detail=exc.detail) from None

    # The tool has acted, so its answer is returned even if noting the status in the log fails.
    answer.tool_status = tool_answer.status
    try:
        db.query(GatewayDecision).filter(GatewayDecision.id == answer.id).update(
            {GatewayDecision.tool_status: tool_answer.status}, synchronize_session=False)
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("Could not record the tool's status for decision %s", answer.id)
    return ExecutionResponse(decision=answer, result=tool_answer.result)


@router.get("/key", response_model=GatewayKeyResponse, dependencies=ADMIN, responses=error_responses(*ADMIN_ERRORS))
def gateway_key():
    """The public key tools use to verify calls the gateway forwards (`/gateway/execute`). Give it
    to the tool's operator; a tool must never fetch it over an unauthenticated channel."""
    try:
        signer = forwarding.gateway_signer()
    except forwarding.ForwardingDisabled as exc:
        raise HTTPException(status_code=503, detail=f"Forwarding through the gateway is disabled: {exc}") from None
    return GatewayKeyResponse(algorithm="ed25519", public_key=signer.public_key, key_id=signer.key_id)


@router.post("/simulate", response_model=DecisionResponse, dependencies=ADMIN,
             responses=error_responses(*ADMIN_ERRORS, 404, 400, 413))
def simulate(payload: SimulationRequest, db: Session = Depends(get_db)):
    """Dry run for administrators: the decision the gateway would make for this agent, now or at
    `at`. With `at`, the delegations and the policy version in force at that moment are used; the
    agent's status, its tools and their trust are taken as they are now (they keep no history yet).
    Nothing is recorded and nothing is executed."""
    agent = get_agent_or_404(db, payload.agent_id)
    at = payload.at or utcnow()
    try:
        result = decide(db, agent, payload.tool, payload.action, payload.resource, at)
    except Exception:
        logger.exception("Gateway simulation could not decide")
        raise HTTPException(status_code=503, detail=FAIL_CLOSED_REASON) from None
    return DecisionResponse(
        id=None, agent_id=agent.id, tool=payload.tool, action=payload.action, resource=payload.resource,
        decision=result.decision, reasons=result.reasons, matched_rules=result.matched_rules,
        delegation_id=result.delegation_id, policy_version=result.policy_version, decided_at=at,
        session_id=payload.session_id, task=payload.task, sensitivity=result.sensitivity, mode=None,
    )


@router.get("/decisions", response_model=list[DecisionResponse], dependencies=ADMIN,
            responses=error_responses(*ADMIN_ERRORS))
def list_decisions(
    agent_id: Annotated[str | None, Query(pattern=UUID_PATTERN)] = None,
    decision: Decision | None = None,
    session_id: Annotated[str | None, Query(pattern=SESSION_ID_REGEX)] = None,
    mode: GatewayMode | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
    db: Session = Depends(get_db),
):
    """Recorded gateway decisions, newest first. With `session_id`, one session's requests: what the
    agent attempted, in order, and what was decided."""
    query = db.query(GatewayDecision)
    if agent_id:
        query = query.filter(GatewayDecision.agent_id == agent_id)
    if decision:
        query = query.filter(GatewayDecision.decision == decision)
    if session_id:
        query = query.filter(GatewayDecision.session_id == session_id)
    if mode:
        query = query.filter(GatewayDecision.mode == mode)
    return query.order_by(GatewayDecision.decided_at.desc(), GatewayDecision.id).limit(limit).all()
