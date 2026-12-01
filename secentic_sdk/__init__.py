"""Secentic Python SDK — gives an AI agent an Ed25519 identity and signs its requests.

    key = AgentKey.generate()                    # persist key.to_pem() somewhere safe
    client = SecenticClient("http://localhost:8000", key)
    client.register("billing-bot", environment="prod", owner="ali")
    # ...an administrator approves the agent...
    client.whoami()
    client.ensure_allowed("crm", "read", "crm:accounts/42")   # ask the gateway before acting
    client.execute("crm", "read", "crm:accounts/42")          # or let the gateway call the tool
    new_key = AgentKey.generate()                # persist new_key.to_pem() first, then:
    client.rotate_key(new_key)

Tools that should only ever be called through the gateway check each call with GatewayVerifier:

    verifier = GatewayVerifier(gateway_public_key, tool="crm")
    call = verifier.verify(request_headers, request_body)    # raises InvalidGatewayCall

Each request is signed over the canonical string below (it must match app/crypto.py):

    SECENTIC-V1\\n<METHOD>\\n<path>\\n<query>\\n<key id>\\n<unix timestamp>\\n<nonce>\\n<sha256 hex of body>
"""
import base64
import hashlib
import json
import secrets
import threading
import time
from collections.abc import Mapping

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

SIGNATURE_VERSION = "SECENTIC-V1"
# Calls the gateway forwards to tools (must match app/forwarding.py).
GATEWAY_CALL_VERSION = "SECENTIC-GATEWAY-V1"
GATEWAY_HEADER_KEY_ID = "X-Secentic-Gateway-Key-Id"
GATEWAY_HEADER_SIGNATURE = "X-Secentic-Gateway-Signature"


class AgentKey:
    """An agent's Ed25519 key pair. The private key never leaves the agent."""

    def __init__(self, private_key: Ed25519PrivateKey):
        self._private_key = private_key
        raw = private_key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        self.public_key = base64.b64encode(raw).decode()
        self.key_id = hashlib.sha256(raw).hexdigest()

    @classmethod
    def generate(cls) -> "AgentKey":
        return cls(Ed25519PrivateKey.generate())

    @classmethod
    def from_pem(cls, pem: bytes) -> "AgentKey":
        private_key = serialization.load_pem_private_key(pem, password=None)
        if not isinstance(private_key, Ed25519PrivateKey):
            raise TypeError("Secentic agent keys must be Ed25519")
        return cls(private_key)

    def to_pem(self) -> bytes:
        return self._private_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )

    def sign(self, message: bytes) -> str:
        return base64.b64encode(self._private_key.sign(message)).decode()


def canonical_request(method: str, path: str, query: str, key_id: str, timestamp: str, nonce: str, body: bytes) -> bytes:
    return "\n".join([
        SIGNATURE_VERSION,
        method.upper(),
        path,
        query,
        key_id,
        timestamp,
        nonce,
        hashlib.sha256(body).hexdigest(),
    ]).encode()


def sign_request(
    key: AgentKey,
    method: str,
    path: str,
    query: str = "",
    body: bytes = b"",
    timestamp: int | None = None,
    nonce: str | None = None,
) -> tuple[dict[str, str], bytes]:
    """Returns the signature headers and the canonical message that was signed."""
    timestamp = str(int(time.time()) if timestamp is None else timestamp)
    nonce = nonce or secrets.token_urlsafe(24)
    message = canonical_request(method, path, query, key.key_id, timestamp, nonce, body)
    headers = {
        "X-Secentic-Key-Id": key.key_id,
        "X-Secentic-Timestamp": timestamp,
        "X-Secentic-Nonce": nonce,
        "X-Secentic-Signature": key.sign(message),
    }
    return headers, message


class RotationInterrupted(Exception):
    """A key rotation got no definite answer, so it may or may not have been applied."""

    def __init__(self, new_key: AgentKey):
        super().__init__("Key rotation outcome unknown; keep both keys until whoami shows which one is active")
        self.new_key = new_key


class ActionNotAllowed(Exception):
    """The gateway did not allow the action (deny or require_approval). `decision` has the reasons."""

    def __init__(self, decision: dict):
        super().__init__(f"{decision['decision']}: " + "; ".join(decision["reasons"]))
        self.decision = decision


