"""Class meeting links that faculty paste in: Google Meet, Microsoft Teams or Zoom."""

import re
from typing import Optional
from urllib.parse import urlsplit

GOOGLE_MEET = "Google Meet"
TEAMS = "Microsoft Teams"
ZOOM = "Zoom"

MAX_LENGTH = 2048
NOT_ACCEPTED = (
    "Paste the full https link to a Google Meet, Microsoft Teams or Zoom meeting, "
    "for example https://meet.google.com/abc-defg-hij"
)

# Only pages that join a meeting. Zoom's /s/ links are left out because they start it as the host.
_MEET_PATH = re.compile(r"/([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup/[\w-]+)/?", re.ASCII)
_TEAMS_PATH = re.compile(r"/(l/meetup-join/[\w%:@.+-]+/\d+|meet/\d+)/?", re.ASCII)
_ZOOM_PATH = re.compile(r"/(j/\d+|w/\d+|my/\w[\w.-]*|wc/join/\d+|wc/\d+/join)/?", re.ASCII)

_TEAMS_HOSTS = {"teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft"}


def meeting_service(url: Optional[str]) -> Optional[str]:
    """Which service a link belongs to, or None if it is not an accepted meeting link."""
    url = url or ""
    # Spaces, control characters and backslashes are read differently by browsers than by Python.
    if len(url) > MAX_LENGTH or not re.fullmatch(r"[!-\[\]-~]+", url):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    # Comparing the whole host part also rejects user names and port numbers.
    host = parts.netloc.lower()
    if parts.scheme != "https":
        return None
    if host == "meet.google.com" and _MEET_PATH.fullmatch(parts.path):
        return GOOGLE_MEET
    if host in _TEAMS_HOSTS and _TEAMS_PATH.fullmatch(parts.path):
        return TEAMS
    if re.fullmatch(r"([a-z0-9-]+\.)*zoom\.us", host) and _ZOOM_PATH.fullmatch(parts.path):
        return ZOOM
    return None


def checked_meeting_url(value: Optional[str]) -> Optional[str]:
    """The link ready to save, or None when left empty. Raises ValueError if it is not accepted."""
    url = (value or "").strip()
    if not url:
        return None
    if meeting_service(url) is None:
        raise ValueError(NOT_ACCEPTED)
    return url


def class_for_display(session: dict) -> dict:
    """A class as the app may show it, without the made-up Meet links older versions stored."""
    shown = {key: value for key, value in session.items() if not key.startswith("google_meet_")}
    service = meeting_service(shown.get("meeting_url"))
    shown["meeting_url"] = shown.get("meeting_url") if service else None
    shown["meeting_service"] = service
    return shown
