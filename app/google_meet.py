"""Google Meet connection. PAUSED: classes use links faculty paste in (see meeting_links.py).

One connected Openclass account could create meeting spaces, but nothing calls this now.

The saved Google token is encrypted with GOOGLE_TOKEN_KEY, so a copy of the
database is not enough to use the account.
"""

import json
import logging
from typing import Optional

from cryptography.fernet import Fernet, InvalidToken
from google.auth.exceptions import GoogleAuthError, RefreshError, TransportError
from google.auth.transport.requests import AuthorizedSession, Request
from google.oauth2.credentials import Credentials

from .config import GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_TOKEN_KEY
from .db import connect, now

logger = logging.getLogger("openclass.google_meet")

MEET_CREATE_URL = "https://meet.googleapis.com/v2/spaces"
MEET_SCOPE = "https://www.googleapis.com/auth/meetings.space.created"
TOKEN_URI = "https://oauth2.googleapis.com/token"
ENCRYPTED_PREFIX = "enc:v1:"

NOT_CONNECTED = "Google Meet isn't connected yet, so no Meet link was created."
RECONNECT = "The Google Meet connection has expired. An Openclass admin needs to connect it again."


class MeetUnavailable(Exception):
    """No real Meet link could be created. The message is safe to show to users."""


def _cipher() -> Optional[Fernet]:
    try:
        return Fernet(GOOGLE_TOKEN_KEY.encode()) if GOOGLE_TOKEN_KEY else None
    except ValueError:
        logger.error("GOOGLE_TOKEN_KEY is not a valid key.")
        return None


def missing_settings() -> list[str]:
    """Names (never values) of settings still needed before Google can be connected."""
    missing = []
    if not GOOGLE_OAUTH_CLIENT_ID:
        missing.append("GOOGLE_OAUTH_CLIENT_ID")
    if not GOOGLE_OAUTH_CLIENT_SECRET:
        missing.append("GOOGLE_OAUTH_CLIENT_SECRET")
    if _cipher() is None:
        missing.append("GOOGLE_TOKEN_KEY")
    return missing


def save_refresh_token(refresh_token: str) -> None:
    cipher = _cipher()
    if cipher is None:
        raise MeetUnavailable("GOOGLE_TOKEN_KEY is not set.")
    value = ENCRYPTED_PREFIX + cipher.encrypt(json.dumps({"refresh_token": refresh_token}).encode()).decode()
    with connect() as db:
        db.execute(
            """INSERT INTO google_credentials(id, credentials_json, updated_at) VALUES(1, ?, ?)
               ON CONFLICT(id) DO UPDATE SET credentials_json=excluded.credentials_json, updated_at=excluded.updated_at""",
            (value, now()),
        )


def load_credentials() -> Optional[Credentials]:
    """The connected account, or None. Unencrypted rows from older versions are ignored."""
    cipher = _cipher()
    if cipher is None or missing_settings():
        return None
    with connect() as db:
        row = db.execute("SELECT credentials_json FROM google_credentials WHERE id = 1").fetchone()
    value = row["credentials_json"] if row else ""
    if not value.startswith(ENCRYPTED_PREFIX):
        return None
    try:
        saved = json.loads(cipher.decrypt(value[len(ENCRYPTED_PREFIX):].encode()))
    except InvalidToken:
        logger.error("The saved Google token does not match GOOGLE_TOKEN_KEY.")
        return None
    return Credentials(
        token=None,
        refresh_token=saved["refresh_token"],
        token_uri=TOKEN_URI,
        client_id=GOOGLE_OAUTH_CLIENT_ID,
        client_secret=GOOGLE_OAUTH_CLIENT_SECRET,
        scopes=[MEET_SCOPE],
    )


def connection_state() -> str:
    """not_ready | not_connected | connected | reconnect | unknown"""
    if missing_settings():
        return "not_ready"
    credentials = load_credentials()
    if credentials is None:
        return "not_connected"
    try:
        credentials.refresh(Request())
        return "connected"
    except RefreshError:
        return "reconnect"
    except GoogleAuthError:
        return "unknown"


def create_meeting_space() -> dict:
    """Create a real Meet space, or raise MeetUnavailable. Never invents a link."""
    credentials = load_credentials()
    if credentials is None:
        raise MeetUnavailable(NOT_CONNECTED)
    # TRUSTED: people outside the account's organization must ask to join.
    config = {"accessType": "TRUSTED", "entryPointAccess": "ALL"}
    try:
        response = AuthorizedSession(credentials).post(MEET_CREATE_URL, json={"config": config}, timeout=15)
        data = response.json() if response.status_code in (200, 201) else {}
    except RefreshError as exc:
        raise MeetUnavailable(RECONNECT) from exc
    except (TransportError, OSError, ValueError) as exc:
        logger.warning("Google Meet request failed: %s", type(exc).__name__)
        raise MeetUnavailable("Google Meet didn't respond. Please try again.") from exc
    if not data.get("name") or not data.get("meetingUri"):
        logger.warning("Google Meet refused to create a space: HTTP %s", response.status_code)
        raise MeetUnavailable("Google Meet couldn't create a link. Please try again.")
    return {"space_id": data["name"], "meeting_url": data["meetingUri"]}