class ToolCallFailed(Exception):
    """The gateway allowed the action and called the tool, but the tool answered with an error
    status. `status` is the tool's HTTP status, `result` its answer, `decision` the gateway's."""

    def __init__(self, status: int, result, decision: dict):
        super().__init__(f"The tool answered HTTP {status}: {result}")
        self.status, self.result, self.decision = status, result, decision


def _detail(response: httpx.Response) -> str | None:
    try:
        return response.json().get("detail")
    except ValueError:
        return None


class SecenticClient:
    """`session_id`, if given, is sent with every gateway request, so the decision log groups this
    run's actions together; `new_session()` starts another."""

    def __init__(self, base_url: str, key: AgentKey, http: httpx.Client | None = None, session_id: str | None = None):
        self.key = key
        self.http = http or httpx.Client(base_url=base_url)
        self.session_id = session_id

    def new_session(self) -> str:
        """Start a new session: later gateway requests carry this new random session ID."""
        self.session_id = "s-" + secrets.token_hex(12)
        return self.session_id

    def _action(self, tool: str, action: str, resource: str, task: str | None, session_id: str | None) -> dict:
        body = {"tool": tool, "action": action, "resource": resource}
        session_id = session_id or self.session_id
        if session_id:
            body["session_id"] = session_id
        if task:
            body["task"] = task
        return body

    def request(
        self,
        method: str,
        path: str,
        json_body: dict | None = None,
        params: dict | None = None,
        proof_key: AgentKey | None = None,
    ) -> httpx.Response:
        """Send a signed request. `proof_key` additionally signs it with a second key."""
        body = b"" if json_body is None else json.dumps(json_body).encode()
        request = self.http.build_request(
            method,
            path,
            params=params,
            content=body or None,
            headers={"Content-Type": "application/json"} if body else None,
        )
        # Sign the path as the server routes it (percent-decoded, a trailing slash ignored) and the
        # query exactly as it goes over the wire.
        path = request.url.path
        if len(path) > 1 and path.endswith("/"):
            path = path[:-1]
        headers, message = sign_request(self.key, method, path, request.url.query.decode(), body)
        if proof_key is not None:
            headers["X-Secentic-Proof"] = proof_key.sign(message)
        request.headers.update(headers)
        return self.http.send(request)

    def register(self, name: str, environment: str = "development", owner: str | None = None) -> dict:
        body = {"name": name, "environment": environment, "owner": owner, "public_key": self.key.public_key}
        response = self.request("POST", "/agents/register", body, params={"source": "sdk"})
        response.raise_for_status()
        return response.json()

    def whoami(self) -> dict:
        response = self.request("GET", "/identity/whoami")
        response.raise_for_status()
        return response.json()

    def tools(self) -> list[dict]:
        """The tools this agent may use (M4)."""
        response = self.request("GET", "/identity/tools")
        response.raise_for_status()
        return response.json()

    def authorize(self, tool: str, action: str, resource: str, task: str | None = None,
                  session_id: str | None = None) -> dict:
        """Ask the gateway (M5) whether this agent may use `tool` to perform `action` on `resource`.
        `task` (what the agent is working on) and the session are recorded with the decision.
        Returns the recorded decision. Raises httpx.HTTPStatusError if the gateway cannot decide
        (503): treat that as a denial."""
        response = self.request("POST", "/gateway/authorize", self._action(tool, action, resource, task, session_id))
        response.raise_for_status()
        return response.json()

    def ensure_allowed(self, tool: str, action: str, resource: str, task: str | None = None,
                       session_id: str | None = None) -> dict:
        """Like authorize(), but raises ActionNotAllowed unless the decision is allow. Call it right
        before performing the action, and perform the action only if it returns."""
        decision = self.authorize(tool, action, resource, task, session_id)
        if decision["decision"] != "allow":
            raise ActionNotAllowed(decision)
        return decision

    def execute(self, tool: str, action: str, resource: str, arguments: dict | None = None, task: str | None = None,
                session_id: str | None = None):
        """Have the gateway carry out the action: it decides, and only if the action is allowed calls
        the tool itself with `arguments`. Returns the tool's answer. Raises ActionNotAllowed unless
        allowed (the tool was not called), ToolCallFailed if the tool answered with an error status
        (4xx or 5xx), and httpx.HTTPStatusError if the gateway cannot decide (503) or the tool could
        not be reached (502)."""
        body = self._action(tool, action, resource, task, session_id) | {"arguments": arguments or {}}
        response = self.request("POST", "/gateway/execute", body)
        response.raise_for_status()
        answer = response.json()
        if answer["decision"]["decision"] != "allow":
            raise ActionNotAllowed(answer["decision"])
        status = answer["decision"]["tool_status"]
        if status is not None and status >= 400:
            raise ToolCallFailed(status, answer["result"], answer["decision"])
        return answer["result"]

    def delegations(self) -> list[dict]:
        """The authority delegated to this agent that is in force now (M3)."""
        response = self.request("GET", "/identity/delegations")
        response.raise_for_status()
        return response.json()

    def rotate_key(self, new_key: AgentKey | None = None) -> AgentKey:
        """Enrol a new key and switch to it; the old key stops working.

        Safest is to generate and persist `new_key` yourself before calling. If no definite
        answer arrives (connection lost, 5xx), or the server says the current key was already
        rotated (a retry of a rotation whose answer was lost), RotationInterrupted carries the new
        key: the rotation may have been applied, so keep both keys until whoami shows which one works.
        """
        new_key = new_key or AgentKey.generate()
        try:
            response = self.request("POST", "/identity/rotate", {"public_key": new_key.public_key}, proof_key=new_key)
        except httpx.TransportError as exc:
            raise RotationInterrupted(new_key) from exc
        if response.status_code >= 500 or _detail(response) == "Key has been rotated":
            raise RotationInterrupted(new_key)
        response.raise_for_status()
        self.key = new_key
        return new_key


