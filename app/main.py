import hashlib
import html
import json
import logging
import os
import re
import secrets
import shutil
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

from apscheduler.schedulers.background import BackgroundScheduler
from fastapi import (
    BackgroundTasks,
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from google_auth_oauthlib.flow import Flow
from pydantic import BaseModel
import requests
from starlette.middleware.sessions import SessionMiddleware

from .auth import (
    authenticate_user,
    get_current_user,
    require_faculty,
    require_student,
    verify_and_provision_ms_user,
)
from .config import (
    APP_MODE,
    APP_SESSION_SECRET,
    EMAIL_DELIVERY_ALLOWED,
    EMAIL_DELIVERY_ENABLED,
    GOOGLE_ADMIN_EMAILS,
    GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI,
    MEET_CREATION_ALLOWED,
    MS_CLIENT_ID,
    MS_CLIENT_SECRET,
    MS_REDIRECT_URI,
    TEST_RECIPIENT_ALLOWLIST,
    UPLOAD_DIR,
    microsoft_oauth_tenant,
)
from .db import connect, initialize, now
from .email import (
    CATEGORY_ANNOUNCEMENT,
    CATEGORY_TEST,
    PLATFORM_FROM,
    build_email_tags,
    prefix_subject,
    send_platform_email,
)
from .google_meet import (
    MEET_SCOPE,
    TOKEN_URI,
    MeetUnavailable,
    connection_state,
    missing_settings,
    save_refresh_token,
)
from .meeting_links import checked_meeting_url, class_for_display, meeting_service
from .services.assignment import (
    create_assignment_zip_archive,
    save_assignment_reference_file,
    save_student_submission,
)
from .services.notification import NotificationService
from .services.reminders import run_scheduled_email_jobs
from .services.ai_gemini import gather_study_context, gemini_email_draft, gemini_study_answer, get_genai_client
from .services.file_convert import convert_document
from .services.attendance_upload import apply_attendance_rows, fetch_subject_snapshots, parse_attendance_upload
from .services.credentials import (
    ALLOWED_PLATFORMS,
    ALLOWED_UPLOAD_SUFFIX,
    MAX_UPLOAD_BYTES,
    delete_credential,
    disconnect_integration,
    extract_open_graph,
    get_credential_for_student,
    list_credentials,
    list_integrations,
    resolve_student_id,
    save_integration,
    save_local_credential,
    sync_platform,
    upsert_credential,
    validate_integration_token,
)
from .services.platform_notifications import (
    notify_assignment_published,
    notify_class_session_published,
)
from .services.roster import (
    assignment_visible_to_student,
    batches_compatible,
    enrollment_matches_session,
    faculty_match_keys,
    is_all_batches,
    is_generalist_user,
    list_batches_for_subject,
    list_subjects_for_user,
    normalize_batch,
    faculty_for_student,
    list_recipient_students,
    listed_roster_batches,
    note_visible_to_student,
    persist_student_roster,
    preferred_batch_label,
    apply_ingested_student_profile,
    rebuild_faculty_subject_batches,
    roster_status, 
    session_visible_to_user,
    student_enrollments,
    list_student_class_sessions,
    find_ingested_student,
    subjects_compatible,
    normalize_time_label,
    _session_exists,
)
from .timetable_engine import (
    STORE_PATH,
    enrolled_week,
    ingest_master_data,
    ingest_time_table,
    parse_batch_allocation_matrix,
    parse_students_testng,
    parse_time_table_sheet,
    resolve_student,
    roster_people_for_persist, 
    subscriptions_for_user,
    todays_rhythm,
)
from .timetable_parser import parse_batch_allocation, parse_student_roster, parse_timetable


logger = logging.getLogger("openclass.main")
ROOT = Path(__file__).resolve().parents[1]
TIMEZONE = ZoneInfo("Asia/Kolkata")

scheduler = BackgroundScheduler(timezone=TIMEZONE)
app = FastAPI(title="Openclass Platform", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(SessionMiddleware, secret_key=APP_SESSION_SECRET, https_only=False)


def as_dict(item):
    return dict(item) if item else None


def _is_faculty(user: dict) -> bool:
    return str(user.get("role") or "").upper() == "FACULTY"


def _own_student_ids(user: dict) -> set[str]:
    ids = {str(user.get(key) or "") for key in ("id", "roll_no", "roster_id", "student_id")}
    return {value for value in ids if value and value != "None"}


def _require_access(allowed: bool) -> None:
    if not allowed:
        raise HTTPException(status_code=403, detail="You do not have access to this item.")


# Whether real Microsoft Entra ID (Azure AD) credentials are configured
MS_CONFIGURED = bool(MS_CLIENT_ID and MS_CLIENT_SECRET)


def ms_authorization_url(state: str) -> str:
    """Build the Microsoft Entra ID authorization URL for OIDC login."""
    params = {
        "client_id": MS_CLIENT_ID,
        "response_type": "code",
        "redirect_uri": MS_REDIRECT_URI,
        "response_mode": "query",
        "scope": "openid profile email User.Read",
        "state": state,
        "prompt": "select_account",
    }
    tenant = microsoft_oauth_tenant()
    base = f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize"
    return f"{base}?{urllib.parse.urlencode(params)}"


def ms_exchange_code(code: str) -> dict:
    """Exchange MS auth code for tokens. Returns decoded id_token claims dict."""
    import base64
    import requests as req

    tenant = microsoft_oauth_tenant()
    token_url = f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"
    resp = req.post(
        token_url,
        data={
            "grant_type": "authorization_code",
            "client_id": MS_CLIENT_ID,
            "client_secret": MS_CLIENT_SECRET,
            "code": code,
            "redirect_uri": MS_REDIRECT_URI,
        },
        timeout=15,
    )
    resp.raise_for_status()
    token_data = resp.json()

    # Decode id_token payload (second segment, base64url)
    id_token = token_data.get("id_token", "")
    if not id_token:
        raise ValueError("No id_token in Microsoft token response")

    payload_b64 = id_token.split(".")[1]
    # Pad to multiple of 4
    payload_b64 += "=" * (4 - len(payload_b64) % 4)
    claims = json.loads(base64.urlsafe_b64decode(payload_b64).decode())
    return claims



def oauth_flow() -> Flow:
    client = {
        "web": {
            "client_id": GOOGLE_OAUTH_CLIENT_ID,
            "client_secret": GOOGLE_OAUTH_CLIENT_SECRET,
            "auth_uri": "https://accounts.google.com/o/oauth2/auth",
            "token_uri": TOKEN_URI,
            "redirect_uris": [GOOGLE_OAUTH_REDIRECT_URI],
        }
    }
    return Flow.from_client_config(
        client,
        scopes=[MEET_SCOPE],
        redirect_uri=GOOGLE_OAUTH_REDIRECT_URI,
        autogenerate_code_verifier=True,  # PKCE is off unless asked for
    )


def get_batch_student_recipients(batch_id: str) -> list[dict]:
    return list_recipient_students(subject=None, batch_id=batch_id)


def _send_platform_email_to_recipients(
    recipients: list[dict],
    subject: str,
    html_content: str,
    *,
    context: str = "notification",
    category: Optional[str] = None,
    tags: Optional[list] = None,
    headers: Optional[dict] = None,
    expires_at=None,
) -> int:
    """Send Resend platform email to each unique student address."""
    targets = sorted({
        str((row or {}).get("email") or "").strip().lower()
        for row in (recipients or [])
        if str((row or {}).get("email") or "").strip()
    })
    logger.info("send_platform_email target recipients (%s): %s", context, targets)
    print(f"send_platform_email target recipients ({context}): {targets}", flush=True)

    sent = 0
    seen: set[str] = set()
    for row in recipients or []:
        email = str((row or {}).get("email") or "").strip()
        key = email.lower()
        if not email or "@" not in email or key in seen:
            continue
        seen.add(key)
        if send_platform_email(
            email,
            subject,
            html_content,
            category=category,
            tags=tags,
            headers=headers,
            expires_at=expires_at,
        ):
            sent += 1
    return sent


def recipients_for_subject_batch(subject: str, batch_id: Optional[str] = None) -> list[dict]:
    return list_recipient_students(subject=subject, batch_id=batch_id)


def get_notes_student_recipients(subject: str, specialization: Optional[str] = None) -> list[dict]:
    """Students enrolled in a subject/specialization across all batches."""
    return list_recipient_students(subject=subject, batch_id=specialization)


def _meeting_url_or_reject(value: Optional[str]) -> Optional[str]:
    try:
        return checked_meeting_url(value)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


# --- Lifecycle Events ---


@app.on_event("startup")
def startup():
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    initialize()
    try:
        rebuild_faculty_subject_batches()
    except Exception as exc:
        logger.warning("Could not rebuild faculty subject roster: %s", exc)
    try:
        scheduler.start()
        scheduler.add_job(
            run_scheduled_email_jobs,
            "interval",
            seconds=60,
            id="openclass-email-jobs",
            replace_existing=True,
        )
    except Exception as e:
        logger.warning(f"Scheduler startup warning: {e}")


@app.on_event("shutdown")
def shutdown():
    try:
        scheduler.shutdown(wait=False)
    except Exception:
        pass


# --- Authentication & RBAC Routes ---


class LoginRequest(BaseModel):
    email: str
    password: str


class TestEmailRequest(BaseModel):
    email: str
    subject: Optional[str] = "Openclass Resend connectivity test"
    message: Optional[str] = None
    batch_id: Optional[str] = None
    phone: Optional[str] = None
    id_token: Optional[str] = None


@app.post("/api/auth/login")
def login(payload: LoginRequest): 
    """
    Password login. The role comes from the stored account, never from the request.
    """
    if not payload.email or not payload.password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Email and password are required.",
        )
    return authenticate_user(payload.email, payload.password)


@app.get("/api/auth/me")
def current_user_profile(user: dict = Depends(get_current_user)):
    """Return the authenticated user identity and workspace role."""
    return user


# --- Google Meet connection (one Openclass account for the whole app) ---

GOOGLE_ATTEMPT_MINUTES = 10


def _is_google_admin(email: Optional[str]) -> bool:
    return bool(email) and email.strip().lower() in GOOGLE_ADMIN_EMAILS


@app.get("/api/google/status")
def google_status(current_user: dict = Depends(get_current_user)):
    """Only people who may connect the account learn anything about it."""
    if not _is_google_admin(current_user.get("email")):
        return {"can_connect": False}
    return {"can_connect": True, "state": connection_state(), "missing": missing_settings()}


@app.post("/api/google/connect")
def google_connect(request: Request, current_user: dict = Depends(get_current_user)):
    if not _is_google_admin(current_user.get("email")):
        raise HTTPException(403, "You are not allowed to connect the Google account.")
    missing = missing_settings()
    if missing:
        raise HTTPException(400, f"Set these on the server first: {', '.join(missing)}")
    flow = oauth_flow()
    url, state = flow.authorization_url(access_type="offline", prompt="select_account consent")
    expires = (datetime.now(timezone.utc) + timedelta(minutes=GOOGLE_ATTEMPT_MINUTES)).isoformat()
    with connect() as db:
        db.execute("DELETE FROM google_oauth_attempts WHERE expires_at < ? OR email = ?", (now(), current_user["email"]))
        db.execute(
            "INSERT INTO google_oauth_attempts(state_hash, email, code_verifier, expires_at) VALUES(?, ?, ?, ?)",
            (hashlib.sha256(state.encode()).hexdigest(), current_user["email"], flow.code_verifier, expires),
        )
    request.session["google_oauth_state"] = state  # ties the return trip to this browser
    return {"url": url}


@app.get("/auth/google/callback")
def google_callback(
    request: Request,
    state: Optional[str] = None,
    code: Optional[str] = None,
    error: Optional[str] = None,
):
    """Google sends the browser back here. Each attempt works once, for the person who started it."""
    browser_state = request.session.pop("google_oauth_state", None)
    if not state or not browser_state or not secrets.compare_digest(state.encode(), browser_state.encode()):
        return RedirectResponse("/?google=invalid")
    with connect() as db:
        attempt = db.execute(
            "DELETE FROM google_oauth_attempts WHERE state_hash = ? RETURNING email, code_verifier, expires_at",
            (hashlib.sha256(state.encode()).hexdigest(),),
        ).fetchone()
        active = attempt and db.execute(
            "SELECT 1 FROM users WHERE LOWER(email) = LOWER(?) AND active = 1", (attempt["email"],)
        ).fetchone()
    if not attempt or attempt["expires_at"] < now():
        return RedirectResponse("/?google=invalid")
    if not active or not _is_google_admin(attempt["email"]):
        return RedirectResponse("/?google=not_allowed")
    if error or not code:
        return RedirectResponse("/?google=cancelled")
    try:
        flow = oauth_flow()
        flow.fetch_token(code=code, code_verifier=attempt["code_verifier"])
        if not flow.credentials.refresh_token:
            raise ValueError("no refresh token")
        save_refresh_token(flow.credentials.refresh_token)
    except (Exception, Warning) as exc:
        # Log only the kind of failure: the details can contain the token.
        logger.error("Google connection failed: %s", type(exc).__name__)
        return RedirectResponse("/?google=failed")
    logger.info("Google Meet account connected")
    return RedirectResponse("/?google=connected")


# --- Microsoft Entra ID (Azure AD) OIDC Routes ---


@app.get("/auth/microsoft/start")
def microsoft_start(request: Request):
    """
    Initiate real Microsoft Entra ID / Office 365 OIDC login.
    Redirects to Azure AD consent page. Returns 400 if creds are missing.
    """
    if not MS_CONFIGURED:
        raise HTTPException(
            400,
            detail=(
                "Microsoft SSO is not yet configured. "
                "Add MS_CLIENT_ID, MS_CLIENT_SECRET, and AZURE_TENANT_ID to your .env file. "
                "See .env.example for reference."
            ),
        )
    state = secrets.token_urlsafe(24)
    request.session["ms_oauth_state"] = state
    url = ms_authorization_url(state=state)
    return RedirectResponse(url)


@app.get("/auth/microsoft/callback")
def microsoft_callback(
    request: Request,
    code: Optional[str] = None,
    state: Optional[str] = None,
    error: Optional[str] = None,
    error_description: Optional[str] = None,
):
    """
    Microsoft Entra ID OIDC callback.
    Validates state, exchanges auth code for id_token, provisions user, returns JWT
    via redirect to / with the token embedded in a short-lived cookie the frontend reads.
    """
    if error:
        logger.error(f"MS OAuth error: {error} — {error_description}")
        return RedirectResponse(f"/?ms_error={urllib.parse.quote(error_description or error)}")

    stored_state = request.session.get("ms_oauth_state")
    if not state or not stored_state or state != stored_state:
        return RedirectResponse("/?ms_error=invalid_state")

    if not code:
        return RedirectResponse("/?ms_error=no_code")

    try:
        claims = ms_exchange_code(code)
    except Exception as exc:
        logger.error(f"MS token exchange failed: {exc}")
        return RedirectResponse(f"/?ms_error={urllib.parse.quote(str(exc))}")

    email = claims.get("email") or claims.get("preferred_username") or claims.get("upn")
    name = claims.get("name") or (email.split("@")[0].replace(".", " ").title() if email else "Unknown")

    if not email:
        return RedirectResponse("/?ms_error=no_email_in_token")

    try:
        result = verify_and_provision_ms_user(email=email, name=name)
    except Exception as exc:
        logger.error(f"MS user provisioning failed: {exc}")
        return RedirectResponse(f"/?ms_error={urllib.parse.quote(str(exc))}")

    token = result["access_token"]
    # Clear state from session
    request.session.pop("ms_oauth_state", None)

    # Pass token to frontend via a short-lived cookie; JS reads & stores in localStorage
    response = RedirectResponse("/?ms_sso=1")
    response.set_cookie(
        key="ms_jwt_handoff",
        value=token,
        max_age=30,          # 30 seconds — frontend reads & clears it immediately
        httponly=False,       # Must be readable by JS
        samesite="lax",
        secure=False,         # Set True in production with HTTPS
    )
    return response


@app.get("/api/auth/ms-status")
def ms_sso_status():
    """Returns whether Microsoft SSO is fully configured with real Azure AD credentials."""
    return {
        "configured": MS_CONFIGURED,
        "tenant_id": microsoft_oauth_tenant() if MS_CONFIGURED else None,
        "start_url": "/auth/microsoft/start",
    }


@app.post("/api/test-email")
def test_platform_email(
    payload: TestEmailRequest,
    current_user: dict = Depends(require_faculty),
):
    """
    Send a single Resend test message to verify platform email (updates@useopenclass.in).
    Faculty only.
    """
    role = str((current_user or {}).get("role") or "").upper()
    target = payload.email.strip()
    if "@" not in target:
        raise HTTPException(status_code=400, detail="A valid email address is required.")

    body_text = payload.message or "This is a test message from Openclass. If you received this, Resend is configured correctly."
    body = body_text.strip()

    html_body = f"<p>{html.escape(body)}</p><p style='color:#64748b;font-size:12px;'>Sent via Openclass platform email · {PLATFORM_FROM}</p>"
    subject = prefix_subject("[Test]", (payload.subject or "Openclass Resend connectivity test").strip())
    logger.info("API /api/test-email requested to=%s by role=%s", target, role or "anonymous")
    print(f"/api/test-email requested to={target} by role={role or 'anonymous'}", flush=True)

    response = send_platform_email(
        target,
        subject,
        html_body,
        category=CATEGORY_TEST,
        tags=build_email_tags(CATEGORY_TEST),
    )
    if not response:
        raise HTTPException(
            status_code=502,
            detail="Resend did not accept the message. Check RESEND_API_KEY and Render logs.",
        )
    return {
        "status": "sent",
        "to": target,
        "from": PLATFORM_FROM,
        "subject": subject,
        "resend": response,
    }


# --- Class Sessions & Meeting Links ---


@app.get("/api/classes")
def list_classes(
    batch: Optional[str] = None,
    current_user: dict = Depends(get_current_user),
):
    """
    List scheduled lectures and meetings.
    If student is authenticated, filters by student's batch.
    """
    with connect() as db:
        rows = [class_for_display(dict(r)) for r in db.execute(
            "SELECT * FROM class_sessions ORDER BY class_date, weekday, start_time"
        ).fetchall()]

        result = []
        role = str((current_user or {}).get("role") or "").upper()
        faculty_subjects = None
        faculty_keys = []
        if current_user and role == "STUDENT":
            result = list_student_class_sessions(current_user, [dict(r) for r in rows])
            if batch:
                result = [c for c in result if batches_compatible(c.get("batch"), batch)]
            return result
        if current_user and role == "FACULTY" and not is_generalist_user(current_user):
            faculty_subjects = {s.lower() for s in list_subjects_for_user(current_user)}
            faculty_keys = faculty_match_keys(current_user)
        for r in rows:
            c = dict(r)
            if batch and not batches_compatible(c.get("batch"), batch):
                continue
            if faculty_subjects is not None:
                faculty_name = (c.get("faculty_name") or "").strip().lower()
                subject_name = (c.get("subject") or "").strip().lower()
                named = any(key in faculty_name or faculty_name == key for key in faculty_keys)
                mapped = any(subject_name == allowed or allowed in subject_name or subject_name in allowed for allowed in faculty_subjects)
                if not named and not mapped:
                    continue
            result.append(c)
        return result


def _session_occurs_today(session: dict, weekday: str, ymd: str) -> bool:
    if str(session.get("weekday") or "").strip().lower() != weekday:
        return False
    class_date = str(session.get("class_date") or "").strip()
    if class_date and class_date[:10] != ymd:
        return False
    status = str(session.get("status") or "scheduled").strip().lower()
    return status not in {"cancelled", "canceled"}


def _student_today_sessions(classes: list[dict]) -> list[dict]:
    """All active enrolled sessions for today (IST). Never collapses parallel same-time slots."""
    now = datetime.now(TIMEZONE)
    weekday = now.strftime("%A").lower()
    ymd = now.strftime("%Y-%m-%d")
    sessions_today: list[dict] = []
    for session in classes or []:
        if not _session_occurs_today(session, weekday, ymd):
            continue
        sessions_today.append(dict(session))
    sessions_today.sort(
        key=lambda s: (
            normalize_time_label(s.get("start_time") or "99:99"),
            str(s.get("subject") or "").lower(),
            str(s.get("id") or ""),
            str(s.get("faculty_name") or "").lower(),
        )
    )
    return sessions_today


def _student_today_rhythm(current_user: dict, rows: list[dict], enrolled_classes: list[dict]) -> list[dict]:
    """Today's Rhythm: union of enrolled DB sessions and engine matches (keep every distinct row)."""
    sessions_today = _student_today_sessions(enrolled_classes)
    now = datetime.now(TIMEZONE)
    weekday = now.strftime("%A").lower()
    ymd = now.strftime("%Y-%m-%d")

    rhythm_events = todays_rhythm(
        roll_no=str(current_user.get("roll_no") or current_user.get("roster_id") or ""),
        email=current_user.get("email"),
        name=current_user.get("name"),
        events=rows or None,
    )
    if not rhythm_events:
        return sessions_today

    known_ids = {str(s.get("id")) for s in sessions_today if s.get("id") is not None}
    merged = list(sessions_today)
    for event in rhythm_events:
        if not _session_occurs_today(event, weekday, ymd):
            continue
        item = dict(event)
        eid = item.get("id")
        if eid is not None:
            token = str(eid)
            if token in known_ids:
                continue
            known_ids.add(token)
        merged.append(item)

    merged.sort(
        key=lambda s: (
            normalize_time_label(s.get("start_time") or "99:99"),
            str(s.get("subject") or "").lower(),
            str(s.get("id") or ""),
            str(s.get("faculty_name") or "").lower(),
        )
    )
    return merged


@app.get("/api/student/timetable")
def student_timetable(current_user: dict = Depends(require_student)):
    with connect() as db:
        apply_ingested_student_profile(db, current_user)
        rows = [class_for_display(dict(r)) for r in db.execute(
            "SELECT * FROM class_sessions ORDER BY class_date, weekday, start_time"
        ).fetchall()]
        
    profile = resolve_student(
        roll_no=str(current_user.get("roll_no") or current_user.get("roster_id") or ""),
        email=current_user.get("email"),
        name=current_user.get("name"),
    )
    if profile:
        current_user["roll_no"] = profile.get("roll_no") or current_user.get("roll_no")
        current_user["roster_id"] = profile.get("roll_no") or current_user.get("roster_id")
        if profile.get("name"):
            current_user["name"] = profile.get("name")
            
    enrollments = subscriptions_for_user(current_user) or student_enrollments(current_user)

    classes = list_student_class_sessions(current_user, rows)
    today_weekday = datetime.now(TIMEZONE).strftime("%A")
    today_sessions = _student_today_rhythm(current_user, rows, classes)

    return {
        "classes": classes,
        "enrollments": enrollments,
        "today": today_sessions,
        "today_weekday": today_weekday,
        "student": {
            "id": current_user.get("roster_id") or current_user.get("id"),
            "email": current_user.get("email"),
            "name": current_user.get("name"),
            "batch_id": current_user.get("batch_id"),
            "roll_no": current_user.get("roll_no") or current_user.get("roster_id"),
        }
    }


@app.get("/api/student/dashboard")
def student_dashboard(current_user: dict = Depends(require_student)):
    timetable = student_timetable(current_user)
    attendance = get_student_attendance(
        student_id=str(current_user.get("roster_id") or current_user.get("id")),
        current_user=current_user,
    )
    # Keep `today` as the full rhythm list — never replace with attendance aggregates.
    return {
        **timetable,
        "today": timetable.get("today") or [],
        "attendance": attendance,
    }


def _assert_student_attendance_access(student_id: str, current_user: dict) -> None:
    if not _is_faculty(current_user) and student_id not in _own_student_ids(current_user):
        raise HTTPException(status_code=403, detail="Cannot view another student's attendance")


@app.get("/api/student/attendance")
def student_attendance_me(current_user: dict = Depends(require_student)):
    return get_student_attendance(
        student_id=str(current_user.get("roster_id") or current_user.get("id")),
        current_user=current_user,
    )


@app.get("/api/student/attendance/{student_id}")
def student_attendance_by_id(
    student_id: str,
    current_user: dict = Depends(get_current_user),
):
    """Subject-wise attendance breakdown and overall aggregate for student dashboards."""
    _assert_student_attendance_access(student_id, current_user)
    return get_student_attendance(student_id=student_id, current_user=current_user)


class MeetingLinkUpdate(BaseModel):
    meeting_url: str  # empty removes the link


@app.put("/api/classes/{session_id}/meeting-link")
def set_meeting_link(
    session_id: int,
    payload: MeetingLinkUpdate,
    current_user: dict = Depends(require_faculty),
):
    """Add, change or remove the meeting link on a class."""
    url = _meeting_url_or_reject(payload.meeting_url)
    with connect() as db:
        changed = db.execute(
            "UPDATE class_sessions SET meeting_url = ?, updated_at = ? WHERE id = ?", (url, now(), session_id)
        ).rowcount
    if not changed:
        raise HTTPException(404, "Class session not found")
    return {"session_id": session_id, "meeting_url": url, "meeting_service": meeting_service(url)}


@app.post("/api/classes/sudden")
def create_sudden_class(
    payload: dict,
    background_tasks: BackgroundTasks,
    current_user: dict = Depends(require_faculty),
):
    """
    Schedule a sudden replacement lecture:
    - Saves the meeting link if faculty gave one
    - Records class session in database
    - Dispatches urgent email alerts to the batch in the background
    """
    required = ["class_date", "start_time", "subject"]
    for field in required:
        if field not in payload or not payload[field]:
            raise HTTPException(status_code=400, detail=f"'{field}' is required.")

    batch = payload.get("batch") or "All Batches"
    faculty_name = payload.get("faculty_name") or "Priya Menon"

    meeting_url = _meeting_url_or_reject(str(payload.get("meeting_url") or ""))

    stamp = now()
    date_str = payload.get("class_date")
    try:
        weekday = datetime.fromisoformat(date_str).strftime("%A")
    except Exception:
        weekday = "Thursday"

    with connect() as db:
        cursor = db.execute(
            """INSERT INTO class_sessions(
                class_date, weekday, start_time, end_time, subject, batch, faculty_name,
                duration_minutes, reminder_minutes, status, meeting_url, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)""",
            (
                payload.get("class_date"),
                weekday,
                payload.get("start_time"),
                payload.get("end_time") or "18:00",
                payload.get("subject"),
                batch,
                faculty_name,
                payload.get("duration_minutes", 60),
                payload.get("reminder_minutes", 15),
                meeting_url,
                stamp,
                stamp,
            ),
        )
        session_id = cursor.lastrowid
        session_row = dict(
            db.execute("SELECT * FROM class_sessions WHERE id = ?", (session_id,)).fetchone()
        )

    def dispatch_sudden_class_emails():
        try:
            sent = notify_class_session_published(
                session_row,
                faculty_email=payload.get("faculty_email"),
            )
            with connect() as db:
                db.execute(
                    "UPDATE class_sessions SET publish_notice_sent = 1, updated_at = ? WHERE id = ?",
                    (now(), session_id),
                )
            logger.info("Sudden class %s publish emails sent=%s", session_id, sent)
        except Exception as exc:
            logger.exception("Sudden class email dispatch failed session=%s: %s", session_id, exc)

    background_tasks.add_task(dispatch_sudden_class_emails)

    return {
        "status": "success",
        "session_id": session_id,
        "meeting_url": meeting_url,
        "emails_queued": len(recipients_for_subject_batch(payload.get("subject"), batch)),
    }


# --- Timetable Roster Upload ---


@app.get("/api/subjects")
@app.get("/api/timetable/subjects")
def list_ingested_subjects(
    current_user: dict = Depends(get_current_user),
):
    """Course subjects from persisted timetable roster, scoped to the signed-in user."""
    role = str((current_user or {}).get("role") or "").upper()
    generalist = is_generalist_user(current_user) or role in {"ADMIN", "GENERALIST", "TEST"}
    query_user = current_user or {"role": "GENERALIST"}
    if generalist and role != "STUDENT":
        query_user = {**query_user, "role": "GENERALIST"}
    subjects = list_subjects_for_user(query_user)
    return {
        "subjects": subjects,
        "generalist": bool(generalist),
        "persisted": True,
    }


@app.get("/api/subjects/batches")
@app.get("/api/timetable/batches")
def list_batches_for_ingested_subject(
    subject: str,
    current_user: dict = Depends(get_current_user),
):
    """Batches linked to a course subject in the ingested timetable roster."""
    if not (subject or "").strip():
        return {"subject": subject, "batches": []}
    if not _is_faculty(current_user):
        own = {
            preferred_batch_label(item["batch"])
            for item in student_enrollments(current_user)
            if str(item.get("batch") or "").strip() and subjects_compatible(subject, item.get("subject"))
        }
        return {"subject": subject, "batches": sorted(own)}
    role = str((current_user or {}).get("role") or "").upper()
    query_user = current_user or {}
    if is_generalist_user(current_user) or role in {"ADMIN", "GENERALIST", "TEST"}:
        query_user = {**query_user, "role": "GENERALIST"}
    batches = list_batches_for_subject(query_user, subject)
    return {"subject": subject, "batches": batches}


@app.get("/api/roster/status")
def get_roster_status(
    current_user: dict = Depends(get_current_user),
):
    status = roster_status()
    if current_user:
        status["viewer_batch"] = current_user.get("batch_id")
        status["viewer_name"] = current_user.get("name")
        status["viewer_email"] = current_user.get("email")
    return status


def _save_upload(file: UploadFile) -> Path:
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    path = UPLOAD_DIR / f"{now().replace(':', '-')}_{Path(file.filename or 'upload.xlsx').name}"
    with path.open("wb") as destination:
        shutil.copyfileobj(file.file, destination)
    return path


def _persist_schedule_events(db, parsed, filename: str, schedule_type: str, effective_date: Optional[str], stamp: str) -> tuple[int, int, int]:
    from types import SimpleNamespace

    timetable = db.execute(
        "INSERT INTO timetables(filename, schedule_type, effective_date, uploaded_at) VALUES(?,?,?,?)",
        (filename, schedule_type, effective_date, stamp),
    )
    tt_id = timetable.lastrowid
    added = 0
    skipped = 0
    for raw in parsed:
        item = raw if hasattr(raw, "weekday") else SimpleNamespace(**{
            "weekday": raw.get("weekday"),
            "start_time": raw.get("start_time"),
            "end_time": raw.get("end_time"),
            "subject": raw.get("subject"),
            "batch": raw.get("batch"),
            "faculty_name": raw.get("faculty_name"),
        })
        if _session_exists(db, item):
            skipped += 1
            continue
        db.execute(
            """INSERT INTO class_sessions(
                timetable_id, class_date, weekday, start_time, end_time, subject,
                batch, faculty_name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                tt_id,
                effective_date,
                item.weekday,
                item.start_time,
                item.end_time,
                item.subject,
                item.batch,
                item.faculty_name,
                stamp,
                stamp,
            ),
        )
        added += 1
    rebuild_faculty_subject_batches(db)
    return added, skipped, tt_id


@app.post("/api/ingest/master-data")
async def ingest_master_data_file(
    file: UploadFile = File(...),
    current_user: dict = Depends(require_faculty),
):
    if not file.filename or not file.filename.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(400, "Please upload Master Data.xlsx.")
    path = _save_upload(file)
    store = ingest_master_data(path, file.filename)
    people = roster_people_for_persist()
    stamp = now()
    with connect() as db:
        saved = persist_student_roster(db, people, stamp) if people else 0
    return {
        "status": "success",
        "filename": file.filename,
        "students_saved": saved,
        "subscriptions": len(store.get("subscriptions") or []),
        "persisted": True,
    }


def _read_or_reject(filename: str, read):
    """Run a spreadsheet parser; a file it can't read is the uploader's problem, not a crash."""
    try:
        return read()
    except Exception as exc:
        logger.warning("Could not read uploaded file: %s", type(exc).__name__)
        raise HTTPException(400, f"{filename} could not be read. Your existing classes were not changed.") from exc


def _class_key(row) -> tuple:
    return tuple(
        str(row[key] or "").strip().lower() for key in ("weekday", "start_time", "subject", "batch", "faculty_name")
    )


def _saved_meeting_links(db) -> dict:
    rows = db.execute("SELECT * FROM class_sessions WHERE meeting_url IS NOT NULL").fetchall()
    return {_class_key(row): row["meeting_url"] for row in rows}


def _restore_meeting_links(db, links: dict) -> None:
    """Uploading a timetable recreates every class; an unchanged class keeps its link."""
    for row in db.execute("SELECT * FROM class_sessions").fetchall() if links else []:
        if url := links.get(_class_key(row)):
            db.execute("UPDATE class_sessions SET meeting_url = ? WHERE id = ?", (url, row["id"]))


def _check_classes(classes: list) -> None:
    """Reject the whole timetable if it has no classes or any class is unusable."""
    if not classes:
        raise HTTPException(400, "No classes were found in this timetable. Your existing classes were not changed.")
    days = {"monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"}
    problems = []
    for item in classes:
        row = item if isinstance(item, dict) else vars(item)
        subject = str(row.get("subject") or "").strip()
        times = [str(row.get(key) or "") for key in ("start_time", "end_time")]
        where = f"{row.get('weekday') or 'Unknown day'} {'-'.join(times)}"
        if not subject:
            problems.append(f"{where}: missing subject")
        elif str(row.get("weekday") or "").lower() not in days:
            problems.append(f"{subject}: unknown day")
        elif not all(re.fullmatch(r"([01]?\d|2[0-3]):[0-5]\d", value) for value in times):
            problems.append(f"{where} {subject}: invalid time")
    if problems:
        more = f" (and {len(problems) - 5} more)" if len(problems) > 5 else ""
        raise HTTPException(
            400, f"Fix these and upload again: {'; '.join(problems[:5])}{more}. Your existing classes were not changed."
        )


@app.post("/api/ingest/time-table")
@app.post("/api/timetables/upload")
@app.post("/api/ingest-timetable")
async def upload_timetable(
    file: UploadFile = File(...),
    master_file: Optional[UploadFile] = File(None),
    schedule_type: str = Form("weekly"),
    effective_date: str | None = Form(None),
    current_user: dict = Depends(require_faculty),
):
    """
    Replace the timetable. Every file is read and checked before anything is changed,
    and the old classes are only removed in the same step that adds the new ones.
    """
    if not file.filename or not file.filename.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(400, "Please upload a valid .xlsx or .xlsm timetable.")
    has_master = bool(master_file and master_file.filename)
    if has_master and not master_file.filename.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(400, "Master Data must be an .xlsx or .xlsm file.")
    path = _save_upload(file)
    master_path = _save_upload(master_file) if has_master else path

    parsed = _read_or_reject(
        file.filename, lambda: parse_timetable(path) or parse_time_table_sheet(path, "Sheet1")
    )
    _check_classes(parsed)
    students, allocations = _read_or_reject(
        master_file.filename if has_master else file.filename,
        lambda: (
            parse_student_roster(master_path),
            parse_batch_allocation(master_path),
            parse_students_testng(master_path),
            parse_batch_allocation_matrix(master_path),
        )[:2],
    )

    stamp = now()
    previous_store = STORE_PATH.read_bytes() if STORE_PATH.exists() else None
    try:
        engine_master = ingest_master_data(master_path, master_file.filename if has_master else file.filename)
        ingest_time_table(path, file.filename)
        engine_people = roster_people_for_persist()
        students_saved = 0
        with connect() as db:
            for people in (students, allocations, engine_people):
                if people:
                    students_saved += persist_student_roster(db, people, stamp)
        # Saving the roster commits, so the classes are replaced last, in their own transaction.
        with connect() as db:
            links = _saved_meeting_links(db)
            db.execute("DELETE FROM class_sessions")
            added, skipped, _tt_id = _persist_schedule_events(
                db, parsed, file.filename, schedule_type, effective_date, stamp
            )
            _restore_meeting_links(db, links)
    except Exception as exc:
        if previous_store is None:
            STORE_PATH.unlink(missing_ok=True)
        else:
            STORE_PATH.write_bytes(previous_store)
        logger.exception("Timetable upload failed")
        raise HTTPException(500, "The timetable could not be saved. Your existing classes were not changed.") from exc

    return {
        "status": "success",
        "filename": file.filename,
        "master_filename": engine_master.get("master_filename"),
        "classes_detected": len(parsed),
        "sessions_added": added,
        "sessions_existing": skipped,
        "students_saved": students_saved,
        "subscriptions": len(engine_master.get("subscriptions") or []),
        "persisted": True,
        "message": (
            f"Stored {added} new class sessions"
            + (f" and {students_saved} students" if students_saved else "")
            + " in the database"
            + (f" ({skipped} sessions already persisted)." if skipped else ".")
        ),
    }


# --- Lecture Notes ---


@app.post("/api/faculty/notes")
async def upload_lecture_notes(
    background_tasks: BackgroundTasks,
    title: str = Form(...),
    subject: str = Form(...),
    specialization: Optional[str] = Form(None),
    file: UploadFile = File(...),
    current_user: dict = Depends(require_faculty),
):
    """Faculty uploads lecture notes and notifies enrolled students across batches."""
    if not file.filename:
        raise HTTPException(400, "Please attach a lecture notes file.")

    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    safe_name = Path(file.filename).name
    dest = UPLOAD_DIR / f"{now().replace(':', '-')}_{safe_name}"
    with dest.open("wb") as destination:
        shutil.copyfileobj(file.file, destination)

    faculty_name = current_user.get("name") if current_user else None
    stamp = now()
    with connect() as db:
        cursor = db.execute(
            """INSERT INTO lecture_notes (
                title, subject, specialization, file_path, original_filename, faculty_name, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (title, subject, specialization, str(dest), safe_name, faculty_name, stamp),
        )
        note_id = cursor.lastrowid
        row = db.execute("SELECT * FROM lecture_notes WHERE id = ?", (note_id,)).fetchone()
        created = dict(row)

    recipients = get_notes_student_recipients(subject, specialization)

    def dispatch_notes_emails():
        subject_line = f"New lecture notes: {title} ({subject})"
        spec_line = f"\nSpecialization: {specialization}" if specialization else ""
        body_text = (
            f"New lecture notes have been uploaded for {subject}.{spec_line}\n\n"
            f"Title: {title}\n"
            f"File: {safe_name}\n"
            f"Faculty: {faculty_name or 'Course Faculty'}\n\n"
            f"Please log into Openclass to download the notes.\n\n"
            f"Openclass Academic System"
        )
        for student in recipients:
            email = student.get("email")
            if email:
                NotificationService.send_email(email, subject_line, body_text)

    background_tasks.add_task(dispatch_notes_emails)

    created["emails_queued"] = len(recipients)
    return created


@app.get("/api/notes")
def list_lecture_notes(
    subject: Optional[str] = None,
    specialization: Optional[str] = None,
    current_user: dict = Depends(get_current_user),
):
    with connect() as db:
        sql = "SELECT * FROM lecture_notes WHERE 1=1"
        params: list = []
        if subject:
            sql += " AND subject = ?"
            params.append(subject)
        if specialization and not is_all_batches(specialization):
            sql += " AND specialization = ?"
            params.append(specialization)
        sql += " ORDER BY id DESC"
        rows = db.execute(sql, params).fetchall()
        notes = [dict(r) for r in rows]
    role = str((current_user or {}).get("role") or "").upper()
    if current_user and role == "STUDENT":
        notes = [note for note in notes if note_visible_to_student(note, current_user)]
    elif current_user and role == "FACULTY" and not is_generalist_user(current_user):
        allowed = {s.lower() for s in list_subjects_for_user(current_user)}
        notes = [
            note
            for note in notes
            if not allowed or (note.get("subject") or "").strip().lower() in allowed
            or any(item in (note.get("subject") or "").lower() for item in allowed)
        ]
    return notes


@app.get("/api/notes/{note_id}/file")
def download_lecture_note(note_id: int, current_user: dict = Depends(get_current_user)):
    with connect() as db:
        row = db.execute("SELECT * FROM lecture_notes WHERE id = ?", (note_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Lecture note not found.")
        note = dict(row)
    _require_access(_is_faculty(current_user) or note_visible_to_student(note, current_user))
    path = Path(note["file_path"])
    if not path.exists():
        raise HTTPException(404, "Lecture note file is missing on disk.")
    return FileResponse(path, filename=note["original_filename"])


# --- Assignment Portal & Lifecycle Management ---


class AssignmentCreate(BaseModel):
    title: str
    subject: Optional[str] = "Data Structures"
    batch_id: str
    deadline: str  # ISO timestamp
    description: Optional[str] = None


class AssignmentUpdate(BaseModel):
    title: Optional[str] = None
    subject: Optional[str] = None
    batch_id: Optional[str] = None
    deadline: Optional[str] = None
    description: Optional[str] = None


@app.get("/api/assignments")
def list_assignments(
    batch: Optional[str] = None,
    current_user: dict = Depends(get_current_user),
):
    """
    List assignments.
    Student Portal Binding: strictly filters active assignments by the student's assigned Batch!
    """
    filter_batch = batch
    user_role = str(current_user.get("role", "")).upper() if current_user else None

    with connect() as db:
        rows = db.execute("SELECT * FROM assignments ORDER BY deadline ASC").fetchall()

        assignments = []
        student_id = str(current_user.get("id")) if current_user and user_role == "STUDENT" else None
        faculty_subjects = (
            {s.lower() for s in list_subjects_for_user(current_user)}
            if current_user and user_role == "FACULTY" and not is_generalist_user(current_user)
            else None
        )

        for r in rows:
            item = dict(r)
            if user_role == "STUDENT" and current_user:
                if not assignment_visible_to_student(item, current_user):
                    continue
            elif filter_batch and not batches_compatible(item.get("batch_id"), filter_batch):
                continue
            elif faculty_subjects is not None:
                subject_name = (item.get("subject") or "").strip().lower()
                faculty_id = current_user.get("id") if current_user else None
                owns = faculty_id is not None and str(item.get("faculty_id")) == str(faculty_id)
                mapped = any(
                    subject_name == allowed or allowed in subject_name or subject_name in allowed
                    for allowed in faculty_subjects
                )
                if not owns and not mapped:
                    continue
            a_id = item["id"]
            # Submission counts
            sub_count = db.execute(
                "SELECT count(*) FROM submissions WHERE assignment_id = ?",
                (a_id,),
            ).fetchone()[0]

            target_batch = item.get("batch_id")
            if is_all_batches(target_batch):
                total_students = db.execute(
                    "SELECT count(DISTINCT id) FROM students WHERE active = 1"
                ).fetchone()[0]
            else:
                students = [
                    dict(s)
                    for s in db.execute(
                        "SELECT id, batch_id FROM students WHERE active = 1"
                    ).fetchall()
                ]
                total_students = sum(
                    1 for s in students if batches_compatible(s.get("batch_id"), target_batch)
                )

            item["submission_count"] = sub_count
            item["total_students"] = total_students
            item["has_reference_file"] = bool(item.get("reference_filename") or item.get("reference_file_path"))

            # Student specific submission state
            item["has_submitted"] = False
            item["submission_details"] = None
            if student_id:
                sub_row = db.execute(
                    "SELECT * FROM submissions WHERE assignment_id = ? AND student_id = ?",
                    (a_id, student_id),
                ).fetchone()
                if sub_row:
                    item["has_submitted"] = True
                    item["submission_details"] = dict(sub_row)

            # Deadline status calculation
            try:
                deadline_clean = item["deadline"].replace("Z", "+00:00")
                deadline_dt = datetime.fromisoformat(deadline_clean)
                if deadline_dt.tzinfo is None:
                    deadline_dt = deadline_dt.replace(tzinfo=timezone.utc)
                diff = deadline_dt - datetime.now(timezone.utc)
                item["hours_remaining"] = round(diff.total_seconds() / 3600.0, 1)
                item["is_expired"] = diff.total_seconds() <= 0
            except Exception:
                item["hours_remaining"] = 72
                item["is_expired"] = False

            assignments.append(item)

        return assignments


def persist_new_assignment(
    title: str,
    subject: str,
    batch_id: str,
    deadline: str,
    description: Optional[str],
    faculty_id,
    faculty_name: str,
    assignment_file: Optional[UploadFile] = None,
) -> dict:
    stamp = now()
    with connect() as db:
        cursor = db.execute(
            """INSERT INTO assignments (
                title, description, subject, subject_id, batch_id, deadline,
                faculty_id, faculty_name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                title,
                description,
                subject,
                "CS-201",
                batch_id,
                deadline,
                faculty_id,
                faculty_name,
                stamp,
                stamp,
            ),
        )
        assignment_id = cursor.lastrowid

        file_path = None
        original_name = None
        if assignment_file and assignment_file.filename:
            file_path, original_name = save_assignment_reference_file(assignment_file, assignment_id)
            db.execute(
                """UPDATE assignments
                   SET reference_file_path = ?, reference_filename = ?
                   WHERE id = ?""",
                (file_path, original_name, assignment_id),
            )

        row = db.execute("SELECT * FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
        return dict(row)


@app.post("/api/assignments")
async def create_assignment(
    background_tasks: BackgroundTasks,
    title: str = Form(...),
    subject: Optional[str] = Form("Data Structures"),
    batch_id: str = Form(...),
    deadline: str = Form(...),
    description: Optional[str] = Form(None),
    assignment_file: Optional[UploadFile] = File(None),
    current_user: dict = Depends(require_faculty),
):
    """
    Faculty creates a new assignment portal, optionally attaching a reference file
    (PDF / Word / Excel) for the target student batch.
    """
    faculty_id = current_user.get("id") if current_user else 1
    faculty_name = current_user.get("name") if current_user else "Priya Menon"

    created = persist_new_assignment(
        title=title,
        subject=subject or "Data Structures",
        batch_id=batch_id,
        deadline=deadline,
        description=description,
        faculty_id=faculty_id,
        faculty_name=faculty_name,
        assignment_file=assignment_file,
    )

    def dispatch_assignment_announcement():
        try:
            platform_sent = notify_assignment_published(created)
            logger.info(
                "Assignment %s publish emails dispatched to %s roster recipients",
                created.get("id"),
                platform_sent,
            )
        except Exception as exc:
            logger.exception("Assignment email dispatch failed: %s", exc)
            print(f"Assignment email dispatch failed: {exc}", flush=True)

    background_tasks.add_task(dispatch_assignment_announcement)
    target_students = list_recipient_students(subject or "", batch_id)

    created["submission_count"] = 0
    created["total_students"] = len(target_students)
    created["emails_queued"] = len(target_students)
    created["has_submitted"] = False
    created["has_reference_file"] = bool(created.get("reference_filename"))
    return created


@app.get("/api/assignments/{assignment_id}/file")
def download_assignment_reference(assignment_id: int, current_user: dict = Depends(get_current_user)):
    with connect() as db:
        row = db.execute("SELECT * FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Assignment not found.")
        item = dict(row)
    _require_access(_is_faculty(current_user) or assignment_visible_to_student(item, current_user))
    path_value = item.get("reference_file_path")
    if not path_value:
        raise HTTPException(404, "No reference file is attached to this assignment.")
    path = Path(path_value)
    if not path.exists():
        raise HTTPException(404, "Reference file is missing on disk.")
    return FileResponse(
        path,
        filename=item.get("reference_filename") or path.name,
        media_type="application/octet-stream",
    )


@app.put("/api/assignments/{assignment_id}")
def update_assignment(
    assignment_id: int,
    payload: AssignmentUpdate,
    current_user: dict = Depends(require_faculty),
):
    """
    Faculty edits existing assignment portal to dynamically extend or change deadlines,
    title, or target batch.
    """
    with connect() as db:
        existing = db.execute("SELECT * FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
        if not existing:
            raise HTTPException(404, "Assignment portal not found.")

        current = dict(existing)
        new_title = payload.title if payload.title is not None else current["title"]
        new_subject = payload.subject if payload.subject is not None else current.get("subject", "Data Structures")
        new_batch = payload.batch_id if payload.batch_id is not None else current["batch_id"]
        new_deadline = payload.deadline if payload.deadline is not None else current["deadline"]
        new_description = payload.description if payload.description is not None else current["description"]
        stamp = now()

        db.execute(
            """UPDATE assignments SET
                title = ?, subject = ?, batch_id = ?, deadline = ?, description = ?, updated_at = ?
               WHERE id = ?""",
            (new_title, new_subject, new_batch, new_deadline, new_description, stamp, assignment_id),
        )
        updated = db.execute("SELECT * FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
        res = dict(updated)

        sub_count = db.execute("SELECT count(*) FROM submissions WHERE assignment_id = ?", (assignment_id,)).fetchone()[0]
        res["submission_count"] = sub_count
        res["total_students"] = 42
        return res


@app.delete("/api/assignments/{assignment_id}")
def delete_assignment(assignment_id: int, current_user: dict = Depends(require_faculty)):
    with connect() as db:
        db.execute("DELETE FROM submissions WHERE assignment_id = ?", (assignment_id,))
        db.execute("DELETE FROM assignment_reminder_logs WHERE assignment_id = ?", (assignment_id,))
        db.execute("DELETE FROM assignments WHERE id = ?", (assignment_id,))
    return {"status": "success", "message": f"Assignment {assignment_id} deleted."}


@app.post("/api/assignments/{assignment_id}/submit")
async def submit_assignment(
    assignment_id: int,
    file: UploadFile = File(...),
    student_id: Optional[str] = Form(None),
    current_user: dict = Depends(require_student),
):
    """Submit student assignment file with instant validation and disk persistence."""
    if student_id and student_id not in _own_student_ids(current_user):
        raise HTTPException(403, "You can only submit your own work.")
    with connect() as db:
        row = db.execute("SELECT * FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Assignment not found")
    _require_access(assignment_visible_to_student(dict(row), current_user))
    sid = str(current_user["id"])
    return save_student_submission(assignment_id, sid, file)


@app.get("/api/assignments/{assignment_id}/submissions")
def get_submissions(assignment_id: int, current_user: dict = Depends(require_faculty)):
    with connect() as db:
        rows = db.execute(
            """SELECT sub.*, COALESCE(s.name, u.name, 'Student ' || sub.student_id) as student_name,
                      COALESCE(s.email, u.email, 'student@college.edu') as student_email
               FROM submissions sub
               LEFT JOIN students s ON sub.student_id = s.id
               LEFT JOIN users u ON sub.student_id = CAST(u.id AS TEXT)
               WHERE sub.assignment_id = ?
               ORDER BY sub.submitted_at DESC""",
            (assignment_id,),
        ).fetchall()
        return [dict(r) for r in rows]


@app.get("/api/assignments/{assignment_id}/export")
def export_assignment_zip(assignment_id: int, current_user: dict = Depends(require_faculty)):
    zip_path, filename = create_assignment_zip_archive(assignment_id)
    return FileResponse(
        zip_path,
        media_type="application/zip",
        filename=filename,
    )


# --- Attendance Tracking ---


@app.post("/api/faculty/upload-attendance")
async def faculty_upload_attendance(
    file: UploadFile = File(...),
    current_user: dict = Depends(require_faculty),
):
    """
    Ingest faculty CSV/Excel with student IDs, subject codes, classes attended, and total classes held.
    Upserts student_subject_attendance for student dashboard percentages.
    """
    original = (file.filename or "attendance.csv").strip()
    suffix = Path(original).suffix.lower()
    if suffix not in {".csv", ".xlsx", ".xls"}:
        raise HTTPException(status_code=400, detail="Upload a .csv or .xlsx attendance file")

    content = await file.read()
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="File too large (max 10MB)")

    upload_dir = Path(UPLOAD_DIR) / "attendance_uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    import uuid

    token = uuid.uuid4().hex
    src_path = upload_dir / f"roll-{token}{suffix}"
    try:
        src_path.write_bytes(content)
        rows = parse_attendance_upload(src_path, raw_bytes=content)
        if not rows:
            raise HTTPException(status_code=400, detail="No valid attendance rows found in file")
        uploader = (current_user or {}).get("name") or (current_user or {}).get("email") or "faculty"
        result = apply_attendance_rows(rows, uploaded_by=str(uploader))
        result["filename"] = original
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Attendance upload failed: %s", exc)
        raise HTTPException(status_code=500, detail="Attendance upload failed") from exc
    finally:
        try:
            if src_path.exists():
                src_path.unlink()
        except OSError:
            pass


class AttendanceCheckIn(BaseModel):
    student_id: str
    student_name: Optional[str] = None
    batch_id: Optional[str] = None
    class_id: int
    subject: Optional[str] = None


class AttendanceOverride(BaseModel):
    overrides: list[dict]  # [{student_id, status}]


@app.post("/api/attendance/check-in")
def attendance_check_in(
    payload: AttendanceCheckIn,
    current_user: dict = Depends(require_student),
):
    """
    Called when a student clicks 'Join' on a class.
    Upserts their attendance record as 'Present' with the current timestamp.
    """
    stamp = now()

    # Students can only check themselves in; identity comes from the account.
    sid = str(payload.student_id)
    if sid not in _own_student_ids(current_user):
        raise HTTPException(403, "You can only check in as yourself.")

    with connect() as db:
        session = db.execute(
            "SELECT * FROM class_sessions WHERE id = ?", (payload.class_id,)
        ).fetchone()
        if not session:
            raise HTTPException(404, "Class session not found")
        session_dict = dict(session)

        _require_access(enrollment_matches_session(session_dict, current_user))
        student_name = current_user.get("name") or f"Student {sid}"
        batch_id = current_user.get("batch_id") or session_dict.get("batch", "")

        subject = session_dict.get("subject", "")

        db.execute(
            """INSERT INTO attendance_records (student_id, student_name, batch_id, class_id, subject, status, timestamp, verified_by_faculty)
               VALUES (?, ?, ?, ?, ?, 'Present', ?, 0)
               ON CONFLICT(student_id, class_id) DO UPDATE SET
                 status = 'Present',
                 timestamp = excluded.timestamp,
                 subject = COALESCE(excluded.subject, attendance_records.subject)""",
            (sid, student_name, batch_id, payload.class_id, subject, stamp),
        )

    return {
        "status": "checked_in",
        "student_id": sid,
        "class_id": payload.class_id,
        "subject": subject,
        "timestamp": stamp,
    }


def _build_student_attendance_heatmap(sessions: list, record_map: dict) -> list:
    """Per-day present / absent / partial for enrolled sessions with a class_date."""
    by_date: dict[str, list] = {}
    for session in sessions:
        day = str(session.get("class_date") or "").strip()
        if not day:
            continue
        by_date.setdefault(day, []).append(session)

    days_out = []
    for day in sorted(by_date.keys()):
        day_sessions = by_date[day]
        present = 0
        for session in day_sessions:
            cid = session.get("id")
            rec = record_map.get(cid) or record_map.get(str(cid))
            if rec and rec.get("status") in ("Present", "Late"):
                present += 1
        total = len(day_sessions)
        if present >= total:
            status = "present"
        elif present == 0:
            status = "absent"
        else:
            status = "partial"
        days_out.append({"date": day, "status": status, "lectures": total})
    return days_out


@app.get("/api/attendance/student/{student_id}")
def get_student_attendance(
    student_id: str,
    current_user: dict = Depends(get_current_user),
):
    """
    Returns subject-wise real-time attendance statistics for a given student.
    Calculates attended classes vs. total classes held and color-coded eligibility percentage.
    """
    _assert_student_attendance_access(student_id, current_user)
    with connect() as db:
        student = find_ingested_student(
            db,
            email=(current_user or {}).get("email"),
            name=(current_user or {}).get("name"),
            roll_no=str((current_user or {}).get("roll_no") or student_id or ""),
            log_miss=False,
        )
        if student is None:
            row = db.execute("SELECT * FROM students WHERE id = ?", (student_id,)).fetchone()
            student = dict(row) if row else None
        batch_id = (student or {}).get("batch_id") if student else None
        if not batch_id and current_user:
            batch_id = current_user.get("batch_id")

        scope_user = dict(current_user or {})
        if student:
            scope_user.update(
                {
                    "id": student["id"],
                    "roll_no": student["id"],
                    "roster_id": student["id"],
                    "batch_id": batch_id or student["batch_id"],
                    "role": "STUDENT",
                    "name": student["name"],
                    "email": student.get("email") or scope_user.get("email"),
                }
            )
        else:
            scope_user.setdefault("role", "STUDENT")
            scope_user.setdefault("batch_id", batch_id)

        all_sessions = [dict(r) for r in db.execute("SELECT id, subject, batch FROM class_sessions").fetchall()]
        enrollments = student_enrollments(scope_user)
        sessions = list_student_class_sessions(scope_user, all_sessions)

        lookup_ids = {str(student_id)}
        if student:
            lookup_ids.add(str(student["id"]))
            if student.get("email"):
                lookup_ids.add(str(student["email"]))
        if current_user:
            if current_user.get("id") is not None:
                lookup_ids.add(str(current_user.get("id")))
            if current_user.get("email"):
                lookup_ids.add(str(current_user.get("email")))
            if current_user.get("roll_no"):
                lookup_ids.add(str(current_user.get("roll_no")))
        lookup_ids = {k for k in lookup_ids if k and k != "None"}
        placeholders = ",".join("?" for _ in lookup_ids) or "?"
        records = db.execute(
            f"SELECT * FROM attendance_records WHERE student_id IN ({placeholders})",
            tuple(lookup_ids or [student_id]),
        ).fetchall()
        record_map = {r["class_id"]: dict(r) for r in records}

        subject_map = {}
        for item in enrollments:
            clean_name = _clean_subject_name(item.get("subject"))
            if clean_name:
                subject_map.setdefault(clean_name, {"attended": 0, "total": 0, "live_sessions": 0, "batch": item.get("batch")})

        def _subject_bucket(name: str) -> Optional[str]:
            cleaned = _clean_subject_name(name or "General")
            for existing in list(subject_map):
                if subjects_compatible(existing, cleaned):
                    return existing
            return cleaned if not enrollments else None

        for s in sessions:
            s_dict = dict(s)
            clean_name = _subject_bucket(s_dict.get("subject", "General"))
            if not clean_name:
                continue
            if clean_name not in subject_map:
                subject_map[clean_name] = {"attended": 0, "total": 0, "live_sessions": 0}

            subject_map[clean_name]["live_sessions"] += 1
            subject_map[clean_name]["total"] += 1
            rec = record_map.get(s_dict["id"]) or record_map.get(str(s_dict["id"]))
            if rec and rec.get("status") in ("Present", "Late"):
                subject_map[clean_name]["attended"] += 1

        for r in records:
            r_dict = dict(r)
            class_id = r_dict.get("class_id")
            if any(s.get("id") == class_id or str(s.get("id")) == str(class_id) for s in sessions):
                continue
            clean_name = _subject_bucket(r_dict.get("subject", "General"))
            if not clean_name:
                continue
            if not session_visible_to_user({"subject": clean_name, "batch": r_dict.get("batch_id") or batch_id}, scope_user, enrollments):
                continue
            if clean_name not in subject_map:
                subject_map[clean_name] = {"attended": 0, "total": 0, "live_sessions": 0}
            subject_map[clean_name]["live_sessions"] += 1
            subject_map[clean_name]["total"] += 1
            if r_dict.get("status") in ("Present", "Late"):
                subject_map[clean_name]["attended"] += 1

        canonical_student_id = str((student or {}).get("id") or student_id)
        snapshot_ids = set(lookup_ids) | {canonical_student_id}
        for snap in fetch_subject_snapshots(db, snapshot_ids):
            subj_raw = snap.get("subject") or "General"
            clean_name = _subject_bucket(subj_raw) or _clean_subject_name(subj_raw)
            if not clean_name:
                continue
            attended = int(snap.get("classes_attended") or 0)
            total = int(snap.get("total_classes") or 0)
            subject_map[clean_name] = {
                "attended": attended,
                "total": total,
                "live_sessions": total,
                "batch": snap.get("batch_id") or subject_map.get(clean_name, {}).get("batch"),
                "source": "faculty_upload",
            }

        subjects_out = []
        tot_att = 0
        tot_held = 0
        for subj_name, stats in subject_map.items():
            att = stats["attended"]
            tot = stats["total"]
            pct = round((att / tot) * 100, 1) if tot else 0.0
            tot_att += att
            tot_held += tot
            subjects_out.append({
                "subject": subj_name,
                "attended": att,
                "total": tot,
                "percentage": pct,
                "batch": stats.get("batch") or "",
                "status": "Eligible" if pct >= 75 else ("Warning" if pct >= 50 else "Shortage"),
                "source": stats.get("source") or "live",
            })

        subjects_out.sort(key=lambda x: x["subject"])
        overall_pct = round((tot_att / max(tot_held, 1)) * 100, 1)

        heatmap_days = _build_student_attendance_heatmap(sessions, record_map)

        return {
            "student_id": student_id,
            "batch_id": batch_id,
            "overall_percentage": overall_pct,
            "total_attended": tot_att,
            "total_classes": tot_held,
            "enrollments": enrollments,
            "subjects": subjects_out,
            "heatmap_days": heatmap_days,
        }


@app.get("/api/attendance/session/{class_id}")
def get_session_roster(
    class_id: int,
    current_user: dict = Depends(require_faculty),
):
    """
    Returns the full attendance roster for a given class session.
    Students who haven't checked in are auto-filled as 'Absent'.
    """
    with connect() as db:
        session = db.execute(
            "SELECT * FROM class_sessions WHERE id = ?", (class_id,)
        ).fetchone()
        if not session:
            raise HTTPException(404, "Class session not found")
        session_dict = dict(session)
        batch = session_dict.get("batch", "")

        # All enrolled students in this batch
        enrolled = db.execute(
            """SELECT DISTINCT s.id, s.name, s.batch_id FROM students s
               WHERE (s.batch_id = ? OR ? LIKE '%' || s.batch_id || '%') AND s.active = 1""",
            (batch, batch),
        ).fetchall()

        # Existing check-ins for this session
        checked_in = db.execute(
            "SELECT * FROM attendance_records WHERE class_id = ?", (class_id,)
        ).fetchall()
        checkin_map = {row["student_id"]: dict(row) for row in checked_in}

        roster = []
        for student in enrolled:
            sid = student["id"]
            if sid in checkin_map:
                roster.append(checkin_map[sid])
            else:
                # Auto-fill Absent for non-checked-in students
                roster.append({
                    "id": None,
                    "student_id": sid,
                    "student_name": student["name"],
                    "batch_id": student["batch_id"] or batch,
                    "class_id": class_id,
                    "subject": session_dict.get("subject", ""),
                    "status": "Absent",
                    "timestamp": None,
                    "verified_by_faculty": 0,
                })

        return {
            "class_id": class_id,
            "subject": session_dict.get("subject", ""),
            "batch": batch,
            "class_date": session_dict.get("class_date"),
            "start_time": session_dict.get("start_time"),
            "faculty_name": session_dict.get("faculty_name"),
            "total_enrolled": len(enrolled),
            "present_count": sum(1 for r in roster if r["status"] == "Present"),
            "roster": roster,
        }


@app.post("/api/attendance/session/{class_id}/override")
def override_attendance(
    class_id: int,
    payload: AttendanceOverride,
    current_user: dict = Depends(require_faculty),
):
    """
    Faculty can manually toggle a student's attendance status and save the finalized roster.
    Supports statuses: 'Present', 'Absent', 'Late'.
    """
    stamp = now()
    with connect() as db:
        session = db.execute(
            "SELECT * FROM class_sessions WHERE id = ?", (class_id,)
        ).fetchone()
        if not session:
            raise HTTPException(404, "Class session not found")
        session_dict = dict(session)

        updated = []
        for item in payload.overrides:
            sid = item.get("student_id")
            new_status = item.get("status", "Absent")
            student_name = item.get("student_name", f"Student {sid}")
            batch_id = item.get("batch_id", session_dict.get("batch", ""))

            if new_status not in ("Present", "Absent", "Late"):
                new_status = "Absent"

            db.execute(
                """INSERT INTO attendance_records (student_id, student_name, batch_id, class_id, subject, status, timestamp, verified_by_faculty)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 1)
                   ON CONFLICT(student_id, class_id) DO UPDATE SET
                     status = excluded.status,
                     timestamp = excluded.timestamp,
                     verified_by_faculty = 1""",
                (sid, student_name, batch_id, class_id, session_dict.get("subject", ""), new_status, stamp),
            )
            updated.append({"student_id": sid, "status": new_status})

    return {
        "status": "success",
        "class_id": class_id,
        "overrides_applied": len(updated),
        "updated": updated,
    }


@app.get("/api/attendance/session/{class_id}/export")
def export_attendance_csv(class_id: int, current_user: dict = Depends(require_faculty)):
    """
    Generates and downloads a formatted CSV attendance report for the class session.
    Columns: Batch, Subject, Student Name, Status, Timestamp.
    """
    import csv
    import io
    import tempfile

    with connect() as db:
        session = db.execute(
            "SELECT * FROM class_sessions WHERE id = ?", (class_id,)
        ).fetchone()
        if not session:
            raise HTTPException(404, "Class session not found")
        session_dict = dict(session)
        batch = session_dict.get("batch", "")

        enrolled = db.execute(
            """SELECT DISTINCT s.id, s.name, s.batch_id FROM students s
               WHERE (s.batch_id = ? OR ? LIKE '%' || s.batch_id || '%') AND s.active = 1""",
            (batch, batch),
        ).fetchall()

        checked_in = db.execute(
            "SELECT * FROM attendance_records WHERE class_id = ?", (class_id,)
        ).fetchall()
        checkin_map = {row["student_id"]: dict(row) for row in checked_in}

        rows = []
        for student in enrolled:
            sid = student["id"]
            if sid in checkin_map:
                rec = checkin_map[sid]
                rows.append({
                    "Batch": rec["batch_id"],
                    "Subject": rec["subject"],
                    "Student ID": sid,
                    "Student Name": rec["student_name"],
                    "Status": rec["status"],
                    "Timestamp": rec["timestamp"] or "",
                    "Verified by Faculty": "Yes" if rec["verified_by_faculty"] else "No",
                })
            else:
                rows.append({
                    "Batch": student["batch_id"] or batch,
                    "Subject": session_dict.get("subject", ""),
                    "Student ID": sid,
                    "Student Name": student["name"],
                    "Status": "Absent",
                    "Timestamp": "",
                    "Verified by Faculty": "No",
                })

    # Write CSV to a temp file
    output = io.StringIO()
    fieldnames = ["Batch", "Subject", "Student ID", "Student Name", "Status", "Timestamp", "Verified by Faculty"]
    writer = csv.DictWriter(output, fieldnames=fieldnames)
    writer.writeheader()
    writer.writerows(rows)
    csv_content = output.getvalue()

    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".csv", mode="w", encoding="utf-8")
    tmp.write(csv_content)
    tmp.close()

    date_str = session_dict.get("class_date", "session")
    subj = session_dict.get("subject", "class").replace(" ", "_")
    filename = f"attendance_{subj}_{date_str}_{class_id}.csv"

    return FileResponse(
        path=tmp.name,
        media_type="text/csv",
        filename=filename,
    )


def _clean_subject_name(raw: Optional[str]) -> str:
    if not raw:
        return "General"
    cleaned = re.sub(
        r"\s+(CS-\d[A-Z0-9]*|[A-Z]{2,3}-\d[A-Z0-9]*)$",
        "",
        str(raw).strip(),
        flags=re.IGNORECASE,
    ).strip()
    return cleaned or str(raw).strip()


@app.get("/api/faculty/attendance/summary")
def faculty_attendance_summary(
    current_user: dict = Depends(require_faculty),
):
    """
    Faculty-wide attendance analytics grouped by subject.
    Returns total classes conducted and average student attendance percentage per subject.
    """
    with connect() as db:
        sessions = [dict(r) for r in db.execute("SELECT * FROM class_sessions").fetchall()]
        if current_user:
            sessions = [s for s in sessions if session_visible_to_user(s, current_user)]
        students = [
            dict(r)
            for r in db.execute(
                "SELECT id, name, batch_id FROM students WHERE active = 1"
            ).fetchall()
        ]
        records = [
            dict(r)
            for r in db.execute(
                "SELECT class_id, status, student_id FROM attendance_records"
            ).fetchall()
        ]

    records_by_class: dict = {}
    for rec in records:
        key = rec.get("class_id")
        try:
            key = int(key)
        except (TypeError, ValueError):
            pass
        records_by_class.setdefault(key, []).append(rec)

    def enrolled_for_batch(batch: Optional[str]) -> list:
        if is_all_batches(batch):
            return students
        matched = [s for s in students if batches_compatible(s.get("batch_id"), batch)]
        return matched

    grouped: dict = {}
    for session in sessions:
        subject = _clean_subject_name(session.get("subject"))
        batch = session.get("batch") or ""
        class_id = session.get("id")
        enrolled = enrolled_for_batch(batch)
        class_records = records_by_class.get(class_id) or records_by_class.get(str(class_id)) or []
        present = sum(1 for r in class_records if r.get("status") in ("Present", "Late"))
        denominator = max(len(enrolled), 1)
        session_pct = round((present / denominator) * 100, 1)

        bucket = grouped.setdefault(
            subject,
            {
                "subject": subject,
                "total_classes_conducted": 0,
                "pct_sum": 0.0,
                "total_present": 0,
                "total_enrolled_seats": 0,
                "batches": set(),
            },
        )
        bucket["total_classes_conducted"] += 1
        bucket["pct_sum"] += session_pct
        bucket["total_present"] += present
        bucket["total_enrolled_seats"] += len(enrolled)
        if batch:
            bucket["batches"].add(batch)

    subjects_out = []
    for item in grouped.values():
        conducted = max(item["total_classes_conducted"], 1)
        avg_pct = round(item["pct_sum"] / conducted, 1)
        subjects_out.append(
            {
                "subject": item["subject"],
                "total_classes_conducted": item["total_classes_conducted"],
                "average_attendance_percentage": avg_pct,
                "total_present": item["total_present"],
                "total_enrolled_seats": item["total_enrolled_seats"],
                "batches": sorted(item["batches"]),
                "status": "Strong" if avg_pct >= 75 else ("Watch" if avg_pct >= 50 else "At Risk"),
            }
        )
    subjects_out.sort(key=lambda x: x["subject"])

    total_classes = len(sessions)
    overall_avg = (
        round(sum(s["average_attendance_percentage"] for s in subjects_out) / len(subjects_out), 1)
        if subjects_out
        else 0.0
    )

    today = datetime.now(TIMEZONE).strftime("%Y-%m-%d")
    weekday = datetime.now(TIMEZONE).strftime("%A")
    today_sessions = [
        s
        for s in sessions
        if (s.get("class_date") or "") == today or (not s.get("class_date") and (s.get("weekday") or "") == weekday)
    ]
    batch_overview = []
    for batch_row in listed_roster_batches():
        name = batch_row["name"]
        enrolled = enrolled_for_batch(name)
        present = 0
        for session in today_sessions:
            if not batches_compatible(session.get("batch"), name):
                continue
            class_id = session.get("id")
            class_records = records_by_class.get(class_id) or records_by_class.get(str(class_id)) or []
            present += sum(1 for r in class_records if r.get("status") in ("Present", "Late"))
        enrolled_n = len(enrolled)
        pct = round((present / enrolled_n) * 100, 1) if enrolled_n else 0.0
        batch_overview.append(
            {
                "name": name,
                "subject": batch_row.get("subject") or "",
                "learner_count": enrolled_n or batch_row.get("learner_count") or 0,
                "present_today": present,
                "percentage": pct,
            }
        )

    today_enrolled = sum(item["learner_count"] for item in batch_overview) if batch_overview else len(students)
    today_present = sum(item["present_today"] for item in batch_overview)

    density_by_date: dict[str, int] = {}
    for session in sessions:
        day = str(session.get("class_date") or "").strip()
        if day:
            density_by_date[day] = density_by_date.get(day, 0) + 1
    lecture_density_days = [
        {"date": day, "lectures": density_by_date[day]}
        for day in sorted(density_by_date.keys())
    ]

    return {
        "total_classes_conducted": total_classes,
        "overall_average_percentage": overall_avg,
        "subject_count": len(subjects_out),
        "generated_at": now(),
        "subjects": subjects_out,
        "batch_overview": batch_overview,
        "lecture_density_days": lecture_density_days,
        "today": {
            "present": today_present,
            "enrolled": today_enrolled,
            "percentage": round((today_present / today_enrolled) * 100, 1) if today_enrolled else 0.0,
        },
    }


# --- Reminders & Notifications Automation ---


@app.post("/api/reminders/trigger")
def trigger_reminders(current_user: dict = Depends(require_faculty)):
    """Manual trigger for scheduled class + assignment email jobs."""
    summary = run_scheduled_email_jobs()
    total = summary.get("class_start_reminders", 0) + summary.get("assignment_reminders", 0)
    return {
        "status": "success",
        "reminders_dispatched": total,
        "detail": summary,
    }


# --- Batch & Directory Info ---


@app.get("/api/batches")
def get_batches(current_user: dict = Depends(get_current_user)):
    batches = listed_roster_batches()
    if _is_faculty(current_user):
        return batches
    # Students only see the batches they are enrolled in, with their own subjects.
    own: dict[str, set] = {}
    for item in student_enrollments(current_user):
        label = str(item.get("batch") or "").strip()
        if label and not is_all_batches(label):
            own.setdefault(normalize_batch(label), set()).add(item["subject"])
    if str(current_user.get("batch_id") or "").strip():
        own.setdefault(normalize_batch(current_user["batch_id"]), set())
    return [
        {**batch, "subject": ",".join(sorted(own[normalize_batch(batch["name"])]))}
        for batch in batches
        if normalize_batch(batch["name"]) in own
    ]


@app.get("/api/people")
def get_people(
    current_user: dict = Depends(get_current_user),
):
    role = str((current_user or {}).get("role") or "").upper()
    if current_user and role == "STUDENT":
        return faculty_for_student(current_user)
    with connect() as db:
        rows = db.execute(
            "SELECT id, full_name, email FROM faculty WHERE active = 1"
        ).fetchall()
        return [dict(r) for r in rows]


class ThreadCreate(BaseModel):
    title: str
    body: Optional[str] = None
    scope_type: str = "public"  # public | batch | private
    batch_id: Optional[str] = None
    subject: Optional[str] = None
    recipient_faculty_id: Optional[int] = None


class ThreadMessageCreate(BaseModel):
    body: str


def _resolve_faculty_record(current_user: Optional[dict]) -> Optional[dict]:
    if not current_user:
        return None
    with connect() as db:
        if current_user.get("email"):
            row = db.execute(
                "SELECT * FROM faculty WHERE LOWER(email) = LOWER(?)",
                (current_user["email"],),
            ).fetchone()
            if row:
                return dict(row)
        try:
            fid = int(current_user.get("id"))
        except (TypeError, ValueError):
            return None
        row = db.execute("SELECT * FROM faculty WHERE id = ?", (fid,)).fetchone()
        return dict(row) if row else None


def _serialize_thread(row, message_count: int = 0, faculty_name: Optional[str] = None) -> dict:
    item = dict(row)
    item["message_count"] = message_count
    item["reply_count"] = max(message_count, 0)
    if faculty_name:
        item["recipient_faculty_name"] = faculty_name
    return item


def _thread_is_visible(thread: dict, current_user: Optional[dict], faculty_rec: Optional[dict]) -> bool:
    scope = str(thread.get("scope_type") or "public").lower()
    if scope == "public":
        return True
    if not current_user:
        return scope == "public"
    role = str(current_user.get("role") or "").upper()
    uid = str(current_user.get("id") or "")
    if scope == "batch":
        if role == "FACULTY":
            return True
        if uid and uid == str(thread.get("author_id") or ""):
            return True
        # Their own batch, or a subject and batch they are enrolled in.
        thread_batch = str(thread.get("batch_id") or "").strip()
        user_batch = str(current_user.get("batch_id") or "").strip()
        if not thread_batch or (user_batch and batches_compatible(user_batch, thread_batch)):
            return True
        return bool(thread.get("subject")) and enrollment_matches_session(
            {"subject": thread["subject"], "batch": thread_batch}, current_user
        )
    if scope == "private":
        author_id = str(thread.get("author_id") or "")
        recip = thread.get("recipient_faculty_id")
        if uid and uid == author_id:
            return True
        if faculty_rec and recip is not None and int(faculty_rec["id"]) == int(recip):
            return True
        return False
    return False


def _dispatch_thread_emails(thread: dict, poster_name: str, poster_role: str, preview: str):
    scope = str(thread.get("scope_type") or "public").lower()
    if scope == "public":
        return
    if scope == "private" and str(poster_role).upper() == "STUDENT":
        fac_id = thread.get("recipient_faculty_id")
        if not fac_id:
            return
        with connect() as db:
            fac = db.execute("SELECT email, full_name FROM faculty WHERE id = ?", (fac_id,)).fetchone()
        if fac and fac["email"]:
            NotificationService.notify_faculty_direct_message(fac["email"], thread, poster_name, preview)
        return
    if scope == "batch" and str(poster_role).upper() == "FACULTY":
        thread_subject = thread.get("subject")
        thread_batch = thread.get("batch_id") or ""
        recipients = list_recipient_students(thread_subject, thread_batch)
        if not recipients and thread_batch:
            recipients = list_recipient_students(subject=None, batch_id=thread_batch)
        logger.info(
            "Thread %s announcement recipients subject=%r batch=%r emails=%s",
            thread.get("id"),
            thread_subject,
            thread_batch,
            [r.get("email") for r in recipients],
        )
        print(
            f"Thread {thread.get('id')} announcement target emails: "
            f"{[r.get('email') for r in recipients]}",
            flush=True,
        )
        NotificationService.notify_batch_thread_announcement(recipients, thread, poster_name, preview)
        platform_subject = prefix_subject("[Announcement]", f"{thread.get('title') or 'Course update'}")
        platform_html = (
            f"<p>A new class announcement was posted in <strong>Openclass</strong>.</p>"
            f"<p><strong>{html.escape(str(thread.get('title') or 'Announcement'))}</strong></p>"
            f"<p>Batch: {html.escape(str(thread.get('batch_id') or ''))}<br>"
            f"Subject: {html.escape(str(thread.get('subject') or 'Course'))}<br>"
            f"From: {html.escape(str(poster_name))}</p>"
            f"<p>{html.escape(str(preview or ''))}</p>"
            f"<p>Open <strong>Class Threads</strong> in Openclass to read and reply.</p>"
        )
        platform_sent = _send_platform_email_to_recipients(
            recipients,
            platform_subject,
            platform_html,
            context=f"thread:{thread.get('id')}",
            category=CATEGORY_ANNOUNCEMENT,
            tags=build_email_tags(CATEGORY_ANNOUNCEMENT, thread_id=str(thread.get("id") or "")),
        )
        logger.info(
            "Thread %s platform announcement email sent %s/%s students",
            thread.get("id"),
            platform_sent,
            len(recipients),
        )


@app.get("/api/threads")
def list_threads(
    scope_type: Optional[str] = None,
    current_user: dict = Depends(get_current_user),
):
    faculty_rec = _resolve_faculty_record(current_user)
    with connect() as db:
        rows = db.execute("SELECT * FROM threads ORDER BY updated_at DESC, id DESC").fetchall()
        faculty_names = {
            r["id"]: r["full_name"]
            for r in db.execute("SELECT id, full_name FROM faculty WHERE active = 1").fetchall()
        }
        out = []
        for row in rows:
            item = dict(row)
            if scope_type and str(item.get("scope_type") or "").lower() != scope_type.lower():
                continue
            if not _thread_is_visible(item, current_user, faculty_rec):
                continue
            count = db.execute(
                "SELECT count(*) FROM thread_messages WHERE thread_id = ?",
                (item["id"],),
            ).fetchone()[0]
            recip_id = item.get("recipient_faculty_id")
            out.append(
                _serialize_thread(
                    item,
                    count,
                    faculty_names.get(recip_id) if recip_id else None,
                )
            )
        return out


@app.post("/api/threads")
def create_thread(
    payload: ThreadCreate,
    background_tasks: BackgroundTasks,
    current_user: dict = Depends(get_current_user),
):
    scope = str(payload.scope_type or "public").lower()
    if scope not in ("public", "batch", "private"):
        raise HTTPException(400, "scope_type must be public, batch, or private")
    if scope == "batch" and not payload.batch_id:
        raise HTTPException(400, "batch_id is required for batch-scoped threads")
    if scope == "private" and not payload.recipient_faculty_id:
        raise HTTPException(400, "recipient_faculty_id is required for private faculty DMs")
    if scope == "batch":
        _require_access(
            _thread_is_visible(
                {"scope_type": scope, "batch_id": payload.batch_id, "subject": payload.subject}, current_user, None
            )
        )

    author_id = str(current_user.get("id")) if current_user else None
    author_name = (current_user.get("name") if current_user else None) or "Member"
    author_role = str(current_user.get("role") or "STUDENT").upper() if current_user else "STUDENT"
    stamp = now()
    with connect() as db:
        cursor = db.execute(
            """INSERT INTO threads (
                title, body, scope_type, batch_id, subject, recipient_faculty_id,
                author_id, author_name, author_role, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                payload.title.strip(),
                (payload.body or "").strip() or None,
                scope,
                payload.batch_id if scope == "batch" else None,
                payload.subject if scope == "batch" else None,
                payload.recipient_faculty_id if scope == "private" else None,
                author_id,
                author_name,
                author_role,
                stamp,
                stamp,
            ),
        )
        thread_id = cursor.lastrowid
        row = db.execute("SELECT * FROM threads WHERE id = ?", (thread_id,)).fetchone()
        created = dict(row)
        fac_name = None
        if created.get("recipient_faculty_id"):
            fac = db.execute(
                "SELECT full_name FROM faculty WHERE id = ?",
                (created["recipient_faculty_id"],),
            ).fetchone()
            fac_name = fac["full_name"] if fac else None

    preview = (payload.body or payload.title or "").strip()
    background_tasks.add_task(_dispatch_thread_emails, created, author_name, author_role, preview)
    return _serialize_thread(created, 0, fac_name)


@app.get("/api/threads/{thread_id}")
def get_thread(
    thread_id: int,
    current_user: dict = Depends(get_current_user),
):
    faculty_rec = _resolve_faculty_record(current_user)
    with connect() as db:
        row = db.execute("SELECT * FROM threads WHERE id = ?", (thread_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Thread not found")
        thread = dict(row)
        if not _thread_is_visible(thread, current_user, faculty_rec):
            raise HTTPException(403, "You do not have access to this thread")
        messages = [
            dict(m)
            for m in db.execute(
                "SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY created_at ASC, id ASC",
                (thread_id,),
            ).fetchall()
        ]
        fac_name = None
        if thread.get("recipient_faculty_id"):
            fac = db.execute(
                "SELECT full_name FROM faculty WHERE id = ?",
                (thread["recipient_faculty_id"],),
            ).fetchone()
            fac_name = fac["full_name"] if fac else None
        result = _serialize_thread(thread, len(messages), fac_name)
        result["messages"] = messages
        return result


@app.post("/api/threads/{thread_id}/messages")
def post_thread_message(
    thread_id: int,
    payload: ThreadMessageCreate,
    background_tasks: BackgroundTasks,
    current_user: dict = Depends(get_current_user),
):
    body = (payload.body or "").strip()
    if not body:
        raise HTTPException(400, "Message body is required")
    faculty_rec = _resolve_faculty_record(current_user)
    author_id = str(current_user.get("id")) if current_user else None
    author_name = (current_user.get("name") if current_user else None) or "Member"
    author_role = str(current_user.get("role") or "STUDENT").upper() if current_user else "STUDENT"
    stamp = now()
    with connect() as db:
        row = db.execute("SELECT * FROM threads WHERE id = ?", (thread_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Thread not found")
        thread = dict(row)
        if not _thread_is_visible(thread, current_user, faculty_rec):
            raise HTTPException(403, "You do not have access to this thread")
        cursor = db.execute(
            """INSERT INTO thread_messages (thread_id, author_id, author_name, author_role, body, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (thread_id, author_id, author_name, author_role, body, stamp),
        )
        db.execute("UPDATE threads SET updated_at = ? WHERE id = ?", (stamp, thread_id))
        msg_id = cursor.lastrowid
        message = dict(db.execute("SELECT * FROM thread_messages WHERE id = ?", (msg_id,)).fetchone())

    background_tasks.add_task(_dispatch_thread_emails, thread, author_name, author_role, body)
    return message



# --- Credentials & cloud integrations ---


class CredentialIngestPayload(BaseModel):
    url: str


class IntegrationConnectPayload(BaseModel):
    platform: str
    access_token: str
    profile_url: Optional[str] = None
    account_label: Optional[str] = None


def _require_student_user(current_user: Optional[dict]) -> dict:
    if not current_user:
        raise HTTPException(status_code=401, detail="Sign in required")
    role = str(current_user.get("role") or "").upper()
    if role != "STUDENT":
        raise HTTPException(status_code=403, detail="Students only")
    return current_user


@app.get("/api/student/credentials")
def student_credentials_list(current_user: dict = Depends(get_current_user)):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    return {"credentials": list_credentials(sid), "integrations": list_integrations(sid)}


@app.post("/api/student/credentials/ingest-url")
def student_credential_ingest_url(
    payload: CredentialIngestPayload,
    current_user: dict = Depends(get_current_user),
):
    """Fetch public verification page meta-tags and store a credential card."""
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    url = (payload.url or "").strip()
    if not url or not url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Provide a valid https URL")
    if len(url) > 2000:
        raise HTTPException(status_code=400, detail="URL is too long")
    try:
        meta = extract_open_graph(url)
        card = upsert_credential(sid, meta, source="url_ingest")
        return {"credential": card, "preview": meta}
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=f"Could not fetch URL: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/student/credentials/{credential_id}")
def student_credential_delete(
    credential_id: int,
    current_user: dict = Depends(get_current_user),
):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    if not delete_credential(sid, credential_id):
        raise HTTPException(status_code=404, detail="Credential not found")
    return {"status": "deleted", "id": credential_id}


@app.post("/api/student/credentials/upload")
async def student_credential_upload(
    file: UploadFile = File(...),
    title: Optional[str] = Form(None),
    issuer: Optional[str] = Form(None),
    description: Optional[str] = Form(None),
    verify_url: Optional[str] = Form(None),
    current_user: dict = Depends(get_current_user),
):
    """Upload offline certificate files (PDF, PNG, JPG)."""
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    original = (file.filename or "certificate.pdf").strip()
    suffix = Path(original).suffix.lower()
    if suffix not in ALLOWED_UPLOAD_SUFFIX:
        raise HTTPException(status_code=400, detail="Upload a PDF, PNG, or JPG certificate")

    content = await file.read()
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="File too large (max 15MB)")
    if not content:
        raise HTTPException(status_code=400, detail="Empty file")

    import uuid as _uuid

    dest_dir = Path(UPLOAD_DIR) / "credentials" / sid
    dest_dir.mkdir(parents=True, exist_ok=True)
    stored_name = f"{_uuid.uuid4().hex}{suffix}"
    disk_path = dest_dir / stored_name
    disk_path.write_bytes(content)

    display_title = (title or "").strip() or Path(original).stem.replace("_", " ")
    card = save_local_credential(
        sid,
        disk_path=disk_path,
        original_filename=original,
        title=display_title,
        issuer=(issuer or "").strip() or None,
        description=(description or "").strip() or None,
        verify_url=(verify_url or "").strip() or None,
    )
    return {"credential": card}


@app.get("/api/student/credentials/{credential_id}/download")
def student_credential_download(
    credential_id: int,
    current_user: dict = Depends(get_current_user),
):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    card = get_credential_for_student(sid, credential_id)
    if not card or not card.get("file_path"):
        raise HTTPException(status_code=404, detail="Certificate file not found")
    path = Path(card["file_path"])
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File missing on server")
    filename = card.get("original_filename") or path.name
    media = "application/pdf"
    if path.suffix.lower() in {".png"}:
        media = "image/png"
    elif path.suffix.lower() in {".jpg", ".jpeg"}:
        media = "image/jpeg"
    return FileResponse(path, filename=filename, media_type=media)


@app.get("/api/integrations/status")
def integrations_status(current_user: dict = Depends(get_current_user)):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    connected = {row["platform"] for row in list_integrations(sid)}
    return {
        "platforms": sorted(ALLOWED_PLATFORMS),
        "connected": sorted(connected),
        "integrations": list_integrations(sid),
        "supports_oauth": {
            "github": bool(os.getenv("GITHUB_CLIENT_ID")),
            "coursera": False,
            "udemy": False,
        },
    }


@app.post("/api/integrations/connect")
def integrations_connect(
    payload: IntegrationConnectPayload,
    current_user: dict = Depends(get_current_user),
):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    platform = (payload.platform or "").lower().strip()
    if platform not in ALLOWED_PLATFORMS:
        raise HTTPException(status_code=400, detail=f"Platform must be one of: {', '.join(sorted(ALLOWED_PLATFORMS))}")
    token = (payload.access_token or "").strip()
    if not token:
        raise HTTPException(status_code=400, detail="access_token is required")
    try:
        label = validate_integration_token(platform, token, payload.profile_url)
        account_label = payload.account_label or label
        result = save_integration(
            sid,
            platform,
            token,
            account_label=account_label,
            profile_url=payload.profile_url,
        )
        return result
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/integrations/{platform}/sync")
def integrations_sync_platform(
    platform: str,
    current_user: dict = Depends(get_current_user),
):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    try:
        return sync_platform(sid, platform)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.delete("/api/integrations/{platform}")
def integrations_disconnect(
    platform: str,
    current_user: dict = Depends(get_current_user),
):
    user = _require_student_user(current_user)
    sid = resolve_student_id(user)
    disconnect_integration(sid, platform)
    return {"status": "disconnected", "platform": platform.lower()}


# --- AI & file conversion ---


class AiAskPayload(BaseModel):
    query: str
    subject: Optional[str] = None
    context: Optional[str] = None


class AiEmailDraftPayload(BaseModel):
    bullets: str
    tone: Optional[str] = "professional"


@app.post("/api/ai/ask")
def ai_ask_study(
    payload: AiAskPayload,
    current_user: dict = Depends(get_current_user),
):
    """Grounded study Q&A using lecture notes and assignment context."""
    query = (payload.query or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="query is required")
    if len(query) > 4000:
        raise HTTPException(status_code=400, detail="query is too long")

    context_body, sources = gather_study_context(
        current_user,
        subject=payload.subject,
        extra_context=payload.context,
    )
    result = gemini_study_answer(query, context_body, sources)
    return {
        "query": query,
        "answer": result.get("answer"),
        "sources": result.get("sources") or [],
        "gemini_configured": bool(result.get("configured")),
    }


@app.post("/api/ai/draft-email")
def ai_draft_email(
    payload: AiEmailDraftPayload,
    current_user: dict = Depends(get_current_user),
):
    bullets = (payload.bullets or "").strip()
    if not bullets:
        raise HTTPException(status_code=400, detail="bullets are required")
    signer = (current_user or {}).get("name") if current_user else "Openclass User"
    draft = gemini_email_draft(bullets, signer_name=signer)
    return {
        "subject": draft.get("subject"),
        "body": draft.get("body"),
        "sign_off": draft.get("sign_off"),
        "gemini_configured": bool(draft.get("configured")),
    }


@app.post("/api/tools/convert")
async def tools_convert_file(
    file: UploadFile = File(...),
    target_format: str = Form(...),
    current_user: dict = Depends(get_current_user),
):
    """Convert .docx ↔ .pdf and return a download."""
    if not current_user:
        raise HTTPException(status_code=401, detail="Sign in to use the file converter")

    target = (target_format or "").strip().lower().lstrip(".")
    original = (file.filename or "upload").strip()
    suffix = Path(original).suffix.lower()
    if suffix not in {".docx", ".pdf"}:
        raise HTTPException(status_code=400, detail="Upload a .docx or .pdf file")

    convert_dir = Path(UPLOAD_DIR) / "conversions"
    convert_dir.mkdir(parents=True, exist_ok=True)

    import uuid

    token = uuid.uuid4().hex
    src_path = convert_dir / f"src-{token}{suffix}"
    try:
        content = await file.read()
        if len(content) > 25 * 1024 * 1024:
            raise HTTPException(status_code=400, detail="File too large (max 25MB)")
        src_path.write_bytes(content)

        out_path, out_name = convert_document(src_path, target, convert_dir)
        return FileResponse(
            out_path,
            filename=out_name,
            media_type=(
                "application/pdf"
                if target == "pdf"
                else "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            ),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("File conversion failed: %s", exc)
        raise HTTPException(status_code=500, detail="Conversion failed") from exc
    finally:
        try:
            if src_path.exists():
                src_path.unlink()
        except OSError:
            pass


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "mode": APP_MODE,
        "google_meet_creation_allowed": MEET_CREATION_ALLOWED,
        "email_delivery_enabled": EMAIL_DELIVERY_ENABLED,
        "gemini_configured": get_genai_client() is not None,
        "timestamp": now(),
    }


# --- Static Frontend Serving ---

frontend_dir = ROOT / "frontend"
if not frontend_dir.exists():
    frontend_dir.mkdir(parents=True, exist_ok=True)

app.mount("/", StaticFiles(directory=frontend_dir, html=True), name="frontend")