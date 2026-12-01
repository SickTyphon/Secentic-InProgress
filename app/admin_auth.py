"""Control-plane (human administrator) authentication.

Admins authenticate with a bearer token. Agents never do: they prove who they are with
signed requests (see identity.py), so agent identity stays separate from human identity.

Each token names the person using it, so every administrative change is recorded with its actor
(the admin action log, audit.py):

  SECENTIC_ADMIN_TOKENS=ali:<token>,sara:<token>   one token per administrator
  SECENTIC_ADMIN_TOKEN=<token>                     a single shared token; its actor is "admin"

Either or both may be set. Static tokens are an MVP stand-in for SSO/OIDC, which is out of scope
for the FYP. Anything malformed disables admin access altogether (fail closed).
"""
import functools
import hmac
import os
import re

from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

MIN_TOKEN_LENGTH = 16
SHARED_TOKEN_ACTOR = "admin"
ACTOR_REGEX = r"^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$"
_ACTOR = re.compile(ACTOR_REGEX)

bearer = HTTPBearer(auto_error=False)


class AdminConfigError(ValueError):
    """The admin tokens are missing or malformed; the message says how to fix it (no token in it)."""


@functools.lru_cache(maxsize=8)
def parse_admin_tokens(shared: str, named: str) -> tuple[tuple[str, bytes], ...]:
    """(actor, token) pairs from the two settings. Raises AdminConfigError, never naming a token."""
    tokens: list[tuple[str, bytes]] = []
    if shared:
        tokens.append((SHARED_TOKEN_ACTOR, shared.encode()))
    for number, entry in enumerate((e.strip() for e in named.split(",")) if named.strip() else (), start=1):
        actor, separator, token = entry.partition(":")
        if not separator or not _ACTOR.fullmatch(actor):
            raise AdminConfigError(f"entry {number} of SECENTIC_ADMIN_TOKENS must be name:token, the name 1-64 "
                                   "letters, digits, '.', '_', '@' or '-'")
        tokens.append((actor, token.encode()))
    if not tokens:
        raise AdminConfigError(f"set SECENTIC_ADMIN_TOKENS (name:token,...) or SECENTIC_ADMIN_TOKEN to a random "
                               f"value of at least {MIN_TOKEN_LENGTH} characters")
    actors = [actor.casefold() for actor, _ in tokens]
    if len(set(actors)) != len(actors):
        raise AdminConfigError("every administrator needs their own name (SECENTIC_ADMIN_TOKEN's name is 'admin')")
    if len({token for _, token in tokens}) != len(tokens):
        raise AdminConfigError("every administrator needs their own token")
    short = [actor for actor, token in tokens if len(token) < MIN_TOKEN_LENGTH]
    if short:
        # A missing or guessable token (e.g. a copied placeholder) means no admin access.
        raise AdminConfigError(f"the token of {', '.join(short)} is shorter than {MIN_TOKEN_LENGTH} characters")
    return tuple(tokens)


def require_admin(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)) -> str:
    """Authenticate an administrator and return their name (the actor recorded for their changes)."""
    try:
        tokens = parse_admin_tokens(os.getenv("SECENTIC_ADMIN_TOKEN", ""), os.getenv("SECENTIC_ADMIN_TOKENS", ""))
    except AdminConfigError as exc:
        raise HTTPException(status_code=503, detail=f"Admin access is disabled: {exc}") from None
    presented = credentials.credentials.encode() if credentials is not None else b""
    actor = None
    for name, token in tokens:  # every token is compared, so timing does not reveal which one matched
        if hmac.compare_digest(presented, token):
            actor = name
    if actor is None:
        raise HTTPException(status_code=401, detail="Invalid admin token", headers={"WWW-Authenticate": "Bearer"})
    return actor