class InvalidGatewayCall(Exception):
    """A request to a tool that is not a valid, fresh, unused call forwarded by the gateway."""


class GatewayVerifier:
    """For tools that only the gateway may call (`/gateway/execute`). `verify` accepts a request
    only if the gateway signed it, for this tool, recently, and it was not accepted before; it
    returns the call (decision ID, agent, action, resource, arguments, ...). Anything else raises
    InvalidGatewayCall: answer it with 401 and do nothing.

    `gateway_public_key` is the base64 key from `GET /gateway/key`, configured by the tool's
    operator. Thread-safe; decision IDs are remembered until their call has expired."""

    def __init__(self, gateway_public_key: str, tool: str, clock_skew: int = 30):
        raw = base64.b64decode(gateway_public_key, validate=True)
        self._key = Ed25519PublicKey.from_public_bytes(raw)
        self.key_id = hashlib.sha256(raw).hexdigest()
        self.tool = tool
        self.clock_skew = clock_skew
        self._seen: dict[str, float] = {}  # decision ID -> when it may be forgotten
        self._lock = threading.Lock()

    def verify(self, headers: Mapping[str, str], body: bytes, now: float | None = None) -> dict:
        now = time.time() if now is None else now
        lowered = {name.lower(): value for name, value in headers.items()}
        key_id = lowered.get(GATEWAY_HEADER_KEY_ID.lower())
        signature = lowered.get(GATEWAY_HEADER_SIGNATURE.lower())
        if not key_id or not signature:
            raise InvalidGatewayCall("Not a call forwarded by the gateway (no gateway signature)")
        if key_id != self.key_id:
            raise InvalidGatewayCall("Signed by a key other than the gateway's")
        try:
            self._key.verify(base64.b64decode(signature, validate=True), GATEWAY_CALL_VERSION.encode() + b"\n" + body)
        except (InvalidSignature, ValueError):
            raise InvalidGatewayCall("Invalid gateway signature") from None
        call = json.loads(body)
        if not isinstance(call, dict) or call.get("version") != GATEWAY_CALL_VERSION:
            raise InvalidGatewayCall("Unsupported gateway call version")
        if call.get("tool") != self.tool:
            raise InvalidGatewayCall(f"The call is for tool '{call.get('tool')}', not '{self.tool}'")
        issued_at, expires_at, decision_id = call.get("issued_at"), call.get("expires_at"), call.get("decision_id")
        if not isinstance(issued_at, int) or not isinstance(expires_at, int) or not isinstance(decision_id, str):
            raise InvalidGatewayCall("The call has no decision ID or validity window")
        if issued_at > now + self.clock_skew or expires_at < now - self.clock_skew:
            raise InvalidGatewayCall("The call has expired or is not valid yet")
        with self._lock:
            self._seen = {d: until for d, until in self._seen.items() if until >= now}
            if decision_id in self._seen:
                raise InvalidGatewayCall("The call was already used (replayed)")
            self._seen[decision_id] = expires_at + self.clock_skew
        return call
