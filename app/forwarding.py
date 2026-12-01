"""M5 — The enforcing proxy: the gateway calls the tool on the agent's behalf.

With `POST /gateway/authorize` the agent asks, then calls the tool itself; nothing stops an agent
that skips the question. With `POST /gateway/execute` the gateway makes the call: after an `allow`
it forwards the request to the tool's registered endpoint, signed with the gateway's own Ed25519
key. A tool that accepts only calls carrying a valid gateway signature (`GatewayVerifier` in the
SDK; `examples/demo_tool.py`) cannot be called around the gateway at all: every call it serves was
decided, recorded and allowed first.

A forwarded call is an HTTP POST whose body is the JSON object built by `signed_call` and whose
headers carry the gateway's key ID and its signature over

    SECENTIC-GATEWAY-V1\\n<body bytes>

The body names the tool, so a call cannot be replayed at another tool; carries the decision ID,
which the tool accepts once; and expires CALL_LIFETIME seconds after it was issued.
"""
import base64
import functools
import hashlib
import json
import math
import os
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

CALL_VERSION = "SECENTIC-GATEWAY-V1"
GATEWAY_HEADER_KEY_ID = "X-Secentic-Gateway-Key-Id"
GATEWAY_HEADER_SIGNATURE = "X-Secentic-Gateway-Signature"
CALL_LIFETIME = 60  # seconds a forwarded call stays acceptable to the tool
FORWARD_TIMEOUT = 10.0  # seconds the gateway waits for a tool
MAX_TOOL_RESPONSE_BYTES = 1024 * 1024
MAX_ARGUMENT_DEPTH = 32

TOOL_UNREACHABLE = "The tool did not answer (unreachable or timed out); the call may or may not have been carried out"
TOOL_ANSWER_TOO_LARGE = f"The tool's answer is larger than {MAX_TOOL_RESPONSE_BYTES} bytes"
TOOL_ANSWER_NOT_JSON = "The tool's answer is not JSON"


class ForwardingDisabled(ValueError):
    """The gateway has no usable signing key; the message says how to set one."""


class ToolCallFailed(Exception):
    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


@dataclass(frozen=True)
class GatewaySigner:
    private_key: Ed25519PrivateKey
    public_key: str  # base64 of the raw 32-byte key
    key_id: str  # SHA-256 (hex) of the raw key

    def sign(self, body: bytes) -> str:
        return base64.b64encode(self.private_key.sign(CALL_VERSION.encode() + b"\n" + body)).decode()


@functools.lru_cache(maxsize=4)
def _signer(setting: str) -> GatewaySigner:
    if not setting:
        raise ForwardingDisabled("set SECENTIC_GATEWAY_KEY to the base64 of a random 32-byte Ed25519 private key")
    try:
        seed = base64.b64decode(setting, validate=True)
    except ValueError:
        seed = b""
    if len(seed) != 32:
        raise ForwardingDisabled("SECENTIC_GATEWAY_KEY must be the base64 of exactly 32 random bytes")
    private_key = Ed25519PrivateKey.from_private_bytes(seed)
    raw = private_key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return GatewaySigner(private_key, base64.b64encode(raw).decode(), hashlib.sha256(raw).hexdigest())


def gateway_signer() -> GatewaySigner:
    """The gateway's signing key, from SECENTIC_GATEWAY_KEY. Raises ForwardingDisabled (fail closed)."""
    return _signer(os.getenv("SECENTIC_GATEWAY_KEY", "").strip())


def check_arguments(arguments: dict) -> dict:
    """Refuse arguments the gateway could not forward as standard JSON: NaN or Infinity (which
    Python's JSON parser accepts), or nesting deeper than MAX_ARGUMENT_DEPTH. Iterative, so deep
    input cannot exhaust the stack."""
    pending: list[tuple[Any, int]] = [(arguments, 1)]
    while pending:
        value, depth = pending.pop()
        if isinstance(value, float) and not math.isfinite(value):
            raise ValueError("arguments must not contain NaN or Infinity")
        if isinstance(value, (dict, list)):
            if depth > MAX_ARGUMENT_DEPTH:
                raise ValueError(f"arguments must not be nested more than {MAX_ARGUMENT_DEPTH} levels deep")
            children = value.values() if isinstance(value, dict) else value
            pending.extend((child, depth + 1) for child in children)
    return arguments


def is_http_url(endpoint: str | None) -> bool:
    if not endpoint:
        return False
    try:
        parts = urlsplit(endpoint)
    except ValueError:
        return False
    return parts.scheme in ("http", "https") and bool(parts.hostname)


def signed_call(signer: GatewaySigner, call: dict, now: float | None = None) -> tuple[bytes, dict[str, str]]:
    """The body and headers of a forwarded call. `call` holds what the tool needs (decision, agent,
    tool, action, resource, arguments, context); the version and validity window are added here."""
    issued_at = int(time.time() if now is None else now)
    call = {"version": CALL_VERSION, **call, "issued_at": issued_at, "expires_at": issued_at + CALL_LIFETIME}
    body = json.dumps(call, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    headers = {
        "Content-Type": "application/json",
        GATEWAY_HEADER_KEY_ID: signer.key_id,
        GATEWAY_HEADER_SIGNATURE: signer.sign(body),
    }
    return body, headers


def tool_client() -> httpx.Client:
    """The HTTP client for calls to tools: a short timeout, no redirects (a tool must not send the
    gateway's signed call on to somewhere else), and no proxies from the environment."""
    return httpx.Client(timeout=FORWARD_TIMEOUT, follow_redirects=False, trust_env=False)


@dataclass
class ToolAnswer:
    status: int
    result: Any


def _no_constants(name: str):
    raise ValueError(f"{name} is not JSON")


def forward(endpoint: str, body: bytes, headers: dict[str, str]) -> ToolAnswer:
    """POST the signed call to the tool and read its JSON answer, at most MAX_TOOL_RESPONSE_BYTES.
    Raises ToolCallFailed with the reason."""
    try:
        with tool_client() as http, http.stream("POST", endpoint, content=body, headers=headers) as response:
            received = bytearray()
            for chunk in response.iter_bytes():
                received += chunk
                if len(received) > MAX_TOOL_RESPONSE_BYTES:
                    raise ToolCallFailed(TOOL_ANSWER_TOO_LARGE)
            status = response.status_code
    except httpx.HTTPError:
        raise ToolCallFailed(TOOL_UNREACHABLE) from None
    if not received:
        return ToolAnswer(status, None)
    try:
        return ToolAnswer(status, json.loads(received, parse_constant=_no_constants))
    except ValueError:  # not UTF-8, not JSON, or NaN / Infinity (which no JSON response can carry)
        raise ToolCallFailed(TOOL_ANSWER_NOT_JSON) from None
