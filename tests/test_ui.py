"""The administrator console (/ui). Agent-controlled text (names, owners, tasks) is shown there, so
it must never be interpreted as HTML or script."""
import re
from pathlib import Path

import pytest

from app.routers.ui import CONTENT_SECURITY_POLICY

UI = Path(__file__).resolve().parent.parent / "app" / "ui"


@pytest.mark.parametrize("path, media_type", [
    ("/ui", "text/html"), ("/ui/", "text/html"), ("/ui/app.js", "text/javascript"), ("/ui/app.css", "text/css"),
])
def test_ui_is_served_with_a_strict_content_security_policy(client, path, media_type):
    response = client.get(path)
    assert response.status_code == 200 and response.headers["content-type"].startswith(media_type)
    assert response.headers["content-security-policy"] == CONTENT_SECURITY_POLICY
    assert "script-src 'self'" in CONTENT_SECURITY_POLICY and "'unsafe-inline'" not in CONTENT_SECURITY_POLICY
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"


def test_ui_never_renders_html_from_data():
    # A self-registered agent can name itself '<img src=x onerror=...>'. The console builds every
    # element with createElement/textContent; any of these would let such a name run as code.
    script = (UI / "app.js").read_text(encoding="utf-8")
    code = re.sub(r"/\*.*?\*/", "", script, flags=re.S)  # the header comment names them on purpose
    for sink in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function",
                 "javascript:", "setAttribute(\"href\"", "srcdoc"):
        assert sink not in code, f"app/ui/app.js must not use {sink}"


def test_ui_loads_nothing_from_other_origins():
    page = (UI / "index.html").read_text(encoding="utf-8")
    assert re.findall(r'(?:src|href)="([^"]+)"', page) == ["/ui/app.css", "/ui/app.js"]
    assert "<script>" not in page and "style=" not in page  # no inline code: the CSP would block it anyway


def test_ui_is_not_part_of_the_api_schema(client):
    assert not [path for path in client.get("/openapi.json").json()["paths"] if path.startswith("/ui")]
