"""The administrator web console (/ui): three static files, no server-side rendering.

The console only calls the admin API with the token the administrator types in; it has no access
of its own. Agent-controlled text (names, owners, tasks) reaches it through the API, so it is
served with a strict Content-Security-Policy and builds the page with textContent only (see
docs/security.md, T84 and T85).
"""
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse

UI_DIR = Path(__file__).resolve().parent.parent / "ui"

# Everything from this origin only, no inline script or style, no framing, no form posts elsewhere.
CONTENT_SECURITY_POLICY = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
SECURITY_HEADERS = {
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-cache",
}

router = APIRouter(prefix="/ui", include_in_schema=False)


def _file(name: str, media_type: str) -> FileResponse:
    return FileResponse(UI_DIR / name, media_type=media_type, headers=SECURITY_HEADERS)


@router.get("")
def console():
    return _file("index.html", "text/html; charset=utf-8")


@router.get("/app.js")
def console_script():
    return _file("app.js", "text/javascript; charset=utf-8")


@router.get("/app.css")
def console_styles():
    return _file("app.css", "text/css; charset=utf-8")
