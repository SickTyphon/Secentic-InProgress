"""The admin action log: who changed what in the control plane, and when.

Every endpoint that changes something calls `record_admin_action` before it commits, so the entry
and the change are stored in the same transaction: a change is never stored without its entry,
and an entry never describes a change that was rolled back. Reads, dry runs and simulations are
not changes and are not recorded. Agents' own requests are recorded elsewhere (the gateway's
decision log, M5).

The log is an ordinary table for now; the audit module (M11, FYP-II) will make it tamper-evident.
"""
import uuid

from fastapi.encoders import jsonable_encoder
from sqlalchemy.orm import Session

from .models import AdminAction, utcnow


def record_admin_action(db: Session, actor: str, action: str, target_type: str, target_id: str, **details) -> None:
    """Add the entry to the session; the caller's commit stores it together with the change."""
    db.add(AdminAction(id=str(uuid.uuid4()), actor=actor, action=action, target_type=target_type,
                       target_id=str(target_id), details=jsonable_encoder(details), at=utcnow()))
