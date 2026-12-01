"""Who is administering, and what they changed (the admin action log; see audit.py)."""
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from ..admin_auth import ACTOR_REGEX
from ..database import get_db
from ..models import AdminAction
from ..schemas import AdminActionResponse, AdminWhoami, error_responses
from .common import ADMIN, ADMIN_ERRORS, AdminActor

router = APIRouter(prefix="/admin", tags=["admin"])


@router.get("/whoami", response_model=AdminWhoami, dependencies=ADMIN, responses=error_responses(*ADMIN_ERRORS))
def admin_whoami(actor: AdminActor):
    """The administrator the token belongs to: the name recorded for their changes."""
    return AdminWhoami(actor=actor)


@router.get("/actions", response_model=list[AdminActionResponse], dependencies=ADMIN,
            responses=error_responses(*ADMIN_ERRORS))
def list_admin_actions(
    actor: Annotated[str | None, Query(pattern=ACTOR_REGEX)] = None,
    action: Annotated[str | None, Query(max_length=64, pattern=r"^[a-z]+\.[a-z_]+$")] = None,
    target_id: Annotated[str | None, Query(min_length=1, max_length=256, pattern=r"^[A-Za-z0-9._:-]+$")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
    db: Session = Depends(get_db),
):
    """Changes made through the control plane, newest first: who made each one, when, and what
    exactly changed. Filter by `actor`, `action` (e.g. `agent.approve`) or `target_id` (an agent,
    key, delegation, tool name or policy version)."""
    query = db.query(AdminAction)
    if actor:
        query = query.filter(AdminAction.actor == actor)
    if action:
        query = query.filter(AdminAction.action == action)
    if target_id:
        query = query.filter(AdminAction.target_id == target_id)
    return query.order_by(AdminAction.at.desc(), AdminAction.id).limit(limit).all()
