/**
 * Openclass — Interactive Backend-to-Frontend Binding
 * Single-Page Reactive Client with Live API Integration
 */

(function () {
  "use strict";

  // --- State Architecture ---
  const state = {
    token: localStorage.getItem("openclass_token") || null,
    user: JSON.parse(localStorage.getItem("openclass_user") || "null"),
    currentTab: "Dashboard",
    role: "student", // "faculty" | "student"
    classes: [],
    assignments: [],
    batches: [],
    people: [],
    submissions: [],
    notes: [],
    notesSearch: "",
    notesSubjectFilter: "All",
    activeModal: null, // "assignment_create" | "assignment_edit" | "assignment_submit" | "submissions_view" | "sudden_class" | "upload_timetable" | "manage_batches" | "thread" | "attendance_roster"
    modalData: null,
    toast: null,
    toastTimer: null,
    loading: false,
    startup: null, // null | "loading" | "error", while a saved session is being restored
    startupError: "",
    googleStatus: null, // GET /api/google/status, for people allowed to connect Google Meet
    googleResult: "", // outcome of the last connection attempt
    loginStep: "email", // "email" | "password"
    loginEmail: "",
    loginPassword: "",
    loginError: "",
    filterSearch: "",
    notificationOpen: false,
    attendanceRoster: null,   // current loaded roster { class_id, subject, roster: [] }
    attendanceLoading: false, // for roster fetch spinner
    studentAttendance: null,  // GET /api/attendance/student/{id} breakdown
    facultyAttendance: null,  // GET /api/faculty/attendance/summary
    threads: [],
    threadScopeFilter: "all",
    activeThread: null,
    threadComposeScope: "public",
    theme: localStorage.getItem("openclass_theme") || "light",
    subjects: [],
    batchesBySubject: {},
    rosterStatus: null,
    pendingTimetableFile: null,
    pendingMasterFile: null,
    enrollments: [],
    todayClasses: [],
    assignmentFilter: "all",
    aiWidgetOpen: false,
    aiMode: "study",
    aiMessages: [],
    aiLoading: false,
    aiEmailDraft: null,
    convertTarget: "pdf",
    convertFileName: "",
    convertBusy: false,
    hubConvertFile: null,
    facultyAttendanceFile: null,
    facultyAttendanceUploadBusy: false,
    submitPendingFile: null,
    credentials: [],
    integrations: [],
    credentialIngestBusy: false,
    integrationSyncBusy: null,
    certificateUploadBusy: false,
    certificateFileName: "",
    mobileNavOpen: false,
    workspaceSettings: (() => {
      try {
        const raw = localStorage.getItem("openclass_workspace_settings");
        return raw
          ? { ...{ displayName: "", notifyClassStart: true, notifyAssignments: true, googleCalendar: false, microsoft365: false }, ...JSON.parse(raw) }
          : { displayName: "", notifyClassStart: true, notifyAssignments: true, googleCalendar: false, microsoft365: false };
      } catch (e) {
        return { displayName: "", notifyClassStart: true, notifyAssignments: true, googleCalendar: false, microsoft365: false };
      }
    })(),
  };

  function persistWorkspaceSettings() {
    try {
      localStorage.setItem("openclass_workspace_settings", JSON.stringify(state.workspaceSettings));
    } catch (e) {}
  }

  function workspaceDisplayName() {
    return (
      (state.workspaceSettings && state.workspaceSettings.displayName) ||
      (state.user && state.user.name) ||
      "Member"
    );
  }

  function authHeadersOnly() {
    const h = {};
    if (state.token) h.Authorization = `Bearer ${state.token}`;
    return h;
  }

  // Plain links can't send the login token, so fetch the file and save it from memory.
  async function downloadWithLogin(url, fallbackName) {
    try {
      const res = await fetch(url, { headers: authHeadersOnly() });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || "Download failed");
      }
      const header = res.headers.get("Content-Disposition") || "";
      const encoded = header.match(/filename\*=utf-8''([^;]+)/i);
      const plain = header.match(/filename="([^"]+)"/i);
      const blobUrl = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = encoded ? decodeURIComponent(encoded[1]) : (plain ? plain[1] : (fallbackName || "download"));
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch (e) {
      showToast(`Error: ${e.message}`);
    }
  }

  document.addEventListener("click", (event) => {
    const link = event.target.closest && event.target.closest('a[download][href^="/api/"]');
    if (!link) return;
    event.preventDefault();
    downloadWithLogin(link.getAttribute("href"), link.getAttribute("download"));
  }, true); // capture phase: modals stop clicks from bubbling up

  function applyTheme() {
    const theme = state.theme === "dark" ? "dark" : "light";
    state.theme = theme;
    document.documentElement.setAttribute("data-theme", theme);
    if (document.body) document.body.setAttribute("data-theme", theme);
  }
  applyTheme();

  const OPENCLASS_LOGO_URL = "/assets/Openclass_LOGO.png";

  function askOpenclassBrandHtml(opts = {}) {
    const fab = !!opts.fab;
    const logoSize = fab ? 36 : (opts.size || 20);
    const brandClass = fab ? "oc-ask-brand oc-ask-brand--fab" : "oc-ask-brand";
    const logoClass = fab ? "oc-ask-logo oc-ask-logo--fab" : "oc-ask-logo";
    return `<span class="${brandClass}"><img src="${OPENCLASS_LOGO_URL}" alt="" class="${logoClass}" width="${logoSize}" height="${logoSize}" decoding="async" /><span class="oc-ask-label">Ask</span></span>`;
  }

  function renderFacultyAttendanceUploadPanel(compact) {
    const fname = state.facultyAttendanceFile
      ? state.facultyAttendanceFile.name
      : "No file selected";
    return `
      <section class="panel faculty-attendance-upload" style="margin-bottom: 18px; padding: ${compact ? "14px 16px" : "18px 20px"};">
        <div class="panel-head" style="padding: 0 0 12px; margin: 0;">
          <div class="panel-title">${getIcon("upload", 15)} Class attendance upload</div>
          <span class="panel-meta">CSV / Excel</span>
        </div>
        <p style="font-size: 11px; color: var(--oc-muted); margin: 0 0 12px;">
          Columns: student ID, subject code, classes attended, total classes held. Updates student dashboard percentages instantly.
        </p>
        <div class="hub-converter-row">
          <div class="upload-zone hub-convert-drop" id="faculty-attendance-drop">
            <span style="font-size: 12px; font-weight: 700;">Drop .csv or .xlsx here</span>
            <span class="tt-file-name" id="faculty-attendance-filename">${fname}</span>
            <input type="file" id="faculty-attendance-input" accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />
          </div>
          <div class="hub-converter-actions">
            <button type="button" class="primary-btn" id="btn-faculty-attendance-upload" ${state.facultyAttendanceUploadBusy ? "disabled" : ""}>
              ${state.facultyAttendanceUploadBusy ? "Uploading…" : `${getIcon("upload", 13)} Publish attendance`}
            </button>
          </div>
        </div>
      </section>
    `;
  }

  function renderAtmosphereBackdrop() {
    return `<div class="oc-atmosphere" aria-hidden="true"></div>`;
  }

  function renderOpenclassLogo(height = 40, extraClass = "") {
    const cls = ["oc-logo-mark", "oc-logo-png", extraClass].filter(Boolean).join(" ");
    return `
      <img
        class="${cls}"
        src="${OPENCLASS_LOGO_URL}"
        alt="Openclass"
        height="${height}"
        loading="eager"
        decoding="async"
      />
    `;
  }

  const HEATMAP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const HEATMAP_DOW_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  function heatmapMondayOnOrBefore(date) {
    const d = new Date(date);
    d.setHours(12, 0, 0, 0);
    const dow = d.getDay();
    const shift = dow === 0 ? -6 : 1 - dow;
    d.setDate(d.getDate() + shift);
    return d;
  }

  /** Jul–Jun academic slice: anchor from July 1 through today (e.g. Jul–Nov). */
  function heatmapSemesterStart(ref) {
    const y = ref.getFullYear();
    const month = ref.getMonth();
    if (month >= 6) {
      return new Date(y, 6, 1, 12, 0, 0, 0);
    }
    return new Date(y - 1, 6, 1, 12, 0, 0, 0);
  }

  function heatmapMonthLabelsForWeeks(weekColumns) {
    let lastMonthKey = null;
    return weekColumns.map((week) => {
      for (const cell of week) {
        if (!cell || !cell.date || cell.status === "future") continue;
        const parts = cell.date.split("-").map(Number);
        const d = parts[2];
        const m = parts[1];
        const y = parts[0];
        if (d !== 1) continue;
        const key = `${y}-${m}`;
        if (lastMonthKey === key) return "";
        lastMonthKey = key;
        return HEATMAP_MONTHS[m - 1] || "";
      }
      const monday = week[0];
      if (!monday || !monday.date || monday.status === "future") return "";
      const parts = monday.date.split("-").map(Number);
      const key = `${parts[0]}-${parts[1]}`;
      if (lastMonthKey === key) return "";
      lastMonthKey = key;
      return HEATMAP_MONTHS[parts[1] - 1] || "";
    });
  }

  function heatmapCellsToWeekColumns(cells) {
    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) {
      const slice = cells.slice(i, i + 7);
      while (slice.length < 7) {
        slice.push({ date: "", status: "future", lectures: 0 });
      }
      weeks.push(slice);
    }
    return weeks;
  }

  function heatmapCalendarCells(dayEntries) {
    const map = new Map((dayEntries || []).map((row) => [row.date, row]));
    const today = new Date();
    today.setHours(12, 0, 0, 0);

    const semesterStart = heatmapSemesterStart(today);
    const gridStart = heatmapMondayOnOrBefore(semesterStart);
    const cells = [];

    for (let cursor = new Date(gridStart); cursor <= today; cursor.setDate(cursor.getDate() + 1)) {
      const key = formatLocalYmd(cursor);
      const entry = map.get(key);
      cells.push({
        date: key,
        status: entry ? entry.status : "no_class",
        lectures: entry && entry.lectures != null ? entry.lectures : 0,
      });
    }

    const endDow = today.getDay();
    const daysAfterToday = endDow === 0 ? 0 : 7 - endDow;
    for (let i = 1; i <= daysAfterToday; i++) {
      const future = new Date(today);
      future.setDate(future.getDate() + i);
      cells.push({
        date: formatLocalYmd(future),
        status: "future",
        lectures: 0,
      });
    }

    return cells;
  }

  function studentActivityDayEntries() {
    const base = (state.studentAttendance && state.studentAttendance.heatmap_days) || [];
    const map = new Map(base.map((row) => [row.date, { ...row }]));
    (state.assignments || []).forEach((assignment) => {
      if (!assignment.has_submitted) return;
      const raw =
        (assignment.submission_details && assignment.submission_details.submitted_at) ||
        assignment.submitted_at ||
        assignment.submittedAt;
      if (!raw) return;
      const day = String(raw).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      const existing = map.get(day);
      if (existing) {
        if (existing.status === "no_class") {
          map.set(day, { date: day, status: "study", lectures: 0 });
        } else if (existing.status === "present") {
          map.set(day, { ...existing, status: "present_study" });
        }
      } else {
        map.set(day, { date: day, status: "study", lectures: 0 });
      }
    });
    return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  function formatLocalYmd(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function facultyLectureDensityDays(facultyAttendance, classes) {
    const fromApi = facultyAttendance && facultyAttendance.lecture_density_days;
    if (Array.isArray(fromApi) && fromApi.length) {
      return fromApi.map((row) => ({
        date: row.date,
        lectures: Number(row.lectures) || 0,
        status:
          Number(row.lectures) >= 3 ? "dense" : Number(row.lectures) >= 1 ? "lecture" : "no_class",
      }));
    }
    const density = {};
    (classes || []).forEach((session) => {
      const day = String(session.class_date || "").trim();
      if (!day) return;
      density[day] = (density[day] || 0) + 1;
    });
    return Object.keys(density)
      .sort()
      .map((date) => {
        const lectures = density[date];
        return {
          date,
          lectures,
          status: lectures >= 3 ? "dense" : lectures >= 1 ? "lecture" : "no_class",
        };
      });
  }

  function renderDashboardMetrics(items) {
    return `
      <div class="dashboard-metrics w-full max-w-full box-border gap-4" role="list">
        ${(items || [])
          .map(
            (m) => `
          <div class="metric-card panel oc-card-metric flex flex-col w-full max-w-full box-border" role="listitem">
            <div class="metric-icon" aria-hidden="true">${getIcon(m.icon, 17)}</div>
            <div class="metric-copy">
              <span class="metric-label">${m.label}</span>
              <strong class="metric-value">${m.value}</strong>
              ${m.hint ? '<span class="metric-hint">' + m.hint + '</span>' : ''}
            </div>
          </div>
        `
          )
          .join("")}
      </div>
    `;
  }

  function renderSemesterHeatmapPanel({
    title,
    subtitle,
    dayEntries,
    mode = "student",
    variant = "default",
  }) {
    const cells = heatmapCalendarCells(dayEntries);
    const weekColumns = heatmapCellsToWeekColumns(cells);
    const monthLabels = heatmapMonthLabelsForWeeks(weekColumns);
    const legend =
      mode === "faculty"
        ? [
            { status: "no_class", label: "No lectures" },
            { status: "lecture", label: "1–2 lectures" },
            { status: "dense", label: "3+ lectures" },
          ]
        : variant === "activity"
          ? [
              { status: "no_class", label: "No activity" },
              { status: "study", label: "Study / submit" },
              { status: "present", label: "Present" },
              { status: "present_study", label: "Class + study" },
              { status: "partial", label: "Partial" },
              { status: "absent", label: "Absent" },
            ]
          : [
              { status: "no_class", label: "No class" },
              { status: "present", label: "Present" },
              { status: "partial", label: "Partial" },
              { status: "absent", label: "Absent" },
            ];
    const panelClass = [
      "panel",
      "attendance-heatmap-panel",
      "attendance-heatmap-compact",
      variant === "activity" ? "activity-contribution-panel" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `
      <section class="${panelClass}">
        <div class="panel-head heatmap-panel-head">
          <div class="panel-title">${getIcon("calendar", 15)} ${title}</div>
          ${subtitle ? `<span class="panel-meta">${subtitle}</span>` : ""}
        </div>
        <div class="heatmap-body heatmap-body-compact">
          <div class="heatmap-contribution-layout heatmap-wispr">
            <div class="heatmap-left-rail">
              <div class="heatmap-month-corner" aria-hidden="true"></div>
              <div class="heatmap-y-labels heatmap-y-labels-grid" aria-hidden="true">
                ${HEATMAP_DOW_LABELS.map((label) => `<span class="heatmap-dow-label">${label}</span>`).join("")}
              </div>
            </div>
            <div class="heatmap-scroll heatmap-scroll-horizontal" tabindex="0">
              <div class="heatmap-scroll-track">
                <div class="heatmap-month-row" aria-hidden="true">
                  ${monthLabels
                    .map(
                      (label) => `
                    <span class="heatmap-month-slot">
                      ${label ? `<span class="heatmap-month-text">${label}</span>` : ""}
                    </span>
                  `
                    )
                    .join("")}
                </div>
                <div class="heatmap-grid-github activity-contribution-grid" role="img" aria-label="${title}">
                  ${weekColumns
                    .map(
                      (week) => `
                    <div class="heatmap-week-col">
                      ${week
                        .map((cell) => {
                          const isFuture = cell.status === "future";
                          const tip = isFuture
                            ? ""
                            : `${cell.date}: ${cell.status.replace(/_/g, " ")}${
                                cell.lectures ? ` · ${cell.lectures} lecture(s)` : ""
                              }`;
                          return `<span class="heatmap-cell heatmap-${cell.status}${isFuture ? " heatmap-future" : ""}"${
                            tip ? ` title="${tip}"` : ""
                          }${cell.date ? ` data-date="${cell.date}"` : ""}></span>`;
                        })
                        .join("")}
                    </div>
                  `
                    )
                    .join("")}
                </div>
              </div>
            </div>
          </div>
          <div class="heatmap-legend heatmap-legend-compact">
            ${legend
              .map(
                (item) => `
              <span class="heatmap-legend-item">
                <span class="heatmap-cell heatmap-${item.status} heatmap-legend-swatch"></span>
                ${item.label}
              </span>
            `
              )
              .join("")}
          </div>
        </div>
      </section>
    `;
  }

  function toggleTheme() {
    state.theme = state.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("openclass_theme", state.theme);
    } catch (e) {}
    applyTheme();
    render();
  }

  if (state.user && state.user.role) {
    const roleUpper = state.user.role.toUpperCase();
    state.role = roleUpper === "FACULTY" ? "faculty" : "student";
  }

  function cleanSubjectName(raw) {
    if (!raw) return "";
    return String(raw)
      .replace(/\s*[\(\[]\s*(?:batch\s*)?b?\s*\d+(?:\s*of\s*\d+)?\s*[\)\]]\s*$/i, "")
      .replace(/\s*[-–]\s*(?:batch\s*)?b?\s*\d+(?:\s*of\s*\d+)?\s*$/i, "")
      .replace(/\s+(CS-[0-9][A-Z0-9]*|[A-Z]{2,3}-[0-9][A-Z0-9]*)$/i, "")
      .replace(/^[\s\-]+|[\s\-]+$/g, "")
      .trim() || String(raw).trim();
  }

  function extractBatchFromLabel(raw) {
    const text = String(raw || "");
    const ofMatch = text.match(/\b(?:batch\s*|b\s*)?(\d+)\s*(?:of|\/)\s*\d+\b/i);
    if (ofMatch) return `Batch ${ofMatch[1]}`;
    const numbered = text.match(/\b(?:batch[\s\-]*|b[\s\-]*)(\d+)\b/i);
    if (numbered) return `Batch ${numbered[1]}`;
    return "";
  }

  function subjectsMatch(left, right) {
    const a = cleanSubjectName(left).toLowerCase();
    const b = cleanSubjectName(right).toLowerCase();
    if (!a || !b) return false;
    return a === b || a.includes(b) || b.includes(a);
  }

  function normalizeBatch(batchName) {
    const raw = String(batchName || "").trim().toLowerCase();
    if (!raw) return "";
    if (raw === "all batches" || raw === "all" || raw === "*") return "ALL";
    const ofMatch = raw.match(/\b(?:batch\s*|b\s*)?(\d+)\s*(?:of|\/)\s*\d+\b/i);
    if (ofMatch) return `B${ofMatch[1]}`;
    const numbered = raw.match(/\b(?:batch[\s\-]*|b[\s\-]*)(\d+)\b/i);
    if (numbered) return `B${numbered[1]}`;
    const program = raw.match(/\b([a-z]{1,6})[\s\-]*(\d+)([a-z])?\b/i);
    if (program) return `B${program[2]}`;
    const compact = raw.replace(/[^a-z0-9]+/g, "");
    const compactMatch = compact.match(/^(?:batch|b)?(\d+)$/);
    if (compactMatch) return `B${compactMatch[1]}`;
    return compact || raw;
  }

  function batchesMatch(left, right) {
    const a = normalizeBatch(left);
    const b = normalizeBatch(right);
    return a === "ALL" || b === "ALL" || (a && b && a === b);
  }

  function normalizeGridTime(value) {
    const text = String(value || "").trim();
    if (!text || !text.includes(":")) return text;
    const parts = text.split(":");
    const hour = Number(parts[0]);
    const minute = Number(parts[1]);
    if (Number.isNaN(hour) || Number.isNaN(minute)) return text;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }

  function enrollmentBatchLabel(enr) {
    return String(enr.batch || extractBatchFromLabel(enr.raw || enr.subject) || "").trim();
  }

  function sessionMatchesEnrollment(session, enr) {
    if (!subjectsMatch(session.subject, enr.subject) && !subjectsMatch(session.subject, enr.raw)) {
      return false;
    }
    const sessionBatch = String(session.batch || extractBatchFromLabel(session.subject) || "").trim();
    const enrollBatch = enrollmentBatchLabel(enr);
    if (!sessionBatch || normalizeBatch(sessionBatch) === "ALL") return true;
    if (!enrollBatch) return true;
    return batchesMatch(sessionBatch, enrollBatch) || batchesMatch(session.subject, enrollBatch);
  }

  function applyViewerProfile(payload) {
    if (!payload || !state.user) return;
    if (payload.viewer_batch) state.user.batch_id = payload.viewer_batch;
    if (payload.viewer_name) state.user.name = payload.viewer_name;
    try {
      localStorage.setItem("openclass_user", JSON.stringify(state.user));
    } catch (e) {}
  }

  function assignmentsForViewer(list) {
    const items = Array.isArray(list) ? list : [];
    const role = String((state.user && state.user.role) || "").toUpperCase();
    if (role !== "STUDENT") return items;
    const enrollments = state.enrollments || [];
    if (!enrollments.length) return items;
    return items.filter((item) => enrollments.some((enr) => {
      const subjectOk = !item.subject || subjectsMatch(item.subject, enr.subject) || subjectsMatch(item.subject, enr.raw);
      const batchOk = !item.batch_id || normalizeBatch(item.batch_id) === "ALL"
        || batchesMatch(item.batch_id, enr.batch)
        || batchesMatch(item.batch_id, enr.subject)
        || batchesMatch(item.batch_id, enr.raw);
      return subjectOk && batchOk;
    }));
  }

  function uniqueSubjectList(items = []) {
    const seen = new Set();
    const options = [];
    (items || []).forEach((label) => {
      const value = String(label || "").trim();
      if (!value) return;
      const key = value.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      options.push(value);
    });
    return options;
  }

  function getClassesSubjects() {
    if ((state.subjects || []).length) {
      return uniqueSubjectList(state.subjects);
    }
    const extras = [];
    (state.classes || []).forEach((c) => extras.push(cleanSubjectName(c.subject)));
    (state.assignments || []).forEach((item) => extras.push(cleanSubjectName(item.subject)));
    return uniqueSubjectList(extras);
  }

  function facultyNoteSubjects() {
    if ((state.subjects || []).length) {
      return uniqueSubjectList(state.subjects);
    }
    const extras = [];
    (state.classes || []).forEach((item) => extras.push(cleanSubjectName(item.subject)));
    (state.assignments || []).forEach((item) => extras.push(cleanSubjectName(item.subject)));
    (state.notes || []).forEach((item) => extras.push(cleanSubjectName(item.subject)));
    return uniqueSubjectList(extras);
  }

  function escapeAttr(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;");
  }

  function subjectSelectOptions(selected) {
    const list = getClassesSubjects();
    const placeholder = list.length ? "Select course subject..." : "No ingested subjects yet";
    const opts = [`<option value="" ${selected ? "" : "selected"} disabled>${placeholder}</option>`];
    list.forEach((subject) => {
      const isSelected = selected && String(selected).toLowerCase() === String(subject).toLowerCase();
      opts.push(`<option value="${escapeAttr(subject)}" ${isSelected ? "selected" : ""}>${escapeAttr(subject)}</option>`);
    });
    return opts.join("");
  }

  function batchSelectOptions(batches, selected, enabled = true) {
    if (!enabled) {
      return `<option value="" selected disabled>Select a course subject first</option>`;
    }
    const list = (batches && batches.length) ? batches : ["All Batches"];
    const preferred = selected || "All Batches";
    return list.map((batch) => {
      const preferredCanon = normalizeBatch(preferred);
      const isSelected = preferredCanon === "ALL"
        ? normalizeBatch(batch) === "ALL"
        : batchesMatch(batch, preferred);
      return `<option value="${escapeAttr(batch)}" ${isSelected ? "selected" : ""}>${escapeAttr(batch)}</option>`;
    }).join("");
  }

  // --- Microsoft OIDC JWT Handoff ---
  // After a real Azure AD callback, the backend sets a 30-second cookie `ms_jwt_handoff`.
  // We read it here, store it as our auth token, then delete the cookie.
  (function handleMsHandoff() {
    const cookieVal = document.cookie
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith("ms_jwt_handoff="));

    if (cookieVal) {
      const token = cookieVal.split("=").slice(1).join("=");
      if (token) {
        // Decode JWT payload to get user info (no crypto verification needed — backend already signed it)
        try {
          const parts = token.split(".");
          const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
          state.token = token;
          state.user = {
            id: payload.user_id,
            email: payload.email,
            name: payload.name,
            role: payload.role,
            batch_id: payload.batch_id || null,
          };
          const roleUpper = (payload.role || "STUDENT").toUpperCase();
          state.role = roleUpper === "FACULTY" ? "faculty" : "student";
          localStorage.setItem("openclass_token", token);
          localStorage.setItem("openclass_user", JSON.stringify(state.user));
        } catch (e) {
          console.error("MS JWT handoff decode error", e);
        }
      }
      // Expire the handoff cookie immediately
      document.cookie = "ms_jwt_handoff=;expires=" + new Date(0).toUTCString() + ";path=/";
    }

    // Read ms_error from URL query params (set by backend on OAuth failure)
    const urlParams = new URLSearchParams(window.location.search);
    const msError = urlParams.get("ms_error");
    if (msError && !state.token) {
      state.loginError = "Microsoft SSO failed: " + decodeURIComponent(msError);
      // Clean the URL
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    // Result of connecting the Google Meet account (set by /auth/google/callback)
    const googleResult = urlParams.get("google");
    if (googleResult) {
      state.googleResult = googleResult;
      if (state.token) state.currentTab = "Workspace Settings";
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    // Clean ms_sso=1 from URL if login succeeded
    if (urlParams.get("ms_sso") && state.token) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  })();

  // --- SVG Icons ---
  function getIcon(name, size = 16, className = "") {
    const s = size;
    const icons = {
      dashboard: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg>`,
      calendar: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>`,
      assignment: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect><path d="M9 14l2 2 4-4"></path></svg>`,
      threads: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>`,
      hub: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`,
      people: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`,
      video: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"></polygon><rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect></svg>`,
      search: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`,
      bell: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>`,
      plus: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
      close: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
      check: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
      upload: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>`,
      edit: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>`,
      trash: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`,
      clock: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`,
      sparkles: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path></svg>`,
      sun: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"></path></svg>`,
      moon: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 14.5A8.5 8.5 0 1 1 9.5 3 7 7 0 0 0 21 14.5z"></path></svg>`,
      logout: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>`,
      arrowRight: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline></svg>`,
      download: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
      shield: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>`,
      fileText: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>`,
      attendance: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"></path><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
      trophy: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8"></path><path d="M12 17v4"></path><path d="M7 4h10v5a5 5 0 0 1-10 0V4z"></path><path d="M5 4H3v2a4 4 0 0 0 4 4"></path><path d="M19 4h2v2a4 4 0 0 1-4 4"></path></svg>`,
      menu: `<svg width="${s}" height="${s}" class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>`
    };
    return icons[name] || "";
  }

  // --- API Client Layer ---
  const api = {
    headers() {
      const h = { "Content-Type": "application/json" };
      if (state.token) {
        h["Authorization"] = `Bearer ${state.token}`;
      }
      return h;
    },

    async login(email, password) {
      state.loading = true;
      state.loginError = "";
      render();
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password })
        }).catch(() => {
          throw new Error("Can't reach Openclass. Check your connection and try again.");
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(typeof data.detail === "string" ? data.detail : "Something went wrong. Please try again.");
        }
        state.token = data.access_token;
        state.user = data.user;
        state.role = data.user.role.toLowerCase();
        localStorage.setItem("openclass_token", state.token);
        localStorage.setItem("openclass_user", JSON.stringify(state.user));
        state.loginStep = "email";
        state.loginEmail = "";
        showToast(`Welcome back, ${state.user.name}! (${state.user.role})`);
        await api.loadDashboardData();
      } catch (err) {
        state.loginError = err.message;
      } finally {
        state.loginPassword = "";
        state.loading = false;
        render();
      }
    },

    async microsoftSso() {
      // Check if real Azure AD credentials are configured on the backend
      state.loading = true;
      state.loginError = "";
      render();
      try {
        const statusRes = await fetch("/api/auth/ms-status");
        const statusData = await statusRes.json();

        if (!statusRes.ok || !statusData.configured) {
          throw new Error("Microsoft sign-in is not configured on this server.");
        }

        // Real Azure AD OIDC — redirect browser to backend start URL
        showToast("Redirecting to Microsoft login…");
        window.location.href = "/auth/microsoft/start";
      } catch (err) {
        state.loginError = err.message;
      } finally {
        state.loading = false;
        render();
      }
    },

    logout() {
      state.token = null;
      state.user = null;
      state.classes = [];
      state.assignments = [];
      state.batches = [];
      state.people = [];
      state.submissions = [];
      state.notes = [];
      state.notesSearch = "";
      state.notesSubjectFilter = "All";
      state.activeModal = null;
      state.modalData = null;
      state.loginError = "";
      state.filterSearch = "";
      state.notificationOpen = false;
      state.attendanceRoster = null;
      state.studentAttendance = null;
      state.facultyAttendance = null;
      state.googleStatus = null;
      state.googleResult = "";
      state.enrollments = [];
      state.todayClasses = [];
      state.threads = [];
      state.threadScopeFilter = "all";
      state.activeThread = null;
      state.threadComposeScope = "public";

      // Clear all local and session storage
      try {
        localStorage.removeItem("openclass_token");
        localStorage.removeItem("openclass_user");
        localStorage.clear();
        sessionStorage.clear();
      } catch (e) {
        console.error("Storage clear error", e);
      }

      // Expire session cookies
      try {
        document.cookie.split(";").forEach((c) => {
          document.cookie = c
            .replace(/^ +/, "")
            .replace(/=.*/, "=;expires=" + new Date().toUTCString() + ";path=/");
        });
      } catch { }

      // Reset URL to clean base path
      try {
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch { }

      showToast("Signed out successfully from Openclass.");
      render();
    },

    studentId() {
      const user = state.user || {};
      return user.roll_no || user.roster_id || user.student_id || user.id || null;
    },

    async loadStudentAttendance(opts) {
      if (!state.token) return;
      try {
        let res = await fetch("/api/student/attendance", { headers: api.headers(), ...opts });
        if (!res.ok) {
          const sid = api.studentId();
          if (!sid) return;
          res = await fetch(`/api/attendance/student/${encodeURIComponent(sid)}`, {
            headers: api.headers(), ...opts
          });
        }
        if (res.ok) state.studentAttendance = await res.json();
      } catch (e) {
        console.warn("Student attendance fetch failed", e);
      }
    },

    async loadFacultyAttendanceSummary(opts) {
      if (!state.token || String(state.user?.role || "").toUpperCase() !== "FACULTY") return;
      try {
        const res = await fetch("/api/faculty/attendance/summary", {
          headers: api.headers(), ...opts
        });
        if (res.ok) state.facultyAttendance = await res.json();
      } catch (e) {
        console.warn("Faculty attendance summary fetch failed", e);
      }
    },

    async loadThreads(opts) {
      if (!state.token) return;
      try {
        const res = await fetch("/api/threads", { headers: api.headers(), ...opts });
        if (res.ok) state.threads = await res.json();
      } catch (e) {
        console.warn("Threads fetch failed", e);
      }
    },

    async loadThread(threadId) {
      try {
        const res = await fetch(`/api/threads/${threadId}`, { headers: api.headers() });
        if (!res.ok) throw new Error("Could not open thread");
        state.activeThread = await res.json();
        render();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      }
    },

    async createThread(payload) {
      state.loading = true;
      render();
      try {
        const res = await fetch("/api/threads", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not create thread");
        const scope = payload.scope_type;
        if (scope === "private") {
          showToast(`Private message sent to faculty · email alert queued`);
        } else if (scope === "batch") {
          showToast(`Batch thread posted · enrolled students will be notified if this is a faculty announcement`);
        } else {
          showToast(`Public thread started: "${data.title}"`);
        }
        state.activeModal = null;
        state.threadComposeScope = "public";
        await api.loadThreads();
        state.activeThread = data;
      } catch (e) {
        showToast(`Error: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    },

    async postThreadMessage(threadId, body) {
      try {
        const res = await fetch(`/api/threads/${threadId}/messages`, {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({ body })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not send message");
        await api.loadThread(threadId);
        await api.loadThreads();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      }
    },

    async loadDashboardData(opts) {
      if (!state.token) return;
      try {
        const isStudent = String(state.user?.role || "").toUpperCase() === "STUDENT";
        const classUrl = isStudent ? "/api/student/dashboard" : "/api/classes";
        const [clsRes, assignRes, batchRes, peopleRes, notesRes] = await Promise.all([
          fetch(classUrl, { headers: api.headers(), ...opts }),
          fetch("/api/assignments", { headers: api.headers(), ...opts }),
          fetch("/api/batches", { headers: api.headers(), ...opts }),
          fetch("/api/people", { headers: api.headers(), ...opts }),
          fetch("/api/notes", { headers: api.headers(), ...opts })
        ]);
        if (clsRes.ok) {
          const payload = await clsRes.json();
          state.classes = Array.isArray(payload) ? payload : (payload.classes || payload.sessions || []);
          if (!Array.isArray(payload)) {
            if (Array.isArray(payload.enrollments)) state.enrollments = payload.enrollments;
            if (Array.isArray(payload.today)) state.todayClasses = payload.today;
            if (payload.attendance) state.studentAttendance = payload.attendance;
            if (payload.student && state.user) {
              if (payload.student.roll_no) state.user.roll_no = payload.student.roll_no;
              if (payload.student.batch_id) state.user.batch_id = payload.student.batch_id;
              if (payload.student.name) state.user.name = payload.student.name;
              try { localStorage.setItem("openclass_user", JSON.stringify(state.user)); } catch (e) {}
            }
          }
          state.classes = enrolledSessions(state.classes);
        }
        if (assignRes.ok) state.assignments = assignmentsForViewer(await assignRes.json());
        if (batchRes.ok) state.batches = await batchRes.json();
        if (peopleRes.ok) state.people = await peopleRes.json();
        if (notesRes && notesRes.ok) state.notes = await notesRes.json();
        await api.loadSubjects(opts);
        await api.loadRosterStatus(opts);
        await api.loadStudentAttendance(opts);
        await api.loadFacultyAttendanceSummary(opts);
        await api.loadThreads(opts);
        if (isStudent) await api.loadCredentials(opts);
        return true;
      } catch (e) {
        console.error("Data fetch error", e);
        return false;
      }
    },

    async loadCredentials(opts) {
      if (!state.token) return;
      try {
        const res = await fetch("/api/student/credentials", { headers: api.headers(), ...opts });
        if (!res.ok) return;
        const data = await res.json();
        state.credentials = data.credentials || [];
        state.integrations = data.integrations || [];
      } catch (e) {
        console.warn("Credentials fetch failed", e);
      }
    },

    async ingestCredentialUrl(url) {
      state.credentialIngestBusy = true;
      render();
      try {
        const res = await fetch("/api/student/credentials/ingest-url", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({ url }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not ingest URL");
        await api.loadCredentials();
        showToast("Credential card added");
        return data.credential;
      } finally {
        state.credentialIngestBusy = false;
        render();
      }
    },

    async connectIntegration(platform, accessToken, profileUrl) {
      state.loading = true;
      render();
      try {
        const res = await fetch("/api/integrations/connect", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({
            platform,
            access_token: accessToken,
            profile_url: profileUrl || null,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Connect failed");
        showToast(`${platform} connected`);
        await api.loadCredentials();
      } finally {
        state.loading = false;
        render();
      }
    },

    async syncIntegration(platform) {
      state.integrationSyncBusy = platform;
      render();
      try {
        const res = await fetch(`/api/integrations/${encodeURIComponent(platform)}/sync`, {
          method: "POST",
          headers: api.headers(),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Sync failed");
        showToast(`Synced ${data.imported || 0} credential(s) from ${platform}`);
        await api.loadCredentials();
      } finally {
        state.integrationSyncBusy = null;
        render();
      }
    },

    async uploadCredential(file, fields = {}) {
      state.certificateUploadBusy = true;
      render();
      try {
        const fd = new FormData();
        fd.append("file", file);
        if (fields.title) fd.append("title", fields.title);
        if (fields.issuer) fd.append("issuer", fields.issuer);
        if (fields.description) fd.append("description", fields.description);
        if (fields.verify_url) fd.append("verify_url", fields.verify_url);
        const res = await fetch("/api/student/credentials/upload", {
          method: "POST",
          headers: authHeadersOnly(),
          body: fd,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Upload failed");
        await api.loadCredentials();
        showToast("Certificate saved to My Achievements");
        return data.credential;
      } finally {
        state.certificateUploadBusy = false;
        state.certificateFileName = "";
        render();
      }
    },

    async openCredentialDownload(credentialId) {
      const res = await fetch(`/api/student/credentials/${credentialId}/download`, {
        headers: authHeadersOnly(),
      });
      if (!res.ok) throw new Error("Could not open certificate file");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    },

    async deleteCredential(credentialId) {
      try {
        const res = await fetch(`/api/student/credentials/${credentialId}`, {
          method: "DELETE",
          headers: api.headers(),
        });
        if (!res.ok) throw new Error("Could not remove credential");
        await api.loadCredentials();
        showToast("Credential removed");
        render();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      }
    },

    async aiAsk(query, subject) {
      state.aiLoading = true;
      render();
      try {
        const res = await fetch("/api/ai/ask", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({
            query,
            subject: subject || null,
            context: state.filterSearch || null,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "AI request failed");
        return data;
      } finally {
        state.aiLoading = false;
      }
    },

    async aiDraftEmail(bullets) {
      state.aiLoading = true;
      render();
      try {
        const res = await fetch("/api/ai/draft-email", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({ bullets, tone: "professional" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not draft email");
        return data;
      } finally {
        state.aiLoading = false;
      }
    },

    async uploadFacultyAttendance(file) {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/faculty/upload-attendance", {
        method: "POST",
        headers: authHeadersOnly(),
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || "Attendance upload failed");
      return data;
    },

    async convertDocument(file, targetFormat) {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("target_format", targetFormat);
      const res = await fetch("/api/tools/convert", {
        method: "POST",
        headers: authHeadersOnly(),
        body: fd,
      });
      if (!res.ok) {
        let detail = "Conversion failed";
        try {
          const data = await res.json();
          detail = data.detail || detail;
        } catch (e) {}
        throw new Error(detail);
      }
      return res.blob();
    },

    async createAssignment(payload, file) {
      state.loading = true;
      render();
      try {
        const formData = new FormData();
        formData.append("title", payload.title);
        formData.append("subject", payload.subject);
        formData.append("batch_id", payload.batch_id);
        formData.append("deadline", payload.deadline);
        formData.append("description", payload.description || "");
        if (file) {
          formData.append("assignment_file", file);
        }
        const headers = api.headers();
        delete headers["Content-Type"];
        const res = await fetch("/api/assignments", {
          method: "POST",
          headers,
          body: formData
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Failed to create assignment");
        showToast(`Assignment "${data.title}" posted · Email blast dispatched to ${data.batch_id}!`);
        state.activeModal = null;
        await api.loadDashboardData();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    },

    async updateAssignment(id, payload) {
      state.loading = true;
      render();
      try {
        const res = await fetch(`/api/assignments/${id}`, {
          method: "PUT",
          headers: api.headers(),
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Failed to update assignment");
        showToast(`Assignment portal updated · Deadline extended!`);
        state.activeModal = null;
        await api.loadDashboardData();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    },

    async deleteAssignment(id) {
      if (!confirm("Are you sure you want to delete this assignment portal?")) return;
      try {
        const res = await fetch(`/api/assignments/${id}`, {
          method: "DELETE",
          headers: api.headers()
        });
        if (!res.ok) throw new Error("Delete failed");
        showToast("Assignment portal removed.");
        await api.loadDashboardData();
        render();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      }
    },

    async submitAssignment(assignmentId, file, options = {}) {
      state.loading = true;
      render();
      try {
        let uploadFile = file;
        const name = (file && file.name) || "";
        const lower = name.toLowerCase();
        let convertTarget = options.convertTarget || null;
        if (options.convertAndSubmit) {
          if (lower.endsWith(".docx")) convertTarget = "pdf";
          else if (lower.endsWith(".pdf")) convertTarget = "docx";
        }
        if (convertTarget === "pdf" && lower.endsWith(".docx")) {
          const blob = await api.convertDocument(file, "pdf");
          const base = name.replace(/\.[^.]+$/, "");
          uploadFile = new File([blob], `${base}.pdf`, { type: "application/pdf" });
        } else if (convertTarget === "docx" && lower.endsWith(".pdf")) {
          const blob = await api.convertDocument(file, "docx");
          const base = name.replace(/\.[^.]+$/, "");
          uploadFile = new File(
            [blob],
            `${base}.docx`,
            { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }
          );
        }
        const formData = new FormData();
        formData.append("file", uploadFile);
        formData.append("student_id", String(state.user.id));

        const res = await fetch(`/api/assignments/${assignmentId}/submit`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${state.token}`
          },
          body: formData
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Submission upload failed");
        showToast(`Submission uploaded successfully: ${uploadFile.name}`);
        state.activeModal = null;
        await api.loadDashboardData();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    },

    async viewSubmissions(assignmentId) {
      try {
        const res = await fetch(`/api/assignments/${assignmentId}/submissions`, {
          headers: api.headers()
        });
        if (!res.ok) throw new Error("Could not load submissions");
        state.submissions = await res.json();
        state.activeModal = "submissions_view";
        render();
      } catch (e) {
        showToast(`Error: ${e.message}`);
      }
    },

    async loadGoogleStatus() {
      try {
        const res = await fetch("/api/google/status", { headers: api.headers() });
        state.googleStatus = res.ok ? await res.json() : { can_connect: false };
      } catch (e) {
        state.googleStatus = { can_connect: false };
      }
      if (state.currentTab === "Workspace Settings" && state.googleStatus.can_connect) render();
    },

    async connectGoogle() {
      try {
        const res = await fetch("/api/google/connect", { method: "POST", headers: api.headers() });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not start the Google connection");
        window.location.href = data.url;
      } catch (e) {
        showToast(`Error: ${e.message}`);
      }
    },

    async scheduleSuddenClass(payload) {
      // Drawing the page again (pop-up messages do too) would empty the form, so errors show inside it.
      const submitBtn = document.querySelector("#form-sudden-class button[type=submit]");
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await fetch("/api/classes/sudden", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Scheduling failed");
        showToast(`Sudden lecture scheduled · ${data.meeting_url ? "Meeting link added" : "No meeting link yet"}`);
        state.activeModal = null;
        await api.loadDashboardData();
        render();
      } catch (e) {
        const errorText = document.getElementById("sudden-class-error");
        if (errorText) errorText.textContent = e.message;
        if (submitBtn) submitBtn.disabled = false;
      }
    },

    async loadSubjects(opts) {
      try {
        const res = await fetch("/api/subjects", { headers: api.headers(), ...opts });
        if (!res.ok) return;
        const data = await res.json();
        const list = Array.isArray(data) ? data : (data.subjects || []);
        state.subjects = uniqueSubjectList(list.map((item) => (
          typeof item === "string" ? item : (item.subject || item.name || "")
        )));
      } catch (e) {
        console.warn("Could not load ingested subjects", e);
      }
    },

    async loadRosterStatus(opts) {
      try {
        const res = await fetch("/api/roster/status", { headers: api.headers(), ...opts });
        if (!res.ok) return;
        state.rosterStatus = await res.json();
        applyViewerProfile(state.rosterStatus);
      } catch (e) {
        console.warn("Could not load roster status", e);
      }
    },

    async loadBatchesForSubject(subject) {
      const key = String(subject || "").trim();
      if (!key) return [];
      if (state.batchesBySubject[key]) return state.batchesBySubject[key];
      try {
        const res = await fetch(`/api/subjects/batches?subject=${encodeURIComponent(key)}`, {
          headers: api.headers()
        });
        if (!res.ok) return ["All Batches"];
        const data = await res.json();
        const batches = Array.isArray(data.batches) && data.batches.length ? data.batches : ["All Batches"];
        if (!batches.includes("All Batches")) batches.unshift("All Batches");
        state.batchesBySubject[key] = batches;
        return batches;
      } catch (e) {
        console.warn("Could not load batches for subject", e);
        return ["All Batches"];
      }
    },

    async uploadTimetable(file) {
      const payloadFile = file || state.pendingTimetableFile;
      if (!payloadFile) {
        showToast("Select Time Table.xlsx first.");
        return;
      }
      state.pendingTimetableFile = payloadFile;
      state.loading = true;
      render();
      try {
        const formData = new FormData();
        formData.append("file", payloadFile);
        if (state.pendingMasterFile) formData.append("master_file", state.pendingMasterFile);
        formData.append("schedule_type", "weekly");
        const headers = {};
        if (state.token) headers.Authorization = `Bearer ${state.token}`;
        const res = await fetch("/api/ingest-timetable", {
          method: "POST",
          headers,
          body: formData
        });
        let data = {};
        try {
          data = await res.json();
        } catch (parseErr) {
          data = {};
        }
        if (!res.ok) {
          const detail = data.detail;
          const message = typeof detail === "string" ? detail : (data.message || "Upload failed");
          throw new Error(message);
        }
        showToast(`Timetable ingested: ${data.filename || payloadFile.name} · ${data.classes_detected || 0} sessions mapped.`);
        state.activeModal = null;
        state.pendingTimetableFile = null;
        state.pendingMasterFile = null;
        state.batchesBySubject = {};
        await api.loadDashboardData();
      } catch (e) {
        showToast(`Timetable ingest failed: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    },

    async triggerReminders() {
      state.loading = true;
      render();
      try {
        const res = await fetch("/api/reminders/trigger", {
          method: "POST",
          headers: api.headers()
        });
        const data = await res.json();
        showToast(`Deadline reminders dispatched to pending batch students! (${data.reminders_dispatched} sent)`);
      } catch (e) {
        showToast(`Reminder trigger failed: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    },

    async saveMeetingLink(sessionId, meetingUrl) {
      const res = await fetch(`/api/classes/${sessionId}/meeting-link`, {
        method: "PUT",
        headers: api.headers(),
        body: JSON.stringify({ meeting_url: meetingUrl })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Could not save the link");
      const session = state.classes.find((c) => Number(c.id) === Number(sessionId));
      if (session) Object.assign(session, { meeting_url: data.meeting_url, meeting_service: data.meeting_service });
      return data;
    },

    async attendanceCheckIn(sessionId, sessionData) {
      // Called when a student clicks Join
      try {
        const user = state.user || {};
        const sid = String(api.studentId() || "std-001");
        await fetch("/api/attendance/check-in", {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({
            student_id: sid,
            student_name: user.name || null,
            batch_id: user.batch_id || null,
            class_id: Number(sessionId)
          })
        });
        await api.loadStudentAttendance();
      } catch (e) {
        console.warn("Attendance check-in error (non-blocking):", e.message);
      }
    },

    async loadSessionRoster(classId) {
      state.attendanceLoading = true;
      render();
      try {
        const res = await fetch(`/api/attendance/session/${classId}`, {
          headers: api.headers()
        });
        if (!res.ok) throw new Error("Could not load attendance roster");
        state.attendanceRoster = await res.json();
        state.activeModal = "attendance_roster";
      } catch (e) {
        showToast(`Roster error: ${e.message}`);
      } finally {
        state.attendanceLoading = false;
        render();
      }
    },

    async saveAttendanceOverrides(classId, overrides) {
      state.loading = true;
      render();
      try {
        const res = await fetch(`/api/attendance/session/${classId}/override`, {
          method: "POST",
          headers: api.headers(),
          body: JSON.stringify({ overrides })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Override failed");
        showToast(`Attendance finalized · ${data.overrides_applied} records saved.`);
        await api.loadFacultyAttendanceSummary();
        // Refresh roster in modal
        await api.loadSessionRoster(classId);
      } catch (e) {
        showToast(`Error: ${e.message}`);
      } finally {
        state.loading = false;
        render();
      }
    }
  };

  function showToast(msg) {
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toast = msg;
    render();
    state.toastTimer = setTimeout(() => {
      state.toast = null;
      render();
    }, 3800);
  }

  // --- Date Formatting Helpers ---
  function formatDeadline(isoString) {
    if (!isoString) return "No deadline set";
    try {
      const dt = new Date(isoString);
      return dt.toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return isoString;
    }
  }

  async function handleUploadNotes(event) {
    event.preventDefault();
    const form = event.target;
    if (!form) return;

    const formData = new FormData(form);
    const title = String(formData.get("title") || "").trim();
    const subject = String(formData.get("subject") || "").trim();
    const file = formData.get("file");

    if (!title || !subject || !(file instanceof File) || !file.name) {
      showToast("Please provide a title, subject, and file.");
      return;
    }

    const specialization = String(formData.get("specialization") || "").trim();
    if (!specialization) {
      formData.delete("specialization");
    }

    state.loading = true;
    render();
    try {
      const res = await fetch("/api/faculty/notes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.token}`
        },
        body: formData
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Failed to upload lecture notes");
      const queued = data.emails_queued != null ? data.emails_queued : 0;
      showToast(`Lecture notes "${data.title || title}" posted · ${queued} student email(s) queued`);
    } catch (e) {
      showToast(`Error: ${e.message}`);
    } finally {
      state.loading = false;
      render();
    }
  }

  function ensureNotesFilterStyles() {
    let style = document.getElementById("notes-filter-styles");
    if (!style) {
      style = document.createElement("style");
      style.id = "notes-filter-styles";
      document.head.appendChild(style);
    }
    style.textContent = `
      .notes-filter-bar {
        display: flex;
        flex-direction: column;
        gap: 12px;
        margin: 2px 0 16px;
        padding: 14px 16px;
        border-radius: 14px;
        background: rgba(255, 255, 255, 0.025);
        border: 1px solid rgba(147, 133, 204, 0.16);
      }
      .notes-search-wrap {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 9px 14px;
        border-radius: 10px;
        background: var(--oc-card);
        border: 1px solid var(--oc-border);
        transition: border-color 0.15s, box-shadow 0.15s;
      }
      .notes-search-wrap:focus-within {
        border-color: rgba(167, 139, 250, 0.6);
        box-shadow: 0 0 0 3px rgba(167, 139, 250, 0.15);
      }
      .notes-search-wrap svg { opacity: 0.6; flex-shrink: 0; }
      #notes-search-input {
        flex: 1;
        background: transparent;
        border: 0;
        outline: none;
        color: var(--oc-text);
        font-size: 13px;
        font-family: inherit;
      }
      #notes-search-input::placeholder { color: var(--oc-muted); }
      #notes-subject-filters {
        display: flex;
        gap: 7px;
        overflow-x: auto;
        scrollbar-width: none;
        padding-bottom: 2px;
      }
      #notes-subject-filters::-webkit-scrollbar { display: none; }
      .notes-subject-pill {
        flex-shrink: 0;
        border: 1px solid #cbd5e1;
        background: var(--oc-card);
        color: var(--oc-text);
        border-radius: 999px;
        padding: 6px 14px;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.01em;
        cursor: pointer;
        font-family: inherit;
        transition: all 0.15s ease;
      }
      .notes-subject-pill:hover {
        color: var(--oc-text);
        border-color: #7c3aed;
        background: rgba(124, 58, 237, 0.08);
      }
      .notes-subject-pill.active {
        background: #7c3aed;
        border-color: #7c3aed;
        color: #ffffff;
        box-shadow: none;
      }
      .knowledge-hub-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr));
        gap: 16px;
        margin-top: 16px;
        width: 100%;
        max-width: 100%;
        box-sizing: border-box;
      }
      @media (max-width: 767px) {
        .knowledge-hub-grid {
          grid-template-columns: 1fr;
        }
        .notes-filter-bar > div[style*="flex-wrap"] {
          flex-direction: column !important;
          align-items: stretch !important;
        }
        .hub-results-count {
          white-space: normal !important;
        }
      }
      .hub-resource-card {
        background: linear-gradient(145deg, #1f1d2f, #151322);
        border: 1px solid rgba(167, 139, 250, 0.22);
        border-radius: 10px;
        padding: 18px 20px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        min-height: 195px;
        color: #f8fafc;
        transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
      }
      .hub-resource-card:hover {
        transform: translateY(-2px);
        border-color: rgba(167, 139, 250, 0.45);
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.28), 0 0 18px rgba(167, 139, 250, 0.12);
      }
      .hub-card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .hub-file-badge {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 3px 8px;
        border-radius: 6px;
        font-size: 9px;
        font-weight: 700;
        font-family: var(--app-font-mono);
        letter-spacing: 0.05em;
      }
      .hub-card-body {
        margin: 12px 0 14px;
        flex: 1;
      }
      .hub-card-title {
        font-size: 13px;
        font-weight: 700;
        color: #f8fafc;
        margin: 0 0 6px;
        line-height: 1.35;
      }
      .hub-card-filename {
        font-size: 10px;
        color: #cbd5e1;
        font-family: var(--app-font-mono);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        display: flex;
        align-items: center;
        gap: 5px;
        margin-bottom: 8px;
        opacity: 0.85;
      }
      .hub-card-meta {
        font-size: 10px;
        color: #cbd5e1;
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
      }
      .hub-meta-item {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      .hub-card-footer {
        border-top: 1px solid rgba(147, 133, 204, 0.12);
        padding-top: 12px;
        margin-top: auto;
      }
      .hub-download-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        width: 100%;
        padding: 8px 12px;
        border-radius: 8px;
        background: rgba(167, 139, 250, 0.12);
        border: 1px solid rgba(167, 139, 250, 0.28);
        color: #f8fafc;
        font-size: 10px;
        font-weight: 700;
        text-decoration: none;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .hub-download-btn:hover {
        background: linear-gradient(135deg, #795bd0, #5c48b2);
        border-color: #a78bfa;
        color: #ffffff;
        box-shadow: 0 4px 14px rgba(121, 91, 208, 0.4);
      }
    `;
  }

  function getFileBadgeInfo(filename) {
    const ext = String(filename || "").split(".").pop().toLowerCase();
    if (ext === "pdf") {
      return { label: "PDF", color: "#ff8b7b", bg: "rgba(255, 107, 107, 0.15)", border: "rgba(255, 107, 107, 0.3)" };
    } else if (ext === "pptx" || ext === "ppt") {
      return { label: "SLIDES", color: "#fca34d", bg: "rgba(252, 163, 77, 0.15)", border: "rgba(252, 163, 77, 0.3)" };
    } else if (ext === "xlsx" || ext === "xls" || ext === "csv") {
      return { label: "SHEET", color: "#61d7da", bg: "rgba(97, 215, 218, 0.15)", border: "rgba(97, 215, 218, 0.3)" };
    } else if (ext === "docx" || ext === "doc") {
      return { label: "DOC", color: "#a78bfa", bg: "rgba(167, 139, 250, 0.15)", border: "rgba(167, 139, 250, 0.3)" };
    } else {
      return { label: "RESOURCE", color: "#a78bfa", bg: "rgba(167, 139, 250, 0.15)", border: "rgba(167, 139, 250, 0.3)" };
    }
  }

  function notesSubjectOptions() {
    return ["All"].concat(getClassesSubjects());
  }

  function renderNotesSubjectPills() {
    const row = document.getElementById("notes-subject-filters");
    if (!row) return;
    const active = state.notesSubjectFilter || "All";
    row.innerHTML = notesSubjectOptions().map((subject) => {
      const isActive = subject.toLowerCase() === String(active).toLowerCase();
      return `<button type="button" class="notes-subject-pill${isActive ? " active" : ""}" data-subject="${subject}">${subject}</button>`;
    }).join("");
  }

  function filteredStudentNotes() {
    const query = String(state.notesSearch || "").trim().toLowerCase();
    const subjectFilter = String(state.notesSubjectFilter || "All");
    return (state.notes || []).filter((note) => {
      const title = String(note.title || "").toLowerCase();
      const filename = String(note.original_filename || "").toLowerCase();
      const faculty = String(note.faculty_name || "").toLowerCase();
      const spec = String(note.specialization || "").toLowerCase();
      const matchesQuery = !query || title.includes(query) || filename.includes(query) || faculty.includes(query) || spec.includes(query);

      const noteSubject = String(note.subject || "").toLowerCase();
      const targetSubject = subjectFilter.toLowerCase();
      const matchesSubject =
        !subjectFilter ||
        targetSubject === "all" ||
        noteSubject === targetSubject ||
        (targetSubject === "investments" && (noteSubject.includes("investment") || title.includes("invest"))) ||
        noteSubject.includes(targetSubject);

      return matchesQuery && matchesSubject;
    });
  }

  function renderNotesGridContent(notes) {
    if (!(state.notes || []).length) {
      return `
        <div class="panel" style="grid-column: 1 / -1; padding: 48px 24px; text-align: center; color: var(--oc-muted);">
          <div style="display: inline-flex; align-items: center; justify-content: center; width: 48px; height: 48px; border-radius: 50%; background: rgba(167, 139, 250, 0.12); color: #a78bfa; margin-bottom: 12px;">
            ${getIcon("hub", 24)}
          </div>
          <h3 style="color: var(--oc-text); font-size: 14px; margin-bottom: 6px;">Course Repository is Empty</h3>
          <p style="font-size: 11px; max-width: 420px; margin: 0 auto;">No lecture notes or course resources have been uploaded to the repository yet.</p>
        </div>
      `;
    }

    if (!notes.length) {
      return `
        <div class="panel" style="grid-column: 1 / -1; padding: 48px 24px; text-align: center; color: var(--oc-muted);">
          <div style="display: inline-flex; align-items: center; justify-content: center; width: 48px; height: 48px; border-radius: 50%; background: rgba(255, 107, 107, 0.1); color: #ff8b7b; margin-bottom: 12px;">
            ${getIcon("search", 24)}
          </div>
          <h3 style="color: var(--oc-text); font-size: 14px; margin-bottom: 6px;">No Matching Resources</h3>
          <p style="font-size: 11px; max-width: 420px; margin: 0 auto;">No documents match "${state.notesSearch || state.notesSubjectFilter}". Try adjusting your search query or subject filter.</p>
          <div style="margin-top: 14px;">
            <button type="button" class="secondary-btn" id="btn-reset-notes-filter">Reset Filters</button>
          </div>
        </div>
      `;
    }

    return notes.map((note) => {
      const fileName = note.original_filename || "Download resource";
      const faculty = note.faculty_name || "Course Lead";
      const spec = note.specialization ? `Batch ${note.specialization}` : "All Batches";
      const posted = note.created_at ? formatDeadline(note.created_at) : "";
      const href = `/api/notes/${note.id}/file`;
      const badge = getFileBadgeInfo(fileName);

      return `
        <article class="hub-resource-card">
          <div class="hub-card-header">
            <div class="hub-file-badge" style="background: ${badge.bg}; color: ${badge.color}; border: 1px solid ${badge.border};">
              ${getIcon("fileText", 12)}
              <span>${badge.label}</span>
            </div>
            <span class="status-pill">${note.subject || "Coursework"}</span>
          </div>

          <div class="hub-card-body">
            <h3 class="hub-card-title" title="${note.title || "Lecture notes"}">${note.title || "Lecture notes"}</h3>
            <div class="hub-card-filename" title="${fileName}">
              ${getIcon("fileText", 11)} <span>${fileName}</span>
            </div>
            <div class="hub-card-meta">
              <span class="hub-meta-item">${getIcon("people", 11)} ${faculty}</span>
              <span class="hub-meta-item">${getIcon("sparkles", 10)} ${spec}</span>
              ${posted ? `<span class="hub-meta-item">${getIcon("clock", 10)} ${posted}</span>` : ""}
            </div>
          </div>

          <div class="hub-card-footer">
            <a class="hub-download-btn" href="${href}" download="${fileName}" title="Download ${fileName}">
              ${getIcon("download", 13)}
              <span>Download Resource</span>
            </a>
          </div>
        </article>
      `;
    }).join("");
  }

  function renderFilteredStudentNotes() {
    const container = document.getElementById("student-notes-container");
    if (!container) return;
    const notes = filteredStudentNotes();
    container.innerHTML = renderNotesGridContent(notes);

    const countEl = document.querySelector(".hub-results-count");
    if (countEl) {
      countEl.innerHTML = `Showing <strong>${notes.length}</strong> of <strong>${(state.notes || []).length}</strong> resources`;
    }

    const resetBtn = document.getElementById("btn-reset-notes-filter");
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        state.notesSearch = "";
        state.notesSubjectFilter = "All";
        const searchInput = document.getElementById("notes-search-input");
        if (searchInput) searchInput.value = "";
        renderNotesSubjectPills();
        renderFilteredStudentNotes();
      });
    }
  }

  function bindNotesFilterBar() {
    ensureNotesFilterStyles();
    const search = document.getElementById("notes-search-input");
    const pills = document.getElementById("notes-subject-filters");
    const clearBtn = document.getElementById("btn-clear-notes-search");

    if (search) {
      search.value = state.notesSearch || "";
      search.addEventListener("input", () => {
        state.notesSearch = search.value;
        renderFilteredStudentNotes();
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.notesSearch = "";
        if (search) search.value = "";
        renderFilteredStudentNotes();
      });
    }
    if (pills) {
      pills.addEventListener("click", (event) => {
        const btn = event.target.closest(".notes-subject-pill");
        if (!btn) return;
        state.notesSubjectFilter = btn.dataset.subject || "All";
        pills.querySelectorAll(".notes-subject-pill").forEach((pill) => {
          pill.classList.toggle("active", pill === btn);
        });
        renderFilteredStudentNotes();
      });
    }
  }

  async function loadStudentNotes(subject, specialization) {
    const container = document.getElementById("student-notes-container");
    if (!container) return;

    ensureNotesFilterStyles();
    if (subject) state.notesSubjectFilter = subject;

    const params = new URLSearchParams();
    if (specialization) params.set("specialization", specialization);
    const query = params.toString();

    try {
      const res = await fetch(query ? `/api/notes?${query}` : "/api/notes", {
        headers: api.headers()
      });
      if (!res.ok) throw new Error("Could not load lecture notes");
      state.notes = await res.json();
      renderNotesSubjectPills();
      renderFilteredStudentNotes();
    } catch (e) {
      if (container) {
        container.innerHTML = `<p style="font-size: 11px; color: #ff8b7b;">Could not load lecture notes.</p>`;
      }
      console.error(e);
    }
  }

  // --- Render System ---
  function render() {
    const root = document.getElementById("app");
    if (!root) return;

    applyTheme();

    if (!state.token || !state.user) {
      const focusedId = document.activeElement && document.activeElement.id;
      root.innerHTML = renderLogin();
      bindLoginEvents();
      const refocus = focusedId && document.getElementById(focusedId);
      if (refocus && root.contains(refocus)) focusLoginField(refocus);
      return;
    }

    if (state.startup) {
      root.innerHTML = renderStartup();
      const retry = document.getElementById("btn-startup-retry");
      if (retry) retry.addEventListener("click", restoreSession);
      return;
    }

    root.innerHTML = renderWorkspace();
    bindWorkspaceEvents();
  }

  // --- Restoring a saved session ---
  const STARTUP_TIMEOUT_MS = 20000;

  function renderStartup() {
    const failed = state.startup === "error";
    return `
      <div style="min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 24px 16px; box-sizing: border-box; text-align: center;">
        ${renderOpenclassLogo(52, "oc-logo-login")}
        ${failed ? `
          <p role="alert" style="margin: 0; font-size: 15px; color: var(--oc-text);">${escapeHtml(state.startupError)}</p>
          <button type="button" class="primary-btn" id="btn-startup-retry" style="padding: 10px 20px; font-size: 14px;">Try again</button>
        ` : `
          <p role="status" style="margin: 0; display: flex; align-items: center; gap: 10px; font-size: 15px; color: var(--oc-muted);">
            <span class="spinner" aria-hidden="true" style="border-color: var(--oc-border); border-top-color: var(--oc-purple);"></span>
            Loading your classes…
          </p>
        `}
      </div>
    `;
  }

  async function restoreSession() {
    state.startup = "loading";
    state.startupError = "";
    render();

    const controller = new AbortController();
    // no-store: otherwise, after refreshing a slow page, the browser can queue these
    // requests behind the abandoned ones for up to 20 seconds.
    const opts = { signal: controller.signal, cache: "no-store" };
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Openclass is taking too long to respond. Please try again."));
        controller.abort(); // cancel what's still open, or it would hold up the retry
      }, STARTUP_TIMEOUT_MS);
    });
    const unreachable = "Can't reach Openclass. Check your connection and try again.";

    const load = async () => {
      // Most data endpoints answer 200 even for an expired token, so check the token itself first.
      const me = await fetch("/api/auth/me", { headers: api.headers(), ...opts })
        .catch(() => { throw new Error(unreachable); });
      if (me.status === 401) return false;
      if (!me.ok) throw new Error("Something went wrong on our side. Please try again.");
      if (!(await api.loadDashboardData(opts))) throw new Error(unreachable);
      return true;
    };

    try {
      const accepted = await Promise.race([load(), timeout]);
      if (!accepted) {
        state.token = null;
        state.user = null;
        localStorage.removeItem("openclass_token");
        localStorage.removeItem("openclass_user");
        state.loginError = "Your session has expired. Please sign in again.";
      }
      state.startup = null;
    } catch (err) {
      state.startup = "error";
      state.startupError = err.message;
    } finally {
      clearTimeout(timer);
      render();
    }
  }

  // --- 1. Login Component ---
  function renderLogin() {
    const onPassword = state.loginStep === "password";
    const busy = state.loading ? "disabled" : "";
    const invalid = state.loginError ? `aria-invalid="true" aria-describedby="login-error"` : "";
    return `
      <div class="login-screen oc-think">
        ${renderAtmosphereBackdrop()}
        <div class="login-bg-rings" aria-hidden="true">
          <span class="login-ring login-ring-a"></span>
          <span class="login-ring login-ring-b"></span>
          <span class="login-ring login-ring-c"></span>
        </div>
        <main class="login-card">
          <div class="login-brand">
            ${renderOpenclassLogo(52, "oc-logo-login").replace('decoding="async"', 'decoding="sync"') /* no blink on redraw */}
            <div class="login-title">Openclass</div>
          </div>

          <h1 class="login-heading">Which class is next?</h1>
          <p class="login-sub">Sign in to find out.</p>

          <form id="form-login" novalidate aria-busy="${state.loading}">
            ${onPassword ? `
              <div class="login-account">
                <span class="login-account-email">${escapeHtml(state.loginEmail)}</span>
                <button type="button" class="login-change" id="btn-login-change" aria-label="Change email" ${busy}>Change</button>
              </div>
              <input type="email" name="username" autocomplete="username" value="${escapeHtml(state.loginEmail)}" hidden readonly />
              <label class="field-label" for="login-password">Password</label>
              <input id="login-password" name="password" type="password" class="field-input" autocomplete="current-password"
                value="${escapeHtml(state.loginPassword)}" ${invalid} ${busy} />
            ` : `
              <label class="field-label" for="login-email">College email</label>
              <input id="login-email" name="username" type="email" class="field-input" autocomplete="username" inputmode="email"
                autocapitalize="none" spellcheck="false" value="${escapeHtml(state.loginEmail)}" ${invalid} ${busy} />
            `}

            ${state.loginError ? `<p class="login-error" id="login-error" role="alert">${escapeHtml(state.loginError)}</p>` : ""}

            <button type="submit" class="primary-btn login-submit" ${busy}>
              ${state.loading ? `<span class="spinner" aria-hidden="true"></span> Signing in…` : (onPassword ? "Sign in" : "Continue")}
            </button>
          </form>

          <div class="login-divider">or sign in with</div>
          <div class="login-sso">
            <button type="button" class="sso-btn sso-google" id="btn-sso-google" aria-label="Sign in with Google" title="Google" ${busy}>
              <svg width="20" height="20" aria-hidden="true" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>
            </button>
            <button type="button" class="sso-btn sso-ms" id="btn-sso-ms" aria-label="Sign in with Microsoft" title="Microsoft" ${busy}>
              <svg width="20" height="20" aria-hidden="true" viewBox="0 0 24 24"><rect x="1" y="1" width="10" height="10" fill="#F25022"/><rect x="13" y="1" width="10" height="10" fill="#7FBA00"/><rect x="1" y="13" width="10" height="10" fill="#00A4EF"/><rect x="13" y="13" width="10" height="10" fill="#FFB900"/></svg>
            </button>
          </div>
        </main>
      </div>
      ${renderToast()}
    `;
  }

  function focusLoginField(el) {
    if (!el) return;
    el.focus();
    // Setting the value again moves the cursor to the end of the text.
    if (el.tagName === "INPUT") { const text = el.value; el.value = ""; el.value = text; }
  }

  function showLoginStep(step, error = "") {
    state.loginStep = step;
    state.loginPassword = "";
    state.loginError = error;
    render();
    focusLoginField(document.getElementById(step === "password" ? "login-password" : "login-email"));
  }

  function bindLoginEvents() {
    const emailInput = document.getElementById("login-email");
    const passwordInput = document.getElementById("login-password");

    // Keep typed text in state so a re-render (such as a toast closing) never wipes it.
    if (emailInput) emailInput.addEventListener("input", () => { state.loginEmail = emailInput.value; });
    if (passwordInput) passwordInput.addEventListener("input", () => { state.loginPassword = passwordInput.value; });

    document.getElementById("form-login").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.loading) return;
      if (state.loginStep === "email") {
        state.loginEmail = emailInput.value.trim();
        if (!state.loginEmail) return showLoginStep("email", "Enter your college email.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@.]+$/.test(state.loginEmail)) {
          return showLoginStep("email", "Enter a valid email, like name@college.edu.");
        }
        return showLoginStep("password");
      }
      state.loginPassword = passwordInput.value;
      if (!state.loginPassword) return showLoginStep("password", "Enter your password.");
      await api.login(state.loginEmail, state.loginPassword);
      if (!state.token) showLoginStep("password", state.loginError);
    });

    const btnChange = document.getElementById("btn-login-change");
    if (btnChange) btnChange.addEventListener("click", () => showLoginStep("email"));

    // The server has no Google sign-in yet: /api/google/connect only connects Google Meet.
    document.getElementById("btn-sso-google").addEventListener("click", () => {
      state.loginError = "Google sign-in isn't available yet. Use your college email instead.";
      render();
    });
    document.getElementById("btn-sso-ms").addEventListener("click", () => api.microsoftSso());
  }

  function shouldShowThreadQuickAction() {
    const userRole = String((state.user && state.user.role) || "STUDENT").toUpperCase();
    const tab = state.currentTab;
    if (userRole === "FACULTY") {
      return tab === "Dashboard";
    }
    const threadTabs = new Set(["Dashboard", "Class Threads"]);
    return threadTabs.has(tab);
  }

  // --- 2. Main Workspace Layout ---
  function renderWorkspace() {
    const user = state.user || {};
    const userRole = (user.role || "STUDENT").toUpperCase();
    const isActualFaculty = userRole === "FACULTY";
    state.role = isActualFaculty ? "faculty" : "student";

    const isFaculty = state.role === "faculty";
    const initials = (user.name || "User").split(" ").map((n) => n[0]).join("").slice(0, 2).toUpperCase();

    const navItems = isFaculty
      ? [
        { label: "Dashboard", icon: "dashboard" },
        { label: "Timetable & Attendance", icon: "calendar" },
        { label: "Attendance Analytics", icon: "attendance" },
        { label: "Assignments & Sessions", icon: "assignment" },
        { label: "Class Threads", icon: "threads" },
        { label: "Knowledge Hub", id: "knowledge-hub", icon: "hub" },
        { label: "People", icon: "people" }
      ]
      : [
        { label: "Dashboard", icon: "dashboard" },
        { label: "My Timetable", icon: "calendar" },
        { label: "Attendance", icon: "attendance" },
        { label: "Assignments", icon: "assignment" },
        { label: "Class Threads", icon: "threads" },
        { label: "Knowledge Hub", id: "knowledge-hub", icon: "hub" },
        { label: "My Achievements", id: "my-achievements", icon: "trophy" },
        { label: "People", icon: "people" }
      ];

    // Ensure valid currentTab for role
    const validTabs = ["Dashboard", "My Timetable", "Attendance", "Timetable & Attendance", "Attendance Analytics", "Assignments", "Assignments & Sessions", "Class Threads", "People", "Knowledge Hub", "knowledge-hub", "My Achievements", "my-achievements"];
    if (!validTabs.includes(state.currentTab) && state.currentTab !== "Workspace Settings") {
      state.currentTab = "Dashboard";
    }

    const showThreadQuickAction = shouldShowThreadQuickAction();

    return `
      <div class="shell w-full max-w-full box-border${showThreadQuickAction ? " oc-has-thread-fab" : ""}">
        ${renderAtmosphereBackdrop()}
        <div class="sidebar-backdrop oc-drawer-backdrop z-40${state.mobileNavOpen ? " visible" : ""}" id="sidebar-backdrop" aria-hidden="${state.mobileNavOpen ? "false" : "true"}"></div>
        <!-- Sidebar -->
        <aside
          class="sidebar oc-mobile-drawer z-50${state.mobileNavOpen ? " open translate-x-0" : ""}"
          id="app-sidebar"
          aria-label="Main navigation"
        >
          <div class="sidebar-logo-wrap">
            ${renderOpenclassLogo(40, "oc-logo-sidebar")}
            <span class="sidebar-brand-name">Openclass</span>
          </div>
          <div class="nav-label">Workspace</div>
          <nav class="nav-list oc-drawer-nav flex flex-col" aria-label="workspace navigation">
            ${navItems
        .map(
          (item) => {
            const tabKey = item.id || item.label;
            const isActive =
              state.currentTab === item.label ||
              state.currentTab === tabKey ||
              (item.label === "Knowledge Hub" && (state.currentTab === "knowledge-hub" || state.currentTab === "Knowledge Hub")) ||
              (item.label === "My Achievements" && (state.currentTab === "my-achievements" || state.currentTab === "My Achievements"));
            return `
                    <button class="nav-item ${isActive ? "active" : ""}" data-tab="${tabKey}">
                      ${getIcon(item.icon, 16)}
                      <span>${item.label}</span>
                    </button>
                  `;
          }
        )
        .join("")}
          </nav>

          <div style="margin-top: 26px;" class="nav-label">System</div>
          <button class="nav-item ${state.currentTab === "Workspace Settings" ? "active" : ""}" data-tab="Workspace Settings">
            ${getIcon("sparkles", 16)}
            <span>Workspace Settings</span>
          </button>

          <!-- Sidebar Footer with User Profile & Prominent Sign Out Button -->
          <div class="sidebar-footer">
            <div class="profile">
              <div class="avatar">${initials}</div>
              <div class="profile-copy">
                <div class="profile-name">${user.name || "Member"}</div>
                <div class="profile-role">${isActualFaculty ? "Course Coordinator" : `Student · ${user.batch_id || "Enrolled batch"}`}</div>
              </div>
            </div>
            <button class="sidebar-signout-btn" id="btn-sidebar-signout" title="Sign out of Openclass">
              ${getIcon("logout", 14)}
              <span>Sign Out</span>
            </button>
          </div>
        </aside>

        <!-- Main Body -->
        <main class="main w-full max-w-full box-border">
          <!-- Topbar -->
          <header class="topbar reducto-topbar oc-topbar flex flex-wrap items-center justify-between gap-2 w-full max-w-full box-border">
            <div class="oc-topbar-start flex flex-wrap items-center gap-2 min-w-0 flex-1 box-border">
              <button type="button" class="mobile-menu oc-mobile-nav-btn" id="btn-mobile-nav" aria-label="Open navigation menu" aria-expanded="${state.mobileNavOpen}">
                ${getIcon("menu", 18)}
              </button>
              <div class="reducto-brand min-w-0">
                ${renderOpenclassLogo(40, "oc-logo-topbar")}
                <span class="reducto-brand-name">Openclass</span>
                ${!isFaculty ? `<span class="topbar-greeting">${personalizedGreeting(user)}</span>` : ""}
              </div>
            </div>

            <div class="top-actions oc-topbar-actions flex flex-wrap items-center justify-end gap-2 w-full max-w-full box-border">
              <div class="command-search flex-1 min-w-0 w-full sm:w-auto box-border">
                ${getIcon("search", 13)}
                <input
                  type="text"
                  id="knowledge-search"
                  placeholder="${isFaculty ? "Search classes & rosters" : "Search your knowledge"}"
                  value="${state.filterSearch}"
                  class="command-search-input"
                  style="background: transparent; border: 0; color: inherit; font-size: 12px; outline: none; flex: 1; min-width: 0; width: 100%;"
                />
              </div>

              <div class="oc-topbar-trailing flex flex-wrap items-center gap-2">
                <button type="button" class="theme-toggle-btn" id="btn-theme-toggle" title="Toggle theme" aria-label="Toggle theme">
                  ${state.theme === "dark" ? getIcon("sun", 15) : getIcon("moon", 15)}
                </button>

                <div class="avatar" title="${user.name} (${user.role})">${initials}</div>

                <button class="topbar-signout-btn" id="btn-topbar-signout" title="Sign out of Openclass">
                  ${getIcon("logout", 13)}
                  <span class="topbar-signout-label">Sign Out</span>
                </button>
              </div>
            </div>
          </header>

          <!-- Dynamic Content -->
          <div class="content oc-page-content w-full max-w-full box-border oc-view-stack">
            ${renderTabContent()}
          </div>

          <div class="oc-workspace-actions w-full max-w-full box-border${showThreadQuickAction ? "" : " oc-workspace-actions--ai-only"}" aria-label="Quick actions">
            ${showThreadQuickAction ? `
              <button type="button" class="primary-btn oc-fab-action" id="btn-floating-action">
                ${isActualFaculty ? getIcon("video", 14) : getIcon("plus", 14)}
                ${isActualFaculty ? "Schedule sudden class" : "Start new thread"}
              </button>
            ` : ""}
            ${renderFloatingAiWidget()}
          </div>
        </main>
      </div>

      <!-- Active Modal -->
      ${renderActiveModal()}

      <!-- Success / Alert Toast -->
      ${renderToast()}
    `;
  }

  function renderFloatingAiWidget() {
    const open = state.aiWidgetOpen;
    const mode = state.aiMode || "study";
    const messages = state.aiMessages || [];
    return `
      <div class="oc-ai-widget w-full max-w-full box-border${open ? " open" : ""}" id="oc-ai-widget">
        ${open ? `
          <motionless class="oc-ai-panel panel">
            <div class="oc-ai-head">
              <motionless class="oc-ai-title-wrap">
                ${askOpenclassBrandHtml({ size: 20 })}
              </motionless>
              <div class="oc-ai-mode-tabs">
                <button type="button" class="oc-ai-mode${mode === "study" ? " active" : ""}" data-ai-mode="study">Study</button>
                <button type="button" class="oc-ai-mode${mode === "email" ? " active" : ""}" data-ai-mode="email">Email</button>
              </div>
              <button type="button" class="icon-btn oc-ai-close" id="btn-ai-close" aria-label="Close">${getIcon("close", 14)}</button>
            </div>
            <div class="oc-ai-messages" id="oc-ai-messages">
              ${messages.length
                ? messages.map((m) => `
                  <div class="oc-ai-msg oc-ai-msg-${m.role}">
                    <div class="oc-ai-msg-body">${m.html || m.text}</div>
                    ${m.sources && m.sources.length ? `
                      <div class="oc-ai-sources">
                        ${m.sources.slice(0, 4).map((s) => `<span class="status-pill">${s.type === "assignment" ? "Assignment" : "Note"}: ${s.title}</span>`).join("")}
                      </div>
                    ` : ""}
                  </div>
                `).join("")
                : `<p class="oc-ai-empty">${mode === "email" ? "Paste bullet points for a professional email draft." : "Ask about deadlines, lecture notes, or concepts from your Knowledge Hub."}</p>`}
            </div>
            ${mode === "email" && state.aiEmailDraft ? `
              <div class="oc-ai-draft panel" style="margin: 0 12px 10px; padding: 12px; font-size: 11px;">
                <div><strong>Subject:</strong> ${escapeHtml(state.aiEmailDraft.subject || "")}</div>
                <pre style="white-space: pre-wrap; margin: 8px 0 0; font-family: inherit; color: var(--oc-text);">${escapeHtml(state.aiEmailDraft.body || "")}</pre>
              </div>
            ` : ""}
            <form class="oc-ai-form" id="form-ai-chat">
              <textarea
                id="ai-input"
                class="field-input"
                rows="${mode === "email" ? 3 : 2}"
                placeholder="${mode === "email" ? "• Ask placement cell to reschedule interview\\n• Mention batch PGDM-A" : "Ask a study question…"}"
                required
              ></textarea>
              <button type="submit" class="primary-btn" ${state.aiLoading ? "disabled" : ""}>
                ${state.aiLoading ? "Thinking…" : (mode === "email" ? "Draft email" : "Ask")}
              </button>
            </form>
          </motionless>
        ` : ""}
        <button type="button" class="primary-btn oc-ai-fab" id="btn-ai-widget-toggle" aria-expanded="${open}" aria-label="Ask Openclass">
          ${askOpenclassBrandHtml({ fab: true })}
        </button>
      </div>
    `.replace(/<motionless/g, "<div").replace(/<\/motionless>/g, "</div>");
  }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatAiAnswer(text) {
    return escapeHtml(text).replace(/\n/g, "<br>");
  }

  function renderGoogleMeetSettings() {
    const google = state.googleStatus;
    if (!google || !google.can_connect) return "";
    const results = {
      connected: "Google account connected.",
      cancelled: "Google connection cancelled.",
      not_allowed: "Your account is not allowed to connect Google.",
      invalid: "That connection attempt expired or was already used. Please try again.",
      failed: "Google could not complete the connection. Please try again.",
    };
    const states = {
      connected: "Connected, but not in use: faculty add meeting links to classes themselves.",
      not_connected: "Not connected, and not needed: faculty add meeting links to classes themselves.",
      reconnect: "The connection has expired or was removed. Connect the account again.",
      unknown: "Could not reach Google to check the connection.",
      not_ready: `Not ready. Missing on the server: ${(google.missing || []).join(", ")}`,
    };
    const result = Object.hasOwn(results, state.googleResult) ? results[state.googleResult] : "";
    return `
      <section class="panel settings-section" id="google-meet-settings">
        <div class="panel-head" style="padding: 14px 18px;"><div class="panel-title">Google Meet</div></div>
        <div class="settings-body">
          ${result ? `<p role="status" style="font-size: 12px; font-weight: 600; margin: 0 0 8px;">${result}</p>` : ""}
          <p style="font-size: 12px; color: var(--oc-muted); margin: 0 0 12px;">${escapeHtml(states[google.state] || states.unknown)}</p>
          <button type="button" class="primary-btn" id="btn-connect-google" ${google.state === "not_ready" ? "disabled" : ""}>
            ${google.state === "connected" ? "Connect a different account" : "Connect Google Meet"}
          </button>
        </div>
      </section>
    `;
  }

  function renderWorkspaceSettings() {
    const user = state.user || {};
    const ws = state.workspaceSettings || {};
    const role = String(user.role || "STUDENT").toUpperCase();
    const displayName = ws.displayName || user.name || "";
    const studentId = user.roll_no || user.roster_id || user.id || "—";
    const email = user.email || "—";

    return `
      <div class="workspace-settings-view">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Workspace</div>
            <h1 class="hero-title">Settings.</h1>
            <p class="hero-copy">Profile, notifications, calendar connectors, and appearance for your Openclass workspace.</p>
          </div>
        </div>

        <div class="settings-grid">
          <section class="panel settings-section">
            <motionless class="panel-head" style="padding: 14px 18px;">
              <motionless class="panel-title">Profile & identity</motionless>
            </motionless>
            <div class="settings-body">
              <label class="field-label" for="settings-display-name">Display name</label>
              <input id="settings-display-name" class="field-input" value="${escapeHtml(displayName)}" placeholder="How your name appears in Openclass" />
              <div class="settings-meta-grid">
                <div><span class="metric-label">Role</span><strong>${role}</strong></div>
                <div><span class="metric-label">${role === "FACULTY" ? "Faculty ID" : "Student ID"}</span><strong>${escapeHtml(String(studentId))}</strong></div>
                <div style="grid-column: 1 / -1;"><span class="metric-label">Institutional email</span><strong>${escapeHtml(email)}</strong></div>
              </div>
            </div>
          </section>

          <section class="panel settings-section">
            <motionless class="panel-head" style="padding: 14px 18px;"><motionless class="panel-title">Notifications</motionless></motionless>
            <div class="settings-body settings-toggles">
              <label class="settings-toggle-row">
                <span>Lecture start reminders (~5 min before class)</span>
                <input type="checkbox" id="toggle-notify-class" ${ws.notifyClassStart ? "checked" : ""} />
              </label>
              <label class="settings-toggle-row">
                <span>Assignment deadline reminders</span>
                <input type="checkbox" id="toggle-notify-assignments" ${ws.notifyAssignments ? "checked" : ""} />
              </label>
            </div>
          </section>

          <section class="panel settings-section">
            <motionless class="panel-head" style="padding: 14px 18px;"><motionless class="panel-title">Calendar & apps</motionless></motionless>
            <div class="settings-body settings-toggles">
              <label class="settings-toggle-row">
                <span>Google Calendar sync (connector)</span>
                <input type="checkbox" id="toggle-google-cal" ${ws.googleCalendar ? "checked" : ""} />
              </label>
              <label class="settings-toggle-row">
                <span>Microsoft 365 / Outlook</span>
                <input type="checkbox" id="toggle-ms-365" ${ws.microsoft365 ? "checked" : ""} />
              </label>
              <p style="font-size: 11px; color: var(--oc-muted); margin: 8px 0 0;">Connectors are saved locally; institutional OAuth can be enabled by IT.</p>
            </div>
          </section>

          <section class="panel settings-section">
            <motionless class="panel-head" style="padding: 14px 18px;"><motionless class="panel-title">Theme</motionless></motionless>
            <div class="settings-body">
              <p style="font-size: 12px; color: var(--oc-muted); margin: 0 0 12px;">Warm cream light canvas (#FAF8F5) or charcoal dark (#121212).</p>
              <div class="settings-theme-pills">
                <button type="button" class="notes-subject-pill${state.theme === "light" ? " active" : ""}" id="btn-settings-theme-light">Cream light</button>
                <button type="button" class="notes-subject-pill${state.theme === "dark" ? " active" : ""}" id="btn-settings-theme-dark">Charcoal dark</button>
              </div>
            </div>
          </section>
          ${renderGoogleMeetSettings()}
        </div>

        <button type="button" class="primary-btn" id="btn-save-workspace-settings" style="margin-top: 16px;">Save workspace settings</button>
      </div>
    `.replace(/<motionless/g, "<div").replace(/<\/motionless>/g, "</div>");
  }

  function renderTabContent() {
    const userRole = (state.user && state.user.role ? state.user.role : "STUDENT").toUpperCase();
    const isActualFaculty = userRole === "FACULTY";
    state.role = isActualFaculty ? "faculty" : "student";

    switch (state.currentTab) {
      case "Dashboard":
        return isActualFaculty && state.role === "faculty"
          ? renderFacultyDashboard()
          : renderStudentDashboard();
      case "Assignments":
      case "Assignments & Sessions":
        return renderAssignmentsView();
      case "My Timetable":
      case "Timetable & Attendance":
        return renderTimetableView();
      case "Attendance":
        return renderStudentAttendanceView();
      case "Attendance Analytics":
        return renderAttendanceAnalytics();
      case "People":
        return renderPeopleView();
      case "Class Threads":
        return renderThreadsView();
      case "Knowledge Hub":
      case "knowledge-hub":
      case "Knowledge-Hub":
        return renderKnowledgeHub();
      case "My Achievements":
      case "my-achievements":
        return renderMyAchievementsView();
      case "Workspace Settings":
        return renderWorkspaceSettings();
      default:
        return isActualFaculty && state.role === "faculty"
          ? renderFacultyDashboard()
          : renderStudentDashboard();
    }
  }

  // --- 3. Faculty Dashboard ---
  function renderFacultyDashboard() {
    const user = state.user || {};
    const todayClasses = state.classes.slice(0, 3);
    const activeAssignments = state.assignments.slice(0, 4);
    const roster = state.rosterStatus || {};
    const todayStats = (state.facultyAttendance && state.facultyAttendance.today) || {};
    const batchCards = (state.facultyAttendance && state.facultyAttendance.batch_overview)
      || (state.batches || []);
    const learnerCount = batchCards.reduce((sum, item) => sum + Number(item.learner_count || 0), 0);
    const ingestLabel = roster.filename
      ? `${roster.filename} · ${roster.session_count || 0} sessions`
      : (roster.ingested ? `${roster.session_count || state.classes.length} persisted sessions` : "No roster ingested yet");

    return `
      <div class="faculty-view oc-view-stack w-full max-w-full box-border">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Faculty Portal · Live Academic Control</div>
            <h1 class="hero-title">Coordinate the whole class, <span class="accent">${user.name || "Faculty"}.</span></h1>
            <p class="hero-copy">Manage rosters, Google Meet links, assignment deadlines, and batch notifications.</p>
          </div>
          <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
            <div class="date-note">
              Coordinator mode <b>active</b>
            </div>
          </div>
        </div>

        ${renderDashboardMetrics([
          {
            icon: "calendar",
            label: "Classes conducted",
            value: String(
              (state.facultyAttendance && state.facultyAttendance.total_classes_conducted != null)
                ? state.facultyAttendance.total_classes_conducted
                : state.classes.length
            ),
            hint: state.facultyAttendance && state.facultyAttendance.overall_average_percentage != null
              ? `Avg attendance ${state.facultyAttendance.overall_average_percentage}%`
              : "Semester total",
          },
          {
            icon: "assignment",
            label: "Active assignments",
            value: String((state.assignments || []).length),
            hint: "Open portals",
          },
          {
            icon: "upload",
            label: "Submissions received",
            value: String(
              (state.assignments || []).reduce((sum, a) => sum + Number(a.submission_count || 0), 0)
            ),
            hint: "Across all assignments",
          },
        ])}

        ${renderSemesterHeatmapPanel({
          title: "Semester Lecture Density",
          subtitle: "Present / scheduled lecture days",
          mode: "faculty",
          dayEntries: facultyLectureDensityDays(state.facultyAttendance, state.classes),
        })}

        ${renderFacultyAttendanceUploadPanel(true)}

        <div class="faculty-grid">
          <!-- Timetable & Ingestion Card -->
          <section class="panel management-card">
            <div class="panel-head">
              <div class="panel-title">${getIcon("calendar", 15)} Timetable & Ingestion</div>
              <span class="panel-meta">${ingestLabel}</span>
            </div>
            <div class="management-body">
              <div class="roster-upload">
                <div class="management-icon">${getIcon("upload", 20)}</div>
                <div class="management-copy">
                  <strong>Ingest university roster (.xlsx)</strong>
                  <span>Drop an .xlsx timetable to automatically map lectures and rooms.</span>
                </div>
                <button class="secondary-btn" id="btn-open-upload-modal">Upload roster</button>
              </div>
              ${todayClasses.length ? `
                <div class="schedule-list" style="margin-top: 10px;">
                  ${todayClasses.map((c, i) => `
                    <div class="schedule-item">
                      <div class="schedule-time">${c.start_time || "—"}</div>
                      <div class="schedule-bar"></div>
                      <div class="schedule-details">
                        <strong>${c.subject}</strong>
                        <span>${c.faculty_name || "Faculty"} · ${c.batch || "All Batches"}</span>
                      </div>
                      ${i === 0 ? `<span class="status-pill">NEXT</span>` : ""}
                    </div>
                  `).join("")}
                </div>
              ` : `<p style="font-size: 11px; color: var(--oc-muted); margin: 8px 0 0;">No persisted lectures yet. Upload the university roster once; it stays available for every later login.</p>`}

              <div class="faculty-stats">
                <div class="faculty-stat">
                  <span>Total classes conducted</span>
                  <strong>${String(
                    (state.facultyAttendance && state.facultyAttendance.total_classes_conducted != null)
                      ? state.facultyAttendance.total_classes_conducted
                      : state.classes.length
                  ).padStart(2, "0")}</strong>
                  <button class="text-action" id="btn-open-sudden-class">+ Schedule lecture</button>
                </div>
                <div class="faculty-stat">
                  <span>Attendance today</span>
                  <strong>${Number(todayStats.present || 0)} <small>/ ${Number(todayStats.enrolled || learnerCount || 0)}</small></strong>
                  <button class="text-action" id="btn-trigger-reminders">⚡ Batch Reminders</button>
                </div>
              </div>
            </div>
          </section>

          <!-- Assignment & Session Control Card -->
          <section class="panel management-card">
            <div class="panel-head">
              <div class="panel-title">${getIcon("assignment", 15)} Assignment & Session Control</div>
              <span class="panel-meta">${state.assignments.length} active portals</span>
            </div>
            <div class="management-body">
              ${activeAssignments.length > 0 ? activeAssignments.map((a) => `
                <div class="assignment-row">
                  <div class="assignment-mark">${getIcon("assignment", 15)}</div>
                  <div class="management-copy">
                    <strong>${a.title}</strong>
                    <span>Deadline · ${formatDeadline(a.deadline)} · ${a.batch_id}</span>
                  </div>
                  <span class="status-pill">${a.submission_count || 0} / ${a.total_students || 0}</span>
                </div>
              `).join("") : `<p style="font-size: 11px; color: var(--oc-muted);">No assignment portals created yet.</p>`}

              <div class="control-actions">
                <button class="quick-action compact-action" id="btn-quick-new-assignment">
                  ${getIcon("plus", 14)}
                  <div>
                    <strong>Upload assignment </strong>
                    <span>Set deadline, batch, and auto-dispatch email alert.</span>
                  </div>
                </button>
                <button class="quick-action compact-action" id="btn-quick-sudden-class">
                  ${getIcon("video", 14)}
                  <div>
                    <strong>Schedule sudden class</strong>
                    <span>Add a meeting link and email the batch in one step.</span>
                  </div>
                </button>
              </div>
            </div>
          </section>
        </div>

        <!-- Batch Attendance Overview -->
        <section class="panel faculty-overview" style="margin-top: 18px;">
          <div class="panel-head">
            <div class="panel-title">${getIcon("people", 15)} Batch Attendance & Roster Overview</div>
            <button class="muted-btn" id="btn-manage-batches">Manage batches ${getIcon("arrowRight", 12)}</button>
          </div>
          <div class="batch-grid">
            ${batchCards.length ? batchCards.map((batch, idx) => {
              const present = Number(batch.present_today != null ? batch.present_today : 0);
              const enrolled = Number(batch.learner_count || 0);
              const pct = Number(batch.percentage != null ? batch.percentage : (enrolled ? Math.round((present / enrolled) * 100) : 0));
              return `
                <div class="batch-card">
                  <div>
                    <span class="batch-kicker">${batch.name}${batch.subject ? " · " + batch.subject : ""}</span>
                    <strong>${present} / ${enrolled} present</strong>
                    <small>${pct}% attendance today</small>
                  </div>
                  <div class="progress-ring${idx ? " teal" : ""}"><span>${pct}%</span></div>
                </div>
              `;
            }).join("") : `<p style="font-size: 11px; color: var(--oc-muted); padding: 8px 0;">No batch roster yet. Ingest the university timetable to populate live attendance cards.</p>`}
            <div class="faculty-note">
              ${getIcon("sparkles", 15)}
              <div>
                <strong>Meeting links</strong>
                <span>Add a Google Meet, Teams or Zoom link to a class from your timetable. Students then see a Join button.</span>
              </div>
            </div>
          </div>
        </section>

        <section class="panel faculty-overview" style="margin-top: 18px;">
          <div class="panel-head">
            <div class="panel-title">${getIcon("fileText", 15)} Lecture Notes</div>
            <span class="panel-meta">Notify enrolled students on upload</span>
          </div>
          <form id="upload-notes-form" class="management-body" style="display: grid; gap: 10px;">
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div>
                <label class="field-label" for="notes-title">Title</label>
                <input id="notes-title" name="title" class="field-input" required placeholder="e.g. Graph Traversal lecture notes" />
              </div>
              <div>
                <label class="field-label" for="note-subject">Subject</label>
                <select id="note-subject" name="subject" class="field-input" required>
                  ${subjectSelectOptions("")}
                </select>
              </div>
            </div>
            <div>
              <label class="field-label" for="notes-specialization">Target Batch</label>
              <select id="notes-specialization" name="specialization" class="field-input" disabled>
                ${batchSelectOptions([], "", false)}
              </select>
            </div>
            <div>
              <label class="field-label" for="notes-file">File attachment</label>
              <input id="notes-file" name="file" class="field-input" type="file" required />
            </div>
            <div style="background: rgba(167, 139, 250, 0.1); border: 1px solid rgba(167, 139, 250, 0.2); border-radius: 8px; padding: 10px 12px; font-size: 10px; color: var(--oc-muted); display: flex; align-items: center; gap: 8px;">
              ${getIcon("shield", 14)}
              <span>Students enrolled in this subject across batches will receive an email when notes are posted.</span>
            </div>
            <div style="display: flex; justify-content: flex-end;">
              <button type="submit" class="primary-btn" ${state.loading ? "disabled" : ""}>
                ${state.loading ? `<span class="spinner"></span>` : `${getIcon("upload", 13)} Upload notes & notify`}
              </button>
            </div>
          </form>
        </section>
      </div>
    `;
  }

  function attendanceBarColors(percentage) {
    const pct = Number(percentage);
    const n = Number.isFinite(pct) ? pct : 0;
    if (n >= 75) {
      return { fill: "#10B981", track: "rgba(16,185,129,0.18)", text: "#10B981", label: "Eligible" };
    }
    if (n >= 50) {
      return { fill: "#F59E0B", track: "rgba(245,158,11,0.18)", text: "#F59E0B", label: "Warning" };
    }
    return { fill: "#EF4444", track: "rgba(239,68,68,0.18)", text: "#EF4444", label: "Shortage" };
  }

  function facultyAttendanceTotals() {
    const data = state.facultyAttendance;
    const conducted = data && data.total_classes_conducted != null
      ? Number(data.total_classes_conducted)
      : (state.classes || []).length;
    const avg = data && data.overall_average_percentage != null
      ? Number(data.overall_average_percentage)
      : null;
    return { conducted, avg, subjectCount: (data && data.subject_count) || 0 };
  }

  function renderStudentAttendanceCard() {
    const data = state.studentAttendance;
    const subjects = (data && data.subjects) || [];
    const overall = data && data.overall_percentage != null ? data.overall_percentage : null;
    const overallColors = attendanceBarColors(overall);

    return `
      <section class="panel faculty-overview" style="margin-top: 18px;" id="student-attendance-card">
        <div class="panel-head">
          <div class="panel-title">${getIcon("attendance", 15)} 📊 My Subject-Wise Attendance</div>
          <span class="panel-meta">${
            overall != null
              ? `Overall ${overall}% · ${data.total_attended || 0}/${data.total_classes || 0} classes`
              : "Live from Openclass"
          }</span>
        </div>
        ${overall != null ? `
          <div style="padding: 0 20px 12px;">
            <div style="display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px;">
              <span style="font-size: 11px; color: var(--oc-muted, #64748b);">Overall eligibility</span>
              <span style="font-size: 12px; font-weight: 800; color: ${overallColors.text};">${overall}%</span>
            </div>
            <div style="height: 8px; border-radius: 999px; background: ${overallColors.track}; overflow: hidden;">
              <div style="height: 100%; width: ${Math.min(overall, 100)}%; background: ${overallColors.fill}; border-radius: 999px;"></div>
            </div>
          </div>
        ` : ""}
        <div style="padding: 4px 20px 18px; display: grid; gap: 12px;">
          ${!data ? `<p style="font-size: 11px; color: var(--oc-muted);">Loading live attendance…</p>` : ""}
          ${data && !subjects.length ? `<p style="font-size: 11px; color: var(--oc-muted);">No subject attendance records yet. Join a class meeting to check in.</p>` : ""}
          ${subjects.map((item) => {
            const pct = Number(item.percentage) || 0;
            const colors = attendanceBarColors(pct);
            const attended = item.attended != null ? item.attended : 0;
            const total = item.total != null ? item.total : 0;
            return `
              <div class="attendance-subject-row">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px;">
                  <strong style="font-size: 13px;">${item.subject || "Course"}${item.batch ? ` · ${item.batch}` : ""}</strong>
                  <span style="font-size: 9px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: ${colors.text}; background: ${colors.track}; border: 1px solid ${colors.fill}55; border-radius: 999px; padding: 3px 8px;">${colors.label}</span>
                </div>
                <div style="display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px;">
                  <span style="font-size: 11px; color: var(--oc-muted);">${attended}/${total} classes</span>
                  <span style="font-size: 16px; font-weight: 800; color: ${colors.text};">${pct}%</span>
                </div>
                <div style="height: 9px; border-radius: 999px; background: ${colors.track}; overflow: hidden;">
                  <div style="height: 100%; width: ${Math.min(Math.max(pct, 0), 100)}%; background: ${colors.fill}; border-radius: 999px; transition: width 0.25s ease;"></div>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </section>
    `;
  }

  function renderStudentAttendanceView() {
    const user = state.user || {};
    return `
      <div class="student-view oc-view-stack w-full max-w-full box-border">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Student Portal · Attendance</div>
            <h1 class="hero-title">My Attendance.</h1>
            <p class="hero-copy">Live subject-wise attendance for papers assigned to you. Green is 75% or higher, yellow is 50–74%, red is below 50%.</p>
          </div>
        </div>
        ${renderSemesterHeatmapPanel({
          title: "Semester Attendance Heatmap",
          subtitle: "Day-by-day presence across enrolled lectures",
          mode: "student",
          dayEntries: (state.studentAttendance && state.studentAttendance.heatmap_days) || [],
        })}
        ${renderStudentAttendanceCard()}
      </div>
    `;
  }

  function renderAttendanceAnalytics() {
    const data = state.facultyAttendance;
    const subjects = (data && data.subjects) || [];
    const { conducted, avg, subjectCount } = facultyAttendanceTotals();
    const generated = data && data.generated_at ? formatDeadline(data.generated_at) : "Live";
    const overallColors = attendanceBarColors(avg == null ? 0 : avg);

    return `
      <div class="faculty-view attendance-analytics-view oc-view-stack w-full max-w-full box-border">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Faculty Analytics · Institutional Report</div>
            <h1 class="hero-title">Attendance Analytics.</h1>
            <p class="hero-copy">Subject-wise lecture volume and average student attendance for academic review and higher-management reporting.</p>
          </div>
          <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
            <div class="date-note">Generated <b>${generated}</b></div>
          </div>
        </div>

        ${renderSemesterHeatmapPanel({
          title: "Semester Lecture Density",
          subtitle: "Scheduled lecture days across the term",
          mode: "faculty",
          dayEntries: facultyLectureDensityDays(data, state.classes),
        })}

        ${renderFacultyAttendanceUploadPanel(false)}

        <div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px;">
          <div class="panel" style="padding: 16px 18px;">
            <div style="font-size: 10px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Total Classes Conducted</div>
            <div style="font-size: 28px; font-weight: 800; color: var(--oc-text); margin-top: 6px;">${conducted}</div>
            <div style="font-size: 11px; color: var(--oc-muted); margin-top: 4px;">Across ${subjectCount || subjects.length} subject${(subjectCount || subjects.length) === 1 ? "" : "s"}</div>
          </div>
          <div class="panel" style="padding: 16px 18px;">
            <div style="font-size: 10px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Overall Average Attendance</div>
            <div style="font-size: 28px; font-weight: 800; color: ${overallColors.text}; margin-top: 6px;">${avg != null ? avg + "%" : "—"}</div>
            <div style="height: 8px; border-radius: 999px; background: ${overallColors.track}; overflow: hidden; margin-top: 10px;">
              <div style="height: 100%; width: ${Math.min(Math.max(avg || 0, 0), 100)}%; background: ${overallColors.fill}; border-radius: 999px;"></div>
            </div>
          </div>
          <div class="panel" style="padding: 16px 18px;">
            <div style="font-size: 10px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Reporting Standard</div>
            <div style="font-size: 13px; font-weight: 700; color: var(--oc-text); margin-top: 8px;">≥75% Strong · 50–74% Watch · &lt;50% At Risk</div>
            <div style="font-size: 11px; color: var(--oc-muted); margin-top: 6px;">Present + Late counted toward attendance.</div>
          </div>
        </div>

        <section class="panel" style="padding: 0; overflow: hidden;">
          <div class="panel-head" style="padding: 16px 20px;">
            <div class="panel-title">${getIcon("attendance", 15)} Subject-wise lecture report</div>
            <button type="button" class="secondary-btn" id="btn-print-attendance-report" style="font-size: 11px;">
              ${getIcon("download", 12)} Print / Export view
            </button>
          </div>
          <div style="overflow-x: auto;">
            <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
              <thead>
                <tr style="text-align: left; color: var(--oc-muted); font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase; border-bottom: 1px solid rgba(147,133,204,0.18);">
                  <th style="padding: 10px 20px; font-weight: 700;">Subject</th>
                  <th style="padding: 10px 16px; font-weight: 700;">Batches</th>
                  <th style="padding: 10px 16px; font-weight: 700; text-align: right;">Lectures conducted</th>
                  <th style="padding: 10px 20px; font-weight: 700; min-width: 220px;">Average student attendance</th>
                </tr>
              </thead>
              <tbody>
                ${!data ? `<tr><td colspan="4" style="padding: 24px 20px; color: var(--oc-muted);">Loading analytics…</td></tr>` : ""}
                ${data && !subjects.length ? `<tr><td colspan="4" style="padding: 24px 20px; color: var(--oc-muted);">No class sessions found. Ingest a timetable or schedule lectures to populate this report.</td></tr>` : ""}
                ${subjects.map((row) => {
                  const pct = Number(row.average_attendance_percentage) || 0;
                  const colors = attendanceBarColors(pct);
                  const batches = (row.batches || []).join(", ") || "—";
                  return `
                    <tr style="border-bottom: 1px solid rgba(147,133,204,0.1);">
                      <td style="padding: 14px 20px; color: var(--oc-text); font-weight: 700;">${row.subject}</td>
                      <td style="padding: 14px 16px; color: var(--oc-muted);">${batches}</td>
                      <td style="padding: 14px 16px; text-align: right; color: var(--oc-text); font-weight: 800; font-variant-numeric: tabular-nums;">${row.total_classes_conducted}</td>
                      <td style="padding: 14px 20px;">
                        <div style="display: flex; align-items: center; gap: 10px;">
                          <div style="flex: 1; height: 8px; border-radius: 999px; background: ${colors.track}; overflow: hidden;">
                            <div style="height: 100%; width: ${Math.min(Math.max(pct, 0), 100)}%; background: ${colors.fill}; border-radius: 999px;"></div>
                          </div>
                          <strong style="min-width: 52px; text-align: right; color: ${colors.text};">${pct}%</strong>
                          <span style="font-size: 9px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: ${colors.text}; background: ${colors.track}; border-radius: 999px; padding: 3px 8px; white-space: nowrap;">${row.status || colors.label}</span>
                        </div>
                      </td>
                    </tr>
                  `;
                }).join("")}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;
  }

  // --- 4. Student Dashboard ---
  function studentDisplayName(user) {
    const raw = String((user && user.name) || "").trim();
    if (!raw || /^(imdr|dm)?\d/i.test(raw) || /roll/i.test(raw)) return "Student";
    return raw.split(/\s+/)[0];
  }

  function timeOfDayGreeting() {
    const hour = kolkataNow().getHours();
    if (hour >= 4 && hour < 12) return "Good morning";
    if (hour >= 12 && hour < 17) return "Good afternoon";
    return "Good evening";
  }

  function personalizedGreeting(user) {
    return `${timeOfDayGreeting()}, ${studentDisplayName(user)}`;
  }

  function kolkataNow() {
    return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  }

  function kolkataWeekday() {
    return kolkataNow().toLocaleDateString("en-US", { weekday: "long" });
  }

  function kolkataYmd() {
    const now = kolkataNow();
    return [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")
    ].join("-");
  }

  function isClassToday(session) {
    if (!session) return false;
    const weekday = kolkataWeekday().toLowerCase();
    const ymd = kolkataYmd();
    if (String(session.weekday || "").toLowerCase() === weekday) return true;
    return Boolean(session.class_date && String(session.class_date).slice(0, 10) === ymd);
  }

  function msUntilKolkataMidnight() {
    const now = kolkataNow();
    const next = new Date(now);
    next.setHours(24, 0, 0, 0);
    return next.getTime() - now.getTime();
  }

  function scheduleDayRollover() {
    if (window.__ocDayArmed) return;
    window.__ocDayArmed = true;
    window.__ocLastYmd = kolkataYmd();
    const roll = async () => {
      window.__ocLastYmd = kolkataYmd();
      if (state.token) {
        await api.loadDashboardData();
        render();
      }
    };
    const armMidnight = () => {
      const wait = Math.max(1500, msUntilKolkataMidnight() + 400);
      window.__ocDayWatch = window.setTimeout(async () => {
        await roll();
        armMidnight();
      }, wait);
    };
    armMidnight();
  }

  function enrolledSessions(list) {
    const role = String((state.user && state.user.role) || "").toUpperCase();
    const items = Array.isArray(list) ? list : [];
    if (role !== "STUDENT") return items;
    const enrollments = state.enrollments || [];
    if (!enrollments.length) return items;
    return items.filter((session) => enrollments.some((enr) => sessionMatchesEnrollment(session, enr)));
  }

  function todaysEnrolledClasses() {
    const fromApi = state.todayClasses || [];
    if (fromApi.length) {
      return fromApi.filter((item) => isClassToday(item));
    }
    return enrolledSessions(state.classes || []).filter((item) => isClassToday(item));
  }

  function pickGraphNoteForSubject(notes, subjectLabel) {
    const items = Array.isArray(notes) ? notes : [];
    if (!items.length) return null;
    const subject = cleanSubjectName(subjectLabel);
    if (subject && subject.toLowerCase() !== "no class yet") {
      const matched = items.find(
        (note) => subjectsMatch(note.subject, subject) || subjectsMatch(note.title, subject)
      );
      if (matched) return matched;
    }
    return items[0];
  }

  function pickAnnouncementThread(threads) {
    const items = Array.isArray(threads) ? threads : [];
    if (!items.length) return null;
    const scoped = items.filter((t) => {
      const scope = String(t.scope_type || "public").toLowerCase();
      return scope === "public" || scope === "batch";
    });
    const pool = scoped.length ? scoped : items;
    return pool.find((t) => /announce|update|notice|news/i.test(String(t.title || ""))) || pool[0];
  }

  async function navigateKnowledgeGraph(target, options) {
    const opts = options || {};
    switch (target) {
      case "timetable":
        state.currentTab = "My Timetable";
        state.activeModal = null;
        render();
        return;
      case "subject":
        state.currentTab = "knowledge-hub";
        if (opts.subject) state.notesSubjectFilter = cleanSubjectName(opts.subject);
        state.notesSearch = "";
        render();
        return;
      case "note": {
        const noteId = opts.noteId ? Number(opts.noteId) : null;
        const note = noteId ? (state.notes || []).find((n) => Number(n.id) === noteId) : null;
        state.currentTab = "knowledge-hub";
        if (note && note.subject) state.notesSubjectFilter = note.subject;
        else if (opts.subject) state.notesSubjectFilter = cleanSubjectName(opts.subject);
        state.notesSearch = "";
        render();
        if (noteId) {
          downloadWithLogin(`/api/notes/${noteId}/file`);
        }
        return;
      }
      case "assignment": {
        state.currentTab = "Assignments";
        const assignmentId = opts.assignmentId ? Number(opts.assignmentId) : null;
        const assignment = assignmentId
          ? (state.assignments || []).find((item) => Number(item.id) === assignmentId)
          : null;
        if (assignment && !assignment.has_submitted) {
          state.modalData = assignment;
          state.activeModal = "assignment_submit";
        } else {
          state.modalData = assignment || null;
          state.activeModal = null;
        }
        render();
        return;
      }
      case "announcements": {
        state.currentTab = "Class Threads";
        state.threadScopeFilter = "all";
        render();
        const threadId = opts.threadId ? Number(opts.threadId) : null;
        const thread = threadId
          ? (state.threads || []).find((t) => Number(t.id) === threadId)
          : pickAnnouncementThread(state.threads);
        if (thread) {
          await api.loadThread(Number(thread.id));
        } else {
          showToast("No class threads yet — open Class Threads to start a discussion.");
        }
        return;
      }
      default:
        state.currentTab = "knowledge-hub";
        render();
    }
  }

  function renderStudentDashboard() {
    const user = state.user || {};
    const studentBatch = user.roll_no || user.batch_id || "your electives";
    const todayClasses = todaysEnrolledClasses();
    const upNext = todayClasses[0] || null;
    const allAssignments = state.assignments || [];
    const pendingAssignments = allAssignments.filter((a) => !a.has_submitted);
    const graphSubject = upNext ? cleanSubjectName(upNext.subject) : (state.subjects[0] || "No class yet");
    const graphAssignment = pendingAssignments[0] || allAssignments[0];
    const graphNote = pickGraphNoteForSubject(state.notes, graphSubject);
    const graphThread = pickAnnouncementThread(state.threads);

    return `
      <div class="student-view oc-view-stack w-full max-w-full box-border">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Student Portal</div>
            <h1 class="hero-title">${timeOfDayGreeting()}, <span class="accent">${studentDisplayName(user)}.</span></h1>
            <p class="hero-copy">Your personalized learning space, arranged around lectures, submissions, and class notes.</p>
          </div>
          <div class="date-note">
            Synced via <b>Microsoft 365 OIDC</b>
          </div>
        </div>

        ${renderDashboardMetrics([
          {
            icon: "attendance",
            label: "Attendance",
            value:
              state.studentAttendance && state.studentAttendance.overall_percentage != null
                ? `${state.studentAttendance.overall_percentage}%`
                : "—",
            hint: state.studentAttendance
              ? `${state.studentAttendance.total_attended || 0}/${state.studentAttendance.total_classes || 0} classes`
              : "Syncing",
          },
          {
            icon: "assignment",
            label: "Pending assignments",
            value: String(pendingAssignments.length),
            hint: pendingAssignments.length === 1 ? "Action required" : "Action items",
          },
          {
            icon: "upload",
            label: "Submissions",
            value: String(allAssignments.filter((a) => a.has_submitted).length),
            hint: `of ${allAssignments.length} active`,
          },
        ])}

        ${renderSemesterHeatmapPanel({
          title: "Activity Contribution",
          subtitle: "Horizontal study & attendance consistency",
          mode: "student",
          variant: "activity",
          dayEntries: studentActivityDayEntries(),
        })}

        <div class="dashboard-grid">
          <!-- Up Next Class Card (with meeting link) -->
          <div class="class-card panel">
            ${upNext ? `
              <div class="class-overline"><span class="live-dot"></span> Up next · ${upNext.weekday || "Today"}</div>
              <div class="class-title">${upNext.subject}</div>
              <div class="class-sub">Faculty: ${upNext.faculty_name || "Course Lead"} · Starts at ${upNext.start_time || "—"} · ${upNext.batch || studentBatch}</div>
              <div class="class-right">
                <div class="count-label">starts at</div>
                <div class="count">${upNext.start_time || "—"}</div>
                ${renderJoinLink(upNext) || `<div class="restricted-badge-chip">No meeting link yet</div>`}
              </div>
            ` : `
              <div class="class-overline">Schedule</div>
              <div class="class-title">No enrolled lectures today</div>
              <div class="class-sub">Today’s Rhythm only lists papers and batch groups assigned to you in the ingested roster.</div>
            `}
          </div>

          <!-- Knowledge Graph Card -->
          <section class="panel graph-panel">
            <div class="panel-head">
              <div class="panel-title">${getIcon("hub", 15)} Knowledge Graph</div>
              <button class="muted-btn" data-action="open-knowledge-hub" data-tab="knowledge-hub">Explore ${getIcon("arrowRight", 12)}</button>
            </div>
            <div class="graph-wrap">
              <svg class="graph-lines" viewBox="0 0 600 330" preserveAspectRatio="none" aria-hidden="true">
                <line x1="300" y1="168" x2="312" y2="42" stroke="rgba(147,133,204,0.3)" stroke-width="1.5"></line>
                <line x1="300" y1="168" x2="97" y2="168" stroke="rgba(147,133,204,0.3)" stroke-width="1.5"></line>
                <line x1="300" y1="168" x2="504" y2="168" stroke="rgba(147,133,204,0.3)" stroke-width="1.5"></line>
                <line x1="300" y1="168" x2="300" y2="286" stroke="rgba(147,133,204,0.3)" stroke-width="1.5"></line>
                <circle cx="300" cy="168" r="4" fill="#a78bfa"></circle>
              </svg>
              <button type="button" class="graph-node central n-center graph-node-btn" data-action="graph-nav" data-target="timetable" aria-label="Open my timetable for ${graphSubject}">
                <div class="node-kicker">Current class</div>
                <span class="node-name">${graphSubject}</span>
              </button>
              <button type="button" class="graph-node n-top graph-node-btn" data-action="graph-nav" data-target="note" data-note-id="${graphNote ? graphNote.id : ""}" data-subject="${graphSubject}" aria-label="Open lecture notes${graphNote ? ": " + (graphNote.title || graphNote.subject) : ""}">
                <div class="node-kicker">Document</div>
                <span class="node-name">${graphNote ? (graphNote.title || graphNote.subject) : "Lecture Notes"}</span>
              </button>
              <button type="button" class="graph-node n-left graph-node-btn" data-action="graph-nav" data-target="assignment" data-assignment-id="${graphAssignment ? graphAssignment.id : ""}" aria-label="Open assignments${graphAssignment ? ": " + graphAssignment.title : ""}">
                <div class="node-kicker">Assignment</div>
                <span class="node-name">${graphAssignment ? graphAssignment.title : "No assignment"}</span>
              </button>
              <button type="button" class="graph-node n-right graph-node-btn" data-action="graph-nav" data-target="announcements" data-thread-id="${graphThread ? graphThread.id : ""}" aria-label="Open class announcements and threads">
                <div class="node-kicker">Updates</div>
                <span class="node-name">${graphThread ? graphThread.title : "Announcements"}</span>
              </button>
            </div>
          </section>

          <!-- Today's Rhythm -->
          <div class="side-stack">
            <section class="panel schedule-panel">
              <div class="panel-head">
                <div class="panel-title">${getIcon("calendar", 15)} Today’s Rhythm</div>
                <span class="panel-meta">${todayClasses.length} today</span>
              </div>
              <div class="schedule-list">
                ${todayClasses.length ? todayClasses.map((c, i) => `
                  <div class="schedule-item">
                    <div class="schedule-time">${c.start_time}</div>
                    <div class="schedule-bar"></div>
                    <div class="schedule-details">
                      <strong>${c.subject}</strong>
                      <span>${c.faculty_name || "Faculty"} · ${c.batch || studentBatch}</span>
                    </div>
                    ${i === 0 ? `<span class="status-pill">NEXT</span>` : ""}
                  </div>
                `).join("") : `<p style="font-size: 11px; color: var(--oc-muted); padding: 8px 4px;">No enrolled lectures today. The grid rolls over at midnight IST.</p>`}
              </div>
            </section>
          </div>
        </div>

        <!-- Pending Assignments & Action Items Feed -->
        <section class="panel feed-panel" style="margin-top: 18px;">
          <div class="panel-head">
            <div class="panel-title">${getIcon("assignment", 15)} Pending Assignments & Action Items</div>
            <span class="panel-meta">${pendingAssignments.length} actionable item${pendingAssignments.length === 1 ? "" : "s"}</span>
          </div>
          <div class="pending-feed-list" style="padding: 6px 20px 16px;">
            ${pendingAssignments.length > 0 ? pendingAssignments.map((a) => {
      const isUrgent = a.hours_remaining && a.hours_remaining <= 24;
      return `
                <div class="assignment-row" style="display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 12px 0; border-bottom: 1px solid rgba(147, 133, 204, 0.12);">
                  <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                    <div class="assignment-mark" style="color: ${isUrgent ? "#ff8b7b" : "#a78bfa"}; background: ${isUrgent ? "rgba(255, 107, 107, 0.15)" : "rgba(167, 139, 250, 0.15)"}; flex-shrink: 0;">
                      ${getIcon(isUrgent ? "clock" : "assignment", 14)}
                    </div>
                    <div class="management-copy" style="min-width: 0; flex: 1;">
                      <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                        <strong style="color: var(--oc-text); font-size: 12px; font-weight: 700;">${a.title}</strong>
                        <span class="status-pill" style="font-size: 8px;">${a.subject || "Coursework"}</span>
                        ${isUrgent ? `<span class="deadline-badge deadline-urgent" style="font-size: 8px;">${getIcon("clock", 10)} Due in ${Math.round(a.hours_remaining)}h</span>` : ""}
                      </div>
                      <span style="font-size: 10px; color: var(--oc-muted); margin-top: 3px; display: block;">
                        <strong>Deadline:</strong> ${formatDeadline(a.deadline)} · Faculty: ${a.faculty_name || "Course Lead"} · Batch: ${a.batch_id || studentBatch}
                      </span>
                    </div>
                  </div>
                  <div style="flex-shrink: 0;">
                    <button class="mini-btn primary" data-action="submit-assignment" data-id="${a.id}">
                      ${getIcon("upload", 12)} Submit Work
                    </button>
                  </div>
                </div>
              `;
    }).join("") : `
              <div style="padding: 28px 16px; text-align: center; color: var(--oc-muted);">
                <div style="display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; border-radius: 50%; background: rgba(72, 199, 142, 0.12); color: #48c78e; margin-bottom: 8px;">
                  ${getIcon("check", 18)}
                </div>
                <div style="color: var(--oc-text); font-weight: 700; font-size: 12px;">All Caught Up!</div>
                <p style="font-size: 11px; margin-top: 4px; color: var(--oc-muted);">
                  ${allAssignments.length > 0 ? "You have submitted all active assignments for your batch." : `No active assignments posted for batch ${studentBatch} right now.`}
                </p>
              </div>
            `}
          </div>
        </section>
      </div>
    `;
  }

  function platformBrandLabel(platform) {
    const p = String(platform || "web").toLowerCase();
    if (p === "coursera") return "Coursera";
    if (p === "udemy") return "Udemy";
    if (p === "github") return "GitHub";
    if (p === "credly") return "Credly";
    if (p === "edx") return "edX";
    if (p === "local") return "Uploaded";
    return "Credential";
  }

  function integrationConnected(platform) {
    return (state.integrations || []).some((row) => String(row.platform).toLowerCase() === platform);
  }

  function renderCredentialCard(item) {
    const img = item.image_url
      ? `<img class="credential-card-img" src="${escapeHtml(item.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
      : `<div class="credential-card-img credential-card-img--placeholder">${getIcon("assignment", 22)}</div>`;
    const rawDesc = item.description || "";
    const desc = rawDesc ? escapeHtml(rawDesc).slice(0, 160) : "";
    const hasFile = item.has_file || item.source === "local_upload";
    const externalVerify = item.verify_url && /^https?:\/\//i.test(item.verify_url);
    const primaryBtn = hasFile
      ? `<button type="button" class="mini-btn primary" data-action="open-credential-download" data-id="${item.id}">${getIcon("download", 12)} View file</button>`
      : (externalVerify
        ? `<a href="${escapeHtml(item.verify_url)}" target="_blank" rel="noopener noreferrer" class="mini-btn primary">Verify</a>`
        : "");
    return `
      <article class="credential-card panel">
        ${img}
        <div class="credential-card-body">
          <span class="credential-platform-pill">${escapeHtml(platformBrandLabel(item.platform))}</span>
          <strong class="credential-card-title">${escapeHtml(item.title || "Credential")}</strong>
          ${item.issuer ? `<span class="credential-card-issuer">${escapeHtml(item.issuer)}</span>` : ""}
          ${item.original_filename ? `<span class="credential-card-issuer">${escapeHtml(item.original_filename)}</span>` : ""}
          ${desc ? `<p class="credential-card-desc">${desc}${rawDesc.length > 160 ? "…" : ""}</p>` : ""}
          <div class="credential-card-actions">
            ${primaryBtn}
            <button type="button" class="mini-btn danger" data-action="delete-credential" data-id="${item.id}">Remove</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderMyAchievementsView() {
    if (state.role === "faculty") {
      return `<div class="student-view"><p style="color: var(--oc-muted); padding: 24px;">My Achievements is available in the student workspace.</p></div>`;
    }
    const creds = state.credentials || [];
    const platforms = [
      { id: "coursera", label: "Coursera", hint: "API token + public profile URL" },
      { id: "udemy", label: "Udemy", hint: "Instructor API token + profile URL" },
      { id: "github", label: "GitHub", hint: "Personal access token (repo read)" },
    ];
    return `
      <div class="achievements-view w-full max-w-full box-border">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Student Portfolio</div>
            <h1 class="hero-title">My Achievements.</h1>
            <p class="hero-copy">Upload inter-college certificates, sync MOOC credentials, and keep every badge in one place.</p>
          </div>
          <div class="date-note">Saved <b>${creds.length}</b></div>
        </div>

        <section class="panel achievements-upload-hero" id="achievements-upload-card">
          <div class="achievements-upload-head">
            <div class="achievements-upload-icon">${getIcon("upload", 28)}</div>
            <div>
              <h2 class="achievements-upload-title">Upload Certificate</h2>
              <p class="achievements-upload-sub">PDF, PNG, or JPG .</p>
            </div>
          </div>
          <div class="upload-zone achievements-upload-drop" id="achievements-cert-drop">
            <strong>${state.certificateFileName || "Drop your certificate here or browse"}</strong>
            <span>Max 15 MB · PDF / PNG / JPG</span>
            <input type="file" id="achievements-cert-input" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" />
          </div>
          <div class="achievements-upload-meta">
            <div class="achievements-meta-field">
              <label class="field-label" for="cert-upload-title">Title (optional)</label>
              <input id="cert-upload-title" class="field-input" placeholder="e.g. Inter-college hackathon winner" />
            </div>
            <div class="achievements-meta-field">
              <label class="field-label" for="cert-upload-issuer">Issuer (optional)</label>
              <input id="cert-upload-issuer" class="field-input" placeholder="e.g. ABC Institute / Event name" />
            </div>
          </div>
          <details class="achievements-optional-details">
            <summary>Verification link &amp; notes (optional)</summary>
            <div class="achievements-meta-field" style="margin-top: 10px;">
              <label class="field-label" for="cert-upload-verify">Public verify URL</label>
              <input id="cert-upload-verify" class="field-input" type="url" placeholder="https://…" />
            </div>
            <label class="field-label" for="cert-upload-notes">Notes</label>
            <textarea id="cert-upload-notes" class="field-input" rows="2" placeholder="Award date, category, etc." style="resize: vertical;"></textarea>
          </details>
          <button type="button" class="primary-btn achievements-upload-submit" id="btn-certificate-upload" ${state.certificateUploadBusy ? "disabled" : ""}>
            ${state.certificateUploadBusy ? "Uploading…" : `${getIcon("check", 13)} Save certificate`}
          </button>
        </section>

        <section class="panel hub-credentials-panel achievements-secondary-panel">
          <div class="panel-head" style="padding: 0 0 12px; margin: 0;">
            <div class="panel-title">${getIcon("sparkles", 15)} Smart link &amp; cloud sync</div>
            <span class="panel-meta">Optional</span>
          </div>
          <p style="font-size: 11px; color: var(--oc-muted); margin: 0 0 14px;">
            Paste a public verification link or connect Coursera, Udemy, or GitHub to import certificates automatically.
          </p>

          <div class="credential-url-ingest">
            <label class="field-label" for="credential-url-input">Smart link ingestion</label>
            <div class="credential-url-row">
              <input
                id="credential-url-input"
                class="field-input"
                type="url"
                placeholder="https://www.coursera.org/verify/… or https://www.credly.com/badges/…"
                autocomplete="off"
              />
              <button type="button" class="primary-btn" id="btn-credential-ingest" ${state.credentialIngestBusy ? "disabled" : ""}>
                ${state.credentialIngestBusy ? "Fetching…" : "Preview &amp; save"}
              </button>
            </div>
          </div>

        <div class="integration-sync-grid">
          ${platforms.map((p) => {
            const connected = integrationConnected(p.id);
            const busy = state.integrationSyncBusy === p.id;
            return `
              <motionless class="integration-sync-card panel" data-platform="${p.id}">
                <div class="integration-sync-head">
                  <strong>${p.label}</strong>
                  <span class="status-pill" style="font-size: 9px;">${connected ? "Connected" : "Not connected"}</span>
                </div>
                <p style="font-size: 10px; color: var(--oc-muted); margin: 6px 0 10px;">${p.hint}</p>
                <input class="field-input integration-token" type="password" placeholder="Access / API token" autocomplete="off" data-platform-token="${p.id}" />
                ${p.id !== "github" ? `
                  <input class="field-input integration-profile" type="url" placeholder="Public profile URL (required for sync)" data-platform-profile="${p.id}" style="margin-top: 8px;" />
                ` : ""}
                <div class="integration-sync-actions">
                  <button type="button" class="secondary-btn" data-action="connect-integration" data-platform="${p.id}">Connect</button>
                  <button type="button" class="primary-btn" data-action="sync-integration" data-platform="${p.id}" ${!connected || busy ? "disabled" : ""}>
                    ${busy ? "Syncing…" : "Sync now"}
                  </button>
                </div>
              </motionless>
            `;
          }).join("")}
        </div>

        </section>

        <section class="panel" style="padding: 18px 20px;">
          <div class="panel-head" style="padding: 0 0 12px; margin: 0;">
            <div class="panel-title">${getIcon("trophy", 15)} Your credential gallery</div>
          </div>
          <div class="credentials-card-grid">
            ${!creds.length ? `<p style="font-size: 11px; color: var(--oc-muted); grid-column: 1 / -1;">Upload a certificate above, paste a verify link, or sync a connected platform.</p>` : ""}
            ${creds.map(renderCredentialCard).join("")}
          </div>
        </section>
      </div>
    `.replace(/<motionless/g, "<div").replace(/<\/motionless>/g, "</div>");
  }

  // --- 4b. Dedicated Course Knowledge Hub & Repository ---
  function renderKnowledgeHub() {
    const totalCount = (state.notes || []).length;
    const filtered = filteredStudentNotes();

    return `
      <div class="knowledge-hub-view w-full max-w-full box-border">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Course Repository · Academic Library</div>
            <h1 class="hero-title">Knowledge Hub & Resources.</h1>
            <p class="hero-copy">Dedicated course repository featuring downloadable lecture notes, presentation decks, reading packets, and syllabus resources across all your subjects.</p>
          </div>
          <div class="date-note">
            Repository: <b>${totalCount} document${totalCount === 1 ? "" : "s"}</b>
          </div>
        </div>

        <section class="panel hub-filter-panel w-full max-w-full box-border" style="margin-bottom: 20px; padding: 18px 20px;">
          <div class="notes-filter-bar" style="margin: 0; padding: 0; background: transparent; border: 0;">
            <div class="notes-search-wrap">
              ${getIcon("search", 15)}
              <input
                id="notes-search-input"
                type="search"
                placeholder="Search lecture notes, slides, or topics (e.g. Graph, DCF, Investments)…"
                autocomplete="off"
                value="${state.notesSearch || ""}"
              />
              ${state.notesSearch ? `
                <button type="button" id="btn-clear-notes-search" style="background: transparent; border: 0; color: var(--oc-muted); cursor: pointer; padding: 2px;">
                  ${getIcon("close", 12)}
                </button>
              ` : ""}
            </div>

            <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 10px;">
              <div id="notes-subject-filters" role="tablist" aria-label="Filter notes by subject" style="flex: 1; min-width: 0;">
                ${notesSubjectOptions().map((subject) => {
      const isActive = subject.toLowerCase() === String(state.notesSubjectFilter || "All").toLowerCase();
      return `<button type="button" class="notes-subject-pill${isActive ? " active" : ""}" data-subject="${subject}">${subject}</button>`;
    }).join("")}
              </div>

              <div class="hub-results-count" style="font-size: 11px; color: var(--oc-muted); font-family: var(--app-font-mono); white-space: nowrap;">
                Showing <strong>${filtered.length}</strong> of <strong>${totalCount}</strong> resources
              </div>
            </div>
          </div>
        </section>

        <section class="panel hub-converter-card w-full max-w-full box-border" id="hub-file-converter" style="margin-bottom: 20px; padding: 18px 20px;">
          <div class="panel-head" style="padding: 0 0 12px; margin: 0;">
            <div class="panel-title">${getIcon("fileText", 15)} File Converter (.docx ↔ .pdf)</div>
            <span class="panel-meta">Secure server-side conversion</span>
          </div>
          <p style="font-size: 11px; color: var(--oc-muted); margin: 0 0 12px;">Drag and drop a document or browse. Download your converted file instantly.</p>
          <div class="hub-converter-row">
            <div class="upload-zone hub-convert-drop" id="hub-convert-drop">
              <span style="font-size: 12px; font-weight: 700; color: var(--oc-text);">Drop .docx or .pdf here</span>
              <span class="tt-file-name" id="hub-convert-filename">${state.convertFileName || "No file selected"}</span>
              <input type="file" id="hub-convert-input" accept=".docx,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" />
            </div>
            <div class="hub-converter-actions">
              <label class="field-label" for="hub-convert-target">Convert to</label>
              <select id="hub-convert-target" class="field-input">
                <option value="pdf" ${state.convertTarget === "pdf" ? "selected" : ""}>PDF (.pdf)</option>
                <option value="docx" ${state.convertTarget === "docx" ? "selected" : ""}>Word (.docx)</option>
              </select>
              <button type="button" class="primary-btn" id="btn-hub-convert" ${state.convertBusy ? "disabled" : ""}>
                ${state.convertBusy ? "Converting…" : `${getIcon("download", 13)} Convert & download`}
              </button>
            </div>
          </div>
        </section>

        <!-- Responsive Grid of Downloadable Lecture Notes, Slides, and Resources -->
        <div id="student-notes-container" class="knowledge-hub-grid">
          ${renderNotesGridContent(filtered)}
        </div>
      </div>
    `;
  }

  // --- 5. Interactive Assignment Portal View (Role-Adaptive) ---
  function assignmentCreatedMs(item) {
    const stamp = Date.parse(item && (item.created_at || item.updated_at || item.deadline) || "");
    return Number.isFinite(stamp) ? stamp : 0;
  }

  function isAssignmentUrgent(item) {
    if (!item || item.has_submitted) return false;
    const hours = Number(item.hours_remaining);
    return Number.isFinite(hours) && hours >= 0 && hours <= 48;
  }

  function isAssignmentNew(item) {
    const created = assignmentCreatedMs(item);
    return created > 0 && (Date.now() - created) <= 72 * 60 * 60 * 1000;
  }

  function filteredAssignments(list) {
    const items = Array.isArray(list) ? list.slice() : [];
    const mode = String(state.assignmentFilter || "all").toLowerCase();
    if (mode === "urgent") {
      return items.filter(isAssignmentUrgent).sort((a, b) => Number(a.hours_remaining || 0) - Number(b.hours_remaining || 0));
    }
    if (mode === "latest") {
      return items.sort((a, b) => assignmentCreatedMs(b) - assignmentCreatedMs(a));
    }
    return items;
  }

  function renderAssignmentsView() {
    ensureNotesFilterStyles();
    const isFaculty = state.role === "faculty";
    const filter = String(state.assignmentFilter || "all").toLowerCase();
    const assignments = filteredAssignments(state.assignments || []);
    const filterPills = [
      { id: "all", label: "All" },
      { id: "urgent", label: "Urgent" },
      { id: "latest", label: "Latest Added" }
    ];

    return `
      <div class="assignments-view">
        <div class="hero-row">
          <div>
            <div class="eyebrow">${isFaculty ? "Faculty Management" : "Student Portal"} · Assignment Lifecycles</div>
            <h1 class="hero-title">${isFaculty ? "Assignments & Submissions." : "Your Course Assignments."}</h1>
            <p class="hero-copy">${isFaculty
        ? "Create portals, edit or extend deadlines dynamically, and inspect student submissions."
        : "Active assignments for your enrolled subjects and batches, including All Batches posts."}</p>
          </div>
          <div>
            ${isFaculty ? `
              <button class="primary-btn" id="btn-create-assignment-view">
                ${getIcon("plus", 14)} Create Assignment 
              </button>
            ` : ""}
          </div>
        </div>

        <div id="assignment-filter-pills" role="tablist" aria-label="Filter assignments" style="display: flex; gap: 8px; flex-wrap: wrap; margin: 6px 0 14px;">
          ${filterPills.map((pill) => `
            <button type="button" class="notes-subject-pill${filter === pill.id ? " active" : ""}" data-assignment-filter="${pill.id}">${pill.label}</button>
          `).join("")}
        </div>

        <div class="assignment-list">
          ${assignments.length > 0 ? assignments.map((a) => {
          const hasSubmitted = Boolean(a.has_submitted);
          const isUrgent = isAssignmentUrgent(a);
          const isNew = isAssignmentNew(a);

          return `
              <div class="assignment-card">
                <div class="assignment-card-head">
                  <div>
                    <div class="assignment-card-title">${a.title}</div>
                    <div class="assignment-card-meta">
                      <span><strong>Course:</strong> ${a.subject || "Course"}</span>
                      <span>•</span>
                      <span><strong>Batch:</strong> ${a.batch_id || "All Batches"}</span>
                      <span>•</span>
                      <span><strong>Faculty:</strong> ${a.faculty_name || "Course Faculty"}</span>
                    </div>
                  </div>

                  <div style="display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end;">
                    ${isNew ? `<span class="deadline-badge" style="background: rgba(124,58,237,0.14); color: #7c3aed;">New</span>` : ""}
                    ${isUrgent && !hasSubmitted ? `<span class="deadline-badge deadline-urgent">Urgent</span>` : ""}
                    ${hasSubmitted ? `
                      <span class="deadline-badge deadline-submitted">${getIcon("check", 12)} Submitted</span>
                    ` : isUrgent ? `
                      <span class="deadline-badge deadline-urgent">${getIcon("clock", 12)} Due in ${Math.round(a.hours_remaining)}h</span>
                    ` : `
                      <span class="deadline-badge deadline-normal">${getIcon("clock", 12)} Due: ${formatDeadline(a.deadline)}</span>
                    `}
                  </div>
                </div>

                <p style="font-size: 11px; color: var(--oc-muted); margin: 10px 0; line-height: 1.5;">
                  ${a.description || "Review problem description and submit your source code or report."}
                </p>
                ${a.reference_filename || a.has_reference_file ? `
                  <a href="/api/assignments/${a.id}/file" class="mini-btn" style="margin-bottom: 10px; display: inline-flex;" download>
                    ${getIcon("download", 12)} Reference: ${a.reference_filename || "Download file"}
                  </a>
                ` : ""}

                <!-- Actions for Faculty vs Student -->
                <div class="assignment-actions">
                  ${isFaculty ? `
                    <span class="status-pill" style="font-size: 10px;">${a.submission_count || 0} / ${a.total_students || 0} submitted</span>
                    <button class="mini-btn" data-action="edit-assignment" data-id="${a.id}">
                      ${getIcon("edit", 12)} Edit Deadline & Portal
                    </button>
                    <button class="mini-btn" data-action="view-submissions" data-id="${a.id}">
                      ${getIcon("people", 12)} View Submissions (${a.submission_count || 0})
                    </button>
                    <a href="/api/assignments/${a.id}/export" class="mini-btn" download>
                      ${getIcon("download", 12)} Export ZIP
                    </a>
                    <button class="mini-btn danger" data-action="delete-assignment" data-id="${a.id}">
                      ${getIcon("trash", 12)} Delete
                    </button>
                  ` : `
                    ${hasSubmitted ? `
                      <span style="font-size: 10px; color: #71cac7; display: flex; align-items: center; gap: 6px;">
                        ${getIcon("check", 14)} File submitted on ${formatDeadline(a.submission_details?.submitted_at)}
                      </span>
                      <button class="mini-btn" data-action="submit-assignment" data-id="${a.id}">
                        ${getIcon("upload", 12)} Replace Submission
                      </button>
                    ` : `
                      <button class="mini-btn primary" data-action="submit-assignment" data-id="${a.id}">
                        ${getIcon("upload", 12)} Upload & Submit Assignment
                      </button>
                    `}
                  `}
                </div>
              </div>
            `;
        }).join("") : `
            <div class="panel" style="padding: 32px; text-align: center; color: var(--oc-muted);">
              ${getIcon("assignment", 32)}
              <h3 style="color: var(--oc-text); margin: 10px 0 6px;">No assignments found</h3>
              <p style="font-size: 11px;">There are currently no active assignments matching your batch.</p>
            </div>
          `}
        </div>
      </div>
    `;
  }

  function renderJoinLink(session) {
    if (!session.meeting_url) return "";
    return `<a class="meet-btn ${state.role === "faculty" ? "host-mode" : ""}" data-action="join-meeting" data-id="${session.id}"
      href="${escapeAttr(session.meeting_url)}" target="_blank" rel="noopener noreferrer"
      title="${escapeAttr(session.meeting_service)}" style="margin-top: 6px; text-decoration: none;">${getIcon("video", 12)} Join</a>`;
  }

  // --- 6. Timetable & Schedule View ---
  function weeklyTimetableTimes(classes) {
    const DEFAULT_AFTERNOON_SLOTS = ["13:30", "14:30", "15:45"];
    const seen = new Set();
    const addSlot = (value) => {
      const stamp = normalizeGridTime(value);
      if (stamp) seen.add(stamp);
    };

    DEFAULT_AFTERNOON_SLOTS.forEach(addSlot);
    (classes || []).forEach((item) => addSlot(item.start_time || ""));

    const toMinutes = (value) => {
      const parts = String(value).split(":");
      return Number(parts[0] || 0) * 60 + Number(parts[1] || 0);
    };
    return [...seen].sort((a, b) => toMinutes(a) - toMinutes(b));
  }

  function renderTimetableView() {
    const isFaculty = state.role === "faculty";
    const classes = isFaculty ? (state.classes || []) : enrolledSessions(state.classes || []);
    const weekDays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const times = weeklyTimetableTimes(classes);
    const todayName = kolkataWeekday();

    const cellSessions = (day, time) => (classes || []).filter((item) => (
      String(item.weekday || "").toLowerCase() === day.toLowerCase()
      && normalizeGridTime(item.start_time || "") === normalizeGridTime(time)
    ));

    return `
      <div class="timetable-view">
        <div class="hero-row">
          <div>
            <div class="eyebrow">${isFaculty ? "Faculty Control" : "My Timetable"} · Weekly grid</div>
            <h1 class="hero-title">${isFaculty ? "Academic Schedule & Lectures." : "Your enrolled week."}</h1>
            <p class="hero-copy">${isFaculty
        ? "Sessions mapped from the ingested university timetable."
        : "Only the subjects and batch slots you are enrolled in. Unenrolled papers never appear here."}</p>
          </div>
          <div>
            ${isFaculty ? `
              <div style="display: flex; gap: 8px;">
                <button class="secondary-btn" id="btn-upload-timetable-view">${getIcon("upload", 13)} Ingest .xlsx</button>
                <button class="primary-btn" id="btn-sudden-class-view">${getIcon("plus", 13)} Sudden Class</button>
              </div>
            ` : `<div class="date-note">Today <b>${todayName}</b></div>`}
          </div>
        </div>

        ${classes.length ? `
        <section class="panel table-scroll" style="margin-top: 16px; overflow-x: auto;">
          <table style="width: 100%; border-collapse: collapse; min-width: 720px;">
            <thead>
              <tr>
                <th style="text-align: left; padding: 10px 12px; font-size: 10px; color: var(--oc-muted); width: 88px;">Time</th>
                ${weekDays.map((day) => `
                  <th style="text-align: left; padding: 10px 12px; font-size: 10px; color: ${day === todayName ? "#7C3AED" : "var(--oc-muted)"};">${day}${day === todayName ? " · today" : ""}</th>
                `).join("")}
              </tr>
            </thead>
            <tbody>
              ${times.map((time) => `
                <tr style="border-top: 1px solid rgba(147,133,204,0.12);">
                  <td style="padding: 10px 12px; font-weight: 800; color: #a78bfa; font-variant-numeric: tabular-nums; vertical-align: top;">${time}</td>
                  ${weekDays.map((day) => {
                    const slots = cellSessions(day, time);
                    return `
                      <td style="padding: 8px 10px; vertical-align: top; background: ${day === todayName ? "rgba(124,58,237,0.04)" : "transparent"};">
                        ${slots.length ? slots.map((c) => `
                          <div style="margin-bottom: 8px;">
                            <strong style="display: block; font-size: 12px; color: var(--oc-text);">${c.subject}</strong>
                            <span style="display: block; font-size: 10px; color: var(--oc-muted);">${c.faculty_name || "Faculty"}${c.batch ? " · " + c.batch : ""}</span>
                            ${renderJoinLink(c) || `<span style="display: block; font-size: 10px; color: var(--oc-muted); margin-top: 6px;">No meeting link yet</span>`}
                            ${isFaculty ? `<button class="mini-btn" data-action="edit-meeting-link" data-id="${c.id}" style="margin-top: 4px;">${c.meeting_url ? "Edit link" : "Add meeting link"}</button>` : ""}
                            ${isFaculty ? `<button class="mini-btn" data-action="view-attendance" data-id="${c.id}" style="margin-top: 4px;">Attendance</button>` : ""}
                          </div>
                        `).join("") : `<span style="color: var(--oc-muted); font-size: 11px;">—</span>`}
                      </td>
                    `;
                  }).join("")}
                </tr>
              `).join("")}
            </tbody>
          </table>
        </section>
        ` : `<p style="margin-top: 16px; color: var(--oc-muted);">${isFaculty ? "No timetable entries available." : "No enrolled lectures mapped yet. Re-ingest the roster if your electives are missing."}</p>`}
      </div>
    `;
  }

  // --- 7. People Directory View ---
  function renderPeopleView() {
    const isFaculty = state.role === "faculty";
    const people = state.people || [];

    return `
      <div class="directory-view">
        <div class="hero-row">
          <div>
            <div class="eyebrow">${isFaculty ? "Faculty Portal" : "Student Portal"} · Connected Directory</div>
            <h1 class="hero-title">${isFaculty ? "The people behind every class." : 'Meet your <span class="accent">teachers.</span>'}</h1>
            <p class="hero-copy">${isFaculty
        ? "Find teaching teams and batch coordinators. Contact details are limited to official email."
        : "Faculty mapped to the subjects you are enrolled in. Contact details are limited to official email."}</p>
          </div>
          <div class="date-note">${people.length} educator${people.length === 1 ? "" : "s"}</div>
        </div>

        <div class="people-grid">
          ${!people.length ? `<p style="font-size: 11px; color: var(--oc-muted);">${isFaculty ? "No faculty records in the directory yet." : "No faculty mapped to your enrolled subjects yet."}</p>` : ""}
          ${people.map((p) => {
      const inits = (p.full_name || p.name || "Faculty").split(" ").map((n) => n[0]).join("").slice(0, 2).toUpperCase();
      const subjects = (p.subjects || []).filter(Boolean).join(" · ");
      return `
              <article class="panel person-card">
                <div class="person-avatar purple">${inits}</div>
                <div class="person-copy">
                  <strong>${p.full_name || p.name}</strong>
                  <span>${subjects || "Course Faculty"}</span>
                  <small>${p.email || "Email not listed"}</small>
                </div>
                <div class="person-actions">
                  ${p.email ? `<a href="mailto:${p.email}" class="secondary-btn" style="text-decoration: none;">Email</a>` : ""}
                </div>
              </article>
            `;
    }).join("")}
        </div>
      </div>
    `;
  }

  function threadScopeMeta(thread) {
    const scope = String(thread.scope_type || "public").toLowerCase();
    if (scope === "batch") {
      return {
        key: "batch",
        label: "Course batch",
        detail: [thread.batch_id, thread.subject].filter(Boolean).join(" · ") || "Batch thread",
        color: "#61d7da"
      };
    }
    if (scope === "private") {
      return {
        key: "private",
        label: "Private DM",
        detail: thread.recipient_faculty_name ? `To ${thread.recipient_faculty_name}` : "Faculty DM",
        color: "#a78bfa"
      };
    }
    return { key: "public", label: "Public", detail: "Open discussion", color: "#48c78e" };
  }

  function visibleThreads() {
    const filter = state.threadScopeFilter || "all";
    return (state.threads || []).filter((t) => {
      if (filter === "all") return true;
      return String(t.scope_type || "public").toLowerCase() === filter;
    });
  }

  // --- 8. Class Threads View ---
  function renderThreadsView() {
    ensureNotesFilterStyles();
    const isFaculty = state.role === "faculty";
    const threads = visibleThreads();
    const active = state.activeThread;
    const filters = [
      { id: "all", label: "All" },
      { id: "public", label: "Public" },
      { id: "batch", label: "Course batch" },
      { id: "private", label: "Private faculty DMs" }
    ];

    return `
      <div class="threads-view">
        <div class="hero-row">
          <div>
            <div class="eyebrow">Academic Discussion · Scoped Messaging</div>
            <h1 class="hero-title">Class Threads.</h1>
            <p class="hero-copy">${isFaculty
              ? "Post public discussions, batch announcements (email the enrolled class), or reply to private student DMs."
              : "Join public discussions, your batch course threads, or message faculty privately — DMs email the professor."}</p>
          </div>
          <button class="primary-btn" id="btn-open-thread-modal">
            ${getIcon("plus", 14)} ${isFaculty ? "New thread / announcement" : "New thread or faculty DM"}
          </button>
        </div>

        <div id="thread-scope-filters" class="filter-pill-row" role="tablist" aria-label="Filter threads by scope">
          ${filters.map((f) => `
            <button type="button" class="notes-subject-pill filter-pill${state.threadScopeFilter === f.id ? " active" : ""}" data-thread-scope="${f.id}">${f.label}</button>
          `).join("")}
        </div>

        <div style="display: grid; grid-template-columns: ${active ? "minmax(280px, 1fr) minmax(320px, 1.1fr)" : "1fr"}; gap: 14px; align-items: start;">
          <div style="display: grid; gap: 10px;">
            ${threads.length ? threads.map((t) => {
              const meta = threadScopeMeta(t);
              const author = t.author_name || t.by || "Member";
              const initials = String(author).split(" ").map((n) => n[0]).join("").slice(0, 2).toUpperCase();
              const selected = active && Number(active.id) === Number(t.id);
              const replies = t.message_count != null ? t.message_count : (t.count || 0);
              return `
                <button type="button" class="panel thread-list-card${selected ? " selected" : ""}" data-action="open-thread" data-id="${t.id}">
                  <div style="display: flex; align-items: center; gap: 12px; min-width: 0;">
                    <div class="avatar" style="width: 28px; height: 28px; font-size: 10px;">${initials}</div>
                    <div style="min-width: 0;">
                      <strong style="color: var(--oc-text); font-size: 12px; display: block;">${t.title}</strong>
                      <span style="font-size: 10px; color: var(--oc-muted);">${author} · ${meta.detail}</span>
                    </div>
                  </div>
                  <div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">
                    <span class="status-pill" style="border-color: ${meta.color}55; color: ${meta.color};">${meta.label}</span>
                    <span class="status-pill">${replies} ${replies === 1 ? "reply" : "replies"}</span>
                  </div>
                </button>
              `;
            }).join("") : `<p style="font-size: 12px; color: var(--oc-muted);">No threads in this scope yet. Start one to open the conversation.</p>`}
          </div>

          ${active ? `
            <section class="panel" style="padding: 0; overflow: hidden;">
              <div class="panel-head" style="padding: 14px 16px;">
                <div>
                  <div class="panel-title">${active.title}</div>
                  <span class="panel-meta">${threadScopeMeta(active).label}${active.batch_id ? " · " + active.batch_id : ""}${active.subject ? " · " + active.subject : ""}${active.recipient_faculty_name ? " · " + active.recipient_faculty_name : ""}</span>
                </div>
                <button type="button" class="muted-btn" id="btn-close-active-thread">Close</button>
              </div>
              ${active.body ? `<p style="padding: 0 16px 12px; font-size: 12px; color: var(--oc-muted); line-height: 1.45;">${active.body}</p>` : ""}
              <div style="padding: 0 16px 12px; display: grid; gap: 8px; max-height: 360px; overflow-y: auto;">
                ${(active.messages || []).length ? (active.messages || []).map((m) => `
                  <div style="padding: 10px 12px; border-radius: 10px; background: rgba(255,255,255,0.03); border: 1px solid rgba(147,133,204,0.12);">
                    <div style="display: flex; justify-content: space-between; gap: 8px;">
                      <strong style="font-size: 11px; color: var(--oc-text);">${m.author_name || "Member"}</strong>
                      <span style="font-size: 9px; color: var(--oc-muted);">${m.author_role || ""} · ${m.created_at ? formatDeadline(m.created_at) : ""}</span>
                    </div>
                    <p style="margin: 6px 0 0; font-size: 12px; color: var(--oc-text); line-height: 1.45;">${m.body}</p>
                  </div>
                `).join("") : `<p style="font-size: 11px; color: var(--oc-muted);">No replies yet. Be the first to continue the thread.</p>`}
              </div>
              <form id="form-thread-reply" style="padding: 12px 16px 16px; border-top: 1px solid rgba(147,133,204,0.12); display: grid; gap: 8px;">
                <textarea id="thread-reply-input" class="field-input" style="height: 64px; resize: none;" placeholder="${isFaculty && String(active.scope_type).toLowerCase() === "batch" ? "Post a batch announcement (students are emailed)…" : "Write a reply…"}" required></textarea>
                <div style="display: flex; justify-content: flex-end;">
                  <button type="submit" class="primary-btn">${getIcon("threads", 13)} Send</button>
                </div>
              </form>
            </section>
          ` : ""}
        </div>
      </div>
    `;
  }

  // --- 9. Modals Layer ---
  function renderActiveModal() {
    if (!state.activeModal) return "";

    switch (state.activeModal) {
      case "assignment_create":
        return renderCreateAssignmentModal();
      case "assignment_edit":
        return renderEditAssignmentModal();
      case "assignment_submit":
        return renderSubmitAssignmentModal();
      case "submissions_view":
        return renderSubmissionsViewModal();
      case "sudden_class":
        return renderSuddenClassModal();
      case "meeting_link":
        return renderMeetingLinkModal();
      case "upload_timetable":
        return renderUploadTimetableModal();
      case "manage_batches":
        return renderManageBatchesModal();
      case "thread":
        return renderStartThreadModal();
      case "attendance_roster":
        return renderAttendanceRosterModal();
      default:
        return "";
    }
  }

  function renderCreateAssignmentModal() {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Upload assignment </h2>
              <p>Set the deadline once and dispatch automated notification emails to all enrolled students.</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <form id="form-create-assignment">
            <label class="field-label" for="assign-title">Assignment title</label>
            <input id="assign-title" class="field-input" required placeholder="e.g. Assignment 3: Graph Traversal" />

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div>
                <label class="field-label" for="assign-subject">Course Subject</label>
                <select id="assign-subject" class="field-input" required>
                  ${subjectSelectOptions("")}
                </select>
              </div>
              <div>
                <label class="field-label" for="assign-batch">Target Batch</label>
                <select id="assign-batch" class="field-input" required disabled>
                  ${batchSelectOptions([], "", false)}
                </select>
              </div>
            </div>

            <label class="field-label" for="assign-deadline">Final Submission Deadline</label>
            <input id="assign-deadline" class="field-input" type="datetime-local" required />

            <label class="field-label" for="assign-desc">Instructions & Guidelines</label>
            <textarea id="assign-desc" class="field-input" style="height: 60px; resize: none;" placeholder="Instructions for the students..."></textarea>

            <label class="field-label" for="assign-file">Attach Reference File</label>
            <input
              id="assign-file"
              name="assignment_file"
              class="field-input"
              type="file"
              accept=".pdf,.doc,.docx,.xls,.xlsx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            />
            <p style="font-size: 10px; color: var(--oc-muted); margin: -6px 0 12px;">PDF, Word, or Excel (.pdf, .doc, .docx, .xls, .xlsx). Optional.</p>

            <div style="background: rgba(167, 139, 250, 0.1); border: 1px solid rgba(167, 139, 250, 0.2); border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; font-size: 10px; color: var(--oc-muted); display: flex; align-items: center; gap: 8px;">
              ${getIcon("shield", 14)}
              <span>Automated background task will send formatted assignment notification emails to the batch upon creation.</span>
            </div>

            <div class="modal-actions">
              <button type="button" class="secondary-btn" id="btn-cancel-modal">Cancel</button>
              <button type="submit" class="primary-btn" ${state.loading ? "disabled" : ""}>
                ${state.loading ? `<span class="spinner"></span>` : `${getIcon("upload", 13)} Save portal & Dispatch blast`}
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderEditAssignmentModal() {
    const a = state.modalData || {};
    let deadlineVal = "";
    if (a.deadline) {
      try {
        const d = new Date(a.deadline);
        deadlineVal = d.toISOString().slice(0, 16);
      } catch { }
    }

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Edit Assignment Portal</h2>
              <p>Dynamically extend or change deadlines and modify assignment guidelines.</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <form id="form-edit-assignment">
            <label class="field-label" for="edit-title">Assignment title</label>
            <input id="edit-title" class="field-input" required value="${a.title || ""}" />

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div>
                <label class="field-label" for="edit-subject">Course Subject</label>
                <select id="edit-subject" class="field-input" required>
                  ${subjectSelectOptions(a.subject || "")}
                </select>
              </div>
              <div>
                <label class="field-label" for="edit-batch">Target Batch</label>
                <select id="edit-batch" class="field-input" required ${a.subject ? "" : "disabled"}>
                  ${batchSelectOptions(state.batchesBySubject[a.subject] || ["All Batches", a.batch_id].filter(Boolean), a.batch_id || "All Batches", Boolean(a.subject))}
                </select>
              </div>
            </div>

            <label class="field-label" for="edit-deadline">Dynamically Adjust Deadline</label>
            <input id="edit-deadline" class="field-input" type="datetime-local" required value="${deadlineVal}" />

            <label class="field-label" for="edit-desc">Instructions</label>
            <textarea id="edit-desc" class="field-input" style="height: 60px; resize: none;">${a.description || ""}</textarea>

            <div class="modal-actions">
              <button type="button" class="secondary-btn" id="btn-cancel-modal">Cancel</button>
              <button type="submit" class="primary-btn" ${state.loading ? "disabled" : ""}>
                ${state.loading ? `<span class="spinner"></span>` : `${getIcon("check", 13)} Update Deadline`}
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderSubmitAssignmentModal() {
    const a = state.modalData || {};
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Submit Assignment</h2>
              <p>${a.title || "Assignment Submission"} · ${a.batch_id}</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <form id="form-submit-assignment">
            <label class="upload-zone" id="upload-zone-drop">
              ${getIcon("upload", 28)}
              <strong style="color: var(--oc-text);">Choose submission file</strong>
              <span>PDF, Word (.docx), or image up to 25 MB</span>
              <input type="file" id="submit-file-input" accept=".pdf,.docx,.png,.jpg,.jpeg,.gif,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" style="display: none;" />
            </label>
            <div id="selected-file-name" style="font-size: 11px; color: #61d7da; margin-bottom: 12px; text-align: center;"></div>
            <div id="submit-convert-hint" style="display: none; font-size: 10px; color: var(--oc-muted); text-align: center; margin-bottom: 10px;"></div>

            <div class="modal-actions modal-actions--submit">
              <div class="modal-actions-start">
                <button type="button" class="secondary-btn" id="btn-cancel-modal">Cancel</button>
                <button type="button" class="submit-convert-btn secondary-btn" id="btn-convert-submit" disabled title="Choose a .docx or .pdf file to convert">
                  Convert &amp; Submit
                </button>
              </div>
              <button type="submit" class="primary-btn modal-submit-primary" id="btn-do-submit" disabled>
                ${getIcon("check", 13)} Upload &amp; Submit
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderSubmissionsViewModal() {
    const a = state.modalData || {};
    const list = state.submissions || [];

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" style="width: min(580px, 100%);" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Submissions for ${a.title || "Assignment"}</h2>
              <p>${list.length} student submissions received</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <div style="max-height: 320px; overflow-y: auto; margin: 12px 0;">
            ${list.length > 0 ? list.map((s) => `
              <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(138,127,195,0.15); border-radius: 8px; padding: 12px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
                <div>
                  <strong style="color: var(--oc-text); font-size: 12px;">${s.student_name || "Student " + s.student_id}</strong>
                  <div style="font-size: 10px; color: var(--oc-muted);">${s.original_filename || "submission.pdf"} · ${formatDeadline(s.submitted_at)}</div>
                </div>
                <span class="status-pill" style="color: #48c78e; border-color: #48c78e44;">Submitted</span>
              </div>
            `).join("") : `<p style="font-size: 11px; color: var(--oc-muted); text-align: center; padding: 20px;">No student submissions recorded yet.</p>`}
          </div>

          <div class="modal-actions">
            <button class="primary-btn" id="btn-cancel-modal">Done</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderSuddenClassModal() {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Schedule a Sudden Class</h2>
              <p>Schedules the class and emails the batch.</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <form id="form-sudden-class">
            <label class="field-label" for="sudden-title">Session Title</label>
            <input id="sudden-title" class="field-input" required placeholder="e.g. Graph Traversal Algorithms Review" />

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div>
                <label class="field-label" for="sudden-subject">Course Subject</label>
                <select id="sudden-subject" class="field-input" required>
                  ${subjectSelectOptions("")}
                </select>
              </div>
              <div>
                <label class="field-label" for="sudden-batch">Target Batch</label>
                <select id="sudden-batch" class="field-input" required disabled>
                  ${batchSelectOptions([], "", false)}
                </select>
              </div>
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div>
                <label class="field-label" for="sudden-date">Date</label>
                <input id="sudden-date" class="field-input" type="date" required value="${new Date().toISOString().slice(0, 10)}" />
              </div>
              <div>
                <label class="field-label" for="sudden-time">Time</label>
                <input id="sudden-time" class="field-input" type="time" required value="17:00" />
              </div>
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div>
                <label class="field-label" for="sudden-duration">Duration</label>
                <select id="sudden-duration" class="field-input">
                  <option value="60">60 minutes</option>
                  <option value="45">45 minutes</option>
                  <option value="90">90 minutes</option>
                </select>
              </div>
            </div>

            <label class="field-label" for="sudden-meeting-url">Meeting link (optional)</label>
            <input id="sudden-meeting-url" class="field-input" type="url" placeholder="Google Meet, Teams or Zoom link" />
            <p id="sudden-class-error" role="alert" style="font-size: 11px; color: #dc2626; margin: 0 0 12px;"></p>

            <div class="delivery-options" style="padding: 10px; margin-bottom: 14px;">
              <label style="display: flex; align-items: center; gap: 8px; font-size: 10px; color: var(--oc-muted);">
                <input type="checkbox" id="sudden-send-email" checked />
                Auto-dispatch alert emails to enrolled batch students
              </label>
            </div>

            <div class="modal-actions">
              <button type="button" class="secondary-btn" id="btn-cancel-modal">Cancel</button>
              <button type="submit" class="primary-btn" ${state.loading ? "disabled" : ""}>
                ${state.loading ? `<span class="spinner"></span>` : `${getIcon("video", 13)} Schedule & Dispatch`}
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderMeetingLinkModal() {
    const c = state.modalData || {};
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Meeting link</h2>
              <p>${escapeHtml([c.subject, c.batch, c.weekday, c.start_time].filter(Boolean).join(" · "))}</p>
            </div>
            <button class="close-btn" id="btn-close-modal" aria-label="Close">${getIcon("close", 16)}</button>
          </div>
          <form id="form-meeting-link">
            <label class="field-label" for="meeting-url">Google Meet, Teams or Zoom link</label>
            <input id="meeting-url" class="field-input" type="url" required placeholder="https://" value="${escapeAttr(c.meeting_url)}" aria-describedby="meeting-url-error" />
            <p id="meeting-url-error" role="alert" style="font-size: 11px; color: #dc2626; margin: 0 0 12px;"></p>
            <div class="modal-actions">
              ${c.meeting_url ? `<button type="button" class="secondary-btn" id="btn-remove-meeting-link">Remove link</button>` : ""}
              <button type="button" class="secondary-btn" id="btn-cancel-modal">Cancel</button>
              <button type="submit" class="primary-btn">Save link</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderUploadTimetableModal() {
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Upload Academic Workbooks</h2>
              <p>Ingest Master Data.xlsx (identity + batch matrix) and Time Table.xlsx (weekly schedule) separately.</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <form id="form-upload-timetable">
            <label class="upload-zone${state.pendingMasterFile ? " has-file" : ""}" id="upload-zone-master">
              ${getIcon("upload", 28)}
              <strong style="color: var(--oc-text);">${state.pendingMasterFile ? "Master Data selected" : "Drop Master Data.xlsx"}</strong>
              <span>Students-Testng + Batch Allocation</span>
              <input type="file" id="master-file-input" accept=".xlsx,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />
            </label>
            <div id="master-file-name" class="tt-file-name">${state.pendingMasterFile ? state.pendingMasterFile.name : ""}</div>
            <label class="upload-zone${state.pendingTimetableFile ? " has-file" : ""}" id="upload-zone-tt" style="margin-top: 10px;">
              ${getIcon("upload", 28)}
              <strong style="color: var(--oc-text);">${state.pendingTimetableFile ? "Time Table selected" : "Drop Time Table.xlsx"}</strong>
              <span>Sheet1 weekly schedule · Monday–Saturday</span>
              <input type="file" id="tt-file-input" accept=".xlsx,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />
            </label>
            <div id="tt-file-name" class="tt-file-name">${state.pendingTimetableFile ? state.pendingTimetableFile.name : ""}</div>

            <div class="modal-actions">
              <button type="button" class="secondary-btn" id="btn-cancel-modal" ${state.loading ? "disabled" : ""}>Cancel</button>
              <button type="submit" class="primary-btn" id="btn-do-upload-tt" ${state.pendingTimetableFile && !state.loading ? "" : "disabled"}>
                ${state.loading ? `<span class="spinner"></span> Ingesting…` : `${getIcon("upload", 13)} Ingest Timetable`}
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderManageBatchesModal() {
    const batches = state.batches || [];
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>Manage Batches</h2>
              <p>Active learning groups and roster sizes.</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <div style="display: grid; gap: 8px; margin: 14px 0;">
            ${batches.length ? batches.map((b) => `
              <div class="schedule-item" style="background: rgba(255,255,255,0.02); padding: 11px; border-radius: 8px; border: 1px solid rgba(147,133,204,0.15);">
                <div class="avatar" style="width: 27px; height: 27px;">${String(b.name || "B").slice(0, 2)}</div>
                <div class="schedule-details">
                  <strong>${b.name}</strong>
                  <span>${b.learner_count || 0} enrolled learners${b.subject ? " · " + b.subject : ""}</span>
                </div>
                ${getIcon("check", 15, "accent")}
              </div>
            `).join("") : `<p style="font-size: 11px; color: var(--oc-muted);">No batches in the ingested roster yet.</p>`}
          </div>

          <div class="modal-actions">
            <button class="primary-btn" id="btn-cancel-modal">Done</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderStartThreadModal() {
    const isFaculty = state.role === "faculty";
    const scope = state.threadComposeScope || "public";
    const subjects = facultyNoteSubjects();
    const faculty = state.people || [];
    const studentBatch = (state.user && state.user.batch_id) || "";

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" onclick="event.stopPropagation()">
          <div class="modal-head">
            <div>
              <h2>${isFaculty ? "Start a thread or announcement" : "Start a thread or faculty DM"}</h2>
              <p>Choose who can see this conversation. Public threads stay silent on email; batch announcements and private DMs notify the right inbox.</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <form id="form-start-thread">
            <label class="field-label">Scope</label>
            <div id="thread-scope-choices" style="display: grid; gap: 8px; margin-bottom: 12px;">
              <label class="field-input" style="display: flex; align-items: center; gap: 8px; cursor: pointer;">
                <input type="radio" name="thread_scope" value="public" ${scope === "public" ? "checked" : ""} />
                Public discussion — visible to everyone, no email blast
              </label>
              <label class="field-input" style="display: flex; align-items: center; gap: 8px; cursor: pointer;">
                <input type="radio" name="thread_scope" value="batch" ${scope === "batch" ? "checked" : ""} />
                Course batch — ${isFaculty ? "emails enrolled students when you post" : "visible to your batch and subject"}
              </label>
              <label class="field-input" style="display: flex; align-items: center; gap: 8px; cursor: pointer;">
                <input type="radio" name="thread_scope" value="private" ${scope === "private" ? "checked" : ""} />
                Private faculty DM — emails the professor
              </label>
            </div>

            <label class="field-label" for="thread-title-input">${scope === "private" ? "Message title" : "Thread title"}</label>
            <input id="thread-title-input" class="field-input" required placeholder="${scope === "private" ? "e.g. Office hours question" : "What are we exploring?"}" />

            <label class="field-label" for="thread-body-input">Opening message</label>
            <textarea id="thread-body-input" class="field-input" style="height: 72px; resize: none;" placeholder="Write the first post…"></textarea>

            <div id="thread-batch-fields" style="display: ${scope === "batch" ? "grid" : "none"}; gap: 10px;">
              <div>
                <label class="field-label" for="thread-subject-input">Course Subject</label>
                <select id="thread-subject-input" class="field-input">
                  ${subjectSelectOptions("")}
                </select>
              </div>
              <div>
                <label class="field-label" for="thread-batch-input">Target Batch</label>
                ${isFaculty ? `
                  <select id="thread-batch-input" class="field-input" disabled>
                    ${batchSelectOptions([], "", false)}
                  </select>
                ` : `
                  <input id="thread-batch-input" class="field-input" value="${studentBatch}" readonly />
                `}
              </div>
            </div>

            <div id="thread-faculty-fields" style="display: ${scope === "private" ? "grid" : "none"}; gap: 10px;">
              <label class="field-label" for="thread-faculty-input">Faculty recipient</label>
              <select id="thread-faculty-input" class="field-input">
                ${faculty.map((f) => `<option value="${f.id}">${f.full_name || f.name}${f.email ? " · " + f.email : ""}</option>`).join("")}
              </select>
            </div>

            <div class="modal-actions">
              <button type="button" class="secondary-btn" id="btn-cancel-modal">Cancel</button>
              <button type="submit" class="primary-btn">${scope === "private" ? "Send private message" : "Start thread"}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  // --- Attendance Smart Roster Modal ---
  function renderAttendanceRosterModal() {
    const roster = state.attendanceRoster;
    if (!roster) {
      return `
        <div class="modal-backdrop" id="modal-backdrop">
          <div class="modal" onclick="event.stopPropagation()">
            <div class="modal-head">
              <div><h2>Attendance Roster</h2><p>Loading...</p></div>
              <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
            </div>
            <div style="padding: 32px; text-align: center;"><span class="spinner"></span></div>
          </div>
        </div>
      `;
    }

    const { class_id, subject, batch, class_date, start_time, faculty_name, total_enrolled, present_count, roster: rows } = roster;
    const absent_count = total_enrolled - present_count;
    const pct = total_enrolled > 0 ? Math.round((present_count / total_enrolled) * 100) : 0;

    const statusColor = (s) => {
      if (s === "Present") return { bg: "rgba(72,199,142,0.15)", text: "#48c78e", border: "rgba(72,199,142,0.3)" };
      if (s === "Late") return { bg: "rgba(255,193,7,0.15)", text: "#ffc107", border: "rgba(255,193,7,0.3)" };
      return { bg: "rgba(255,107,107,0.12)", text: "#ff8b7b", border: "rgba(255,107,107,0.25)" };
    };

    const cycleStatus = (current) => {
      if (current === "Present") return "Late";
      if (current === "Late") return "Absent";
      return "Present";
    };

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" style="width: min(680px, 96vw); max-height: 90vh; display: flex; flex-direction: column;" onclick="event.stopPropagation()">
          <!-- Header -->
          <div class="modal-head" style="flex-shrink: 0;">
            <div>
              <h2 style="display: flex; align-items: center; gap: 8px;">${getIcon("attendance", 18)} Attendance & Logs</h2>
              <p>${subject} · Batch ${batch} · ${class_date || "Today"} ${start_time || ""} · Faculty: ${faculty_name || "—"}</p>
            </div>
            <button class="close-btn" id="btn-close-modal">${getIcon("close", 16)}</button>
          </div>

          <!-- Stats Bar -->
          <div style="flex-shrink: 0; display: flex; gap: 12px; padding: 14px 20px; background: rgba(167,139,250,0.06); border-bottom: 1px solid rgba(147,133,204,0.14);">
            <div style="flex: 1; text-align: center;">
              <div style="font-size: 22px; font-weight: 800; color: #48c78e;">${present_count}</div>
              <div style="font-size: 9px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Present</div>
            </div>
            <div style="flex: 1; text-align: center;">
              <div style="font-size: 22px; font-weight: 800; color: #ff8b7b;">${absent_count}</div>
              <div style="font-size: 9px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Absent</div>
            </div>
            <div style="flex: 1; text-align: center;">
              <div style="font-size: 22px; font-weight: 800; color: #a78bfa;">${pct}%</div>
              <div style="font-size: 9px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Attendance</div>
            </div>
            <div style="flex: 1; text-align: center;">
              <div style="font-size: 22px; font-weight: 800; color: var(--oc-text);">${total_enrolled}</div>
              <div style="font-size: 9px; color: var(--oc-muted); text-transform: uppercase; letter-spacing: 0.08em;">Enrolled</div>
            </div>
          </div>

          <!-- Instructions -->
          <div style="flex-shrink: 0; padding: 10px 20px; background: rgba(167,139,250,0.04); border-bottom: 1px solid rgba(147,133,204,0.1); font-size: 10px; color: var(--oc-muted); display: flex; align-items: center; gap: 7px;">
            ${getIcon("sparkles", 12)}
            <span>Click any status badge to toggle: <strong style="color:#48c78e">Present</strong> → <strong style="color:#ffc107">Late</strong> → <strong style="color:#ff8b7b">Absent</strong>. Auto-populated from student check-ins.</span>
          </div>

          <!-- Roster List -->
          <div id="attendance-roster-list" style="flex: 1; overflow-y: auto; padding: 12px 20px; display: grid; gap: 6px;">
            ${(rows || []).map((r, idx) => {
      const sc = statusColor(r.status);
      const initials = String(r.student_name || "").split(" ").map(n => n[0]).join("").slice(0, 2).toUpperCase();
      const ts = r.timestamp ? new Date(r.timestamp).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : null;
      return `
                <div class="attendance-row" data-idx="${idx}" data-student-id="${r.student_id}" data-student-name="${r.student_name || ""}" data-batch-id="${r.batch_id || ""}" data-status="${r.status}" style="display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px; background: rgba(255,255,255,0.02); border: 1px solid rgba(147,133,204,0.12); transition: border-color 0.15s;">
                  <div style="width: 32px; height: 32px; border-radius: 50%; background: rgba(167,139,250,0.18); color: #a78bfa; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">${initials}</div>
                  <div style="flex: 1; min-width: 0;">
                    <div style="font-size: 12px; font-weight: 700; color: var(--oc-text);">${r.student_name}</div>
                    <div style="font-size: 10px; color: var(--oc-muted);">ID: ${r.student_id} · Batch: ${r.batch_id || batch}${ts ? " · Checked in: " + ts : ""}</div>
                  </div>
                  <button type="button" class="attendance-status-toggle" data-idx="${idx}" style="cursor: pointer; font-size: 10px; font-weight: 700; padding: 5px 12px; border-radius: 6px; border: 1px solid ${sc.border}; background: ${sc.bg}; color: ${sc.text}; font-family: inherit; transition: all 0.15s;">
                    ${r.status}
                  </button>
                  ${r.verified_by_faculty ? `<span style="font-size: 9px; color: #a78bfa; opacity: 0.7;">${getIcon("check", 10)} Faculty</span>` : ""}
                </div>
              `;
    }).join("")}
          </div>

          <!-- Actions -->
          <div class="modal-actions" style="flex-shrink: 0; border-top: 1px solid rgba(147,133,204,0.14); padding-top: 14px;">
            <a href="/api/attendance/session/${class_id}/export" class="secondary-btn" download style="display: inline-flex; align-items: center; gap: 7px; text-decoration: none;">
              ${getIcon("download", 13)} Download CSV
            </a>
            <div style="margin-left: auto; display: flex; gap: 8px;">
              <button type="button" class="secondary-btn" id="btn-cancel-modal">Close</button>
              <button type="button" class="primary-btn" id="btn-save-attendance" ${state.loading ? "disabled" : ""}>
                ${state.loading ? `<span class="spinner"></span>` : `${getIcon("check", 13)} Save & Finalize Roster`}
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function bindSubjectBatchPair(subjectId, batchId) {
    const subjectEl = document.getElementById(subjectId);
    const batchEl = document.getElementById(batchId);
    if (!subjectEl || !batchEl || String(batchEl.tagName).toUpperCase() !== "SELECT") return;
    const fillBatches = async () => {
      const subject = subjectEl.value;
      if (!subject) {
        batchEl.disabled = true;
        batchEl.innerHTML = batchSelectOptions([], "", false);
        return;
      }
      batchEl.disabled = true;
      const previous = batchEl.value;
      const batches = await api.loadBatchesForSubject(subject);
      batchEl.innerHTML = batchSelectOptions(batches, previous, true);
      batchEl.disabled = false;
    };
    subjectEl.addEventListener("change", fillBatches);
    if (subjectEl.value) fillBatches();
    else {
      batchEl.disabled = true;
      batchEl.innerHTML = batchSelectOptions([], "", false);
    }
  }

  // --- 10. Workspace Event Bindings ---
  function syncMobileNavBodyLock() {
    if (typeof document === "undefined") return;
    document.body.classList.toggle("oc-mobile-nav-open", !!state.mobileNavOpen);
  }

  function closeMobileNav() {
    if (state.mobileNavOpen) {
      state.mobileNavOpen = false;
      syncMobileNavBodyLock();
      render();
    }
  }

  function bindWorkspaceEvents() {
    const btnMobileNav = document.getElementById("btn-mobile-nav");
    if (btnMobileNav) {
      btnMobileNav.addEventListener("click", () => {
        state.mobileNavOpen = !state.mobileNavOpen;
        syncMobileNavBodyLock();
        render();
      });
    }
    const sidebarBackdrop = document.getElementById("sidebar-backdrop");
    if (sidebarBackdrop) {
      sidebarBackdrop.addEventListener("click", closeMobileNav);
    }
    if (!window.__ocMobileNavResizeBound) {
      window.__ocMobileNavResizeBound = true;
      window.addEventListener("resize", () => {
        if (window.innerWidth >= 768) closeMobileNav();
      });
    }

    // Navigation Tabs
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        if (tab) {
          state.currentTab = tab;
          closeMobileNav();
          if (tab === "my-achievements" || tab === "My Achievements") {
            api.loadCredentials().then(() => render());
            return;
          }
          render();
        }
      });
    });

    const isActualFaculty = (state.user && state.user.role ? state.user.role : "STUDENT").toUpperCase() === "FACULTY";

    // Sign Out Action Handlers
    const btnLogout = document.getElementById("btn-logout");
    if (btnLogout) {
      btnLogout.addEventListener("click", () => api.logout());
    }
    const btnSidebarSignout = document.getElementById("btn-sidebar-signout");
    if (btnSidebarSignout) {
      btnSidebarSignout.addEventListener("click", () => api.logout());
    }
    const btnTopbarSignout = document.getElementById("btn-topbar-signout");
    if (btnTopbarSignout) {
      btnTopbarSignout.addEventListener("click", () => api.logout());
    }

    const btnTheme = document.getElementById("btn-theme-toggle");
    if (btnTheme) {
      btnTheme.addEventListener("click", () => toggleTheme());
    }

    bindAiWidgetEvents();
    bindWorkspaceSettingsEvents();
    bindHubConverterEvents();
    bindFacultyAttendanceUploadEvents();
    bindAchievementsEvents();

    // Floating action button
    const btnFloating = document.getElementById("btn-floating-action");
    if (btnFloating) {
      btnFloating.addEventListener("click", () => {
        if (isActualFaculty && state.role === "faculty") {
          state.activeModal = "sudden_class";
        } else {
          state.activeModal = "thread";
        }
        render();
      });
    }

    // Faculty dashboard action triggers
    const btnOpenUpload = document.getElementById("btn-open-upload-modal");
    if (btnOpenUpload) btnOpenUpload.addEventListener("click", () => { state.pendingTimetableFile = null; state.activeModal = "upload_timetable"; render(); });

    const btnOpenSudden = document.getElementById("btn-open-sudden-class");
    if (btnOpenSudden) btnOpenSudden.addEventListener("click", () => { state.activeModal = "sudden_class"; render(); });

    const btnQuickSudden = document.getElementById("btn-quick-sudden-class");
    if (btnQuickSudden) btnQuickSudden.addEventListener("click", () => { state.activeModal = "sudden_class"; render(); });

    const openAssignmentCreate = async () => {
      await api.loadSubjects();
      state.activeModal = "assignment_create";
      render();
    };
    const btnQuickAssign = document.getElementById("btn-quick-new-assignment");
    if (btnQuickAssign) btnQuickAssign.addEventListener("click", () => openAssignmentCreate());

    const btnCreateAssignView = document.getElementById("btn-create-assignment-view");
    if (btnCreateAssignView) btnCreateAssignView.addEventListener("click", () => openAssignmentCreate());

    const assignmentFilters = document.getElementById("assignment-filter-pills");
    if (assignmentFilters) {
      assignmentFilters.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-assignment-filter]");
        if (!btn) return;
        state.assignmentFilter = btn.getAttribute("data-assignment-filter") || "all";
        render();
      });
    }

    const btnManageBatches = document.getElementById("btn-manage-batches");
    if (btnManageBatches) btnManageBatches.addEventListener("click", () => { state.activeModal = "manage_batches"; render(); });

    const btnTriggerReminders = document.getElementById("btn-trigger-reminders");
    if (btnTriggerReminders) btnTriggerReminders.addEventListener("click", () => api.triggerReminders());

    const btnUploadTtView = document.getElementById("btn-upload-timetable-view");
    if (btnUploadTtView) btnUploadTtView.addEventListener("click", () => { state.pendingTimetableFile = null; state.activeModal = "upload_timetable"; render(); });

    const btnSuddenClassView = document.getElementById("btn-sudden-class-view");
    if (btnSuddenClassView) btnSuddenClassView.addEventListener("click", () => { state.activeModal = "sudden_class"; render(); });

    const btnOpenThread = document.getElementById("btn-open-thread-modal");
    if (btnOpenThread) {
      btnOpenThread.addEventListener("click", () => {
        state.threadComposeScope = "public";
        state.activeModal = "thread";
        render();
      });
    }

    const threadScopeFilters = document.getElementById("thread-scope-filters");
    if (threadScopeFilters) {
      threadScopeFilters.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-thread-scope]");
        if (!btn) return;
        state.threadScopeFilter = btn.dataset.threadScope || "all";
        render();
      });
    }

    document.querySelectorAll('[data-action="open-thread"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        api.loadThread(Number(btn.dataset.id));
      });
    });

    const closeThread = document.getElementById("btn-close-active-thread");
    if (closeThread) {
      closeThread.addEventListener("click", () => {
        state.activeThread = null;
        render();
      });
    }

    const replyForm = document.getElementById("form-thread-reply");
    if (replyForm) {
      replyForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const input = document.getElementById("thread-reply-input");
        const body = input && input.value.trim();
        if (body && state.activeThread) {
          api.postThreadMessage(state.activeThread.id, body);
        }
      });
    }

    const btnPrintAttendance = document.getElementById("btn-print-attendance-report");
    if (btnPrintAttendance) {
      btnPrintAttendance.addEventListener("click", () => window.print());
    }

    const uploadNotesForm = document.getElementById("upload-notes-form");
    if (uploadNotesForm) {
      uploadNotesForm.addEventListener("submit", handleUploadNotes);
    }

    if (document.getElementById("student-notes-container")) {
      bindNotesFilterBar();
      if (!state.notes || state.notes.length === 0) {
        loadStudentNotes();
      } else {
        renderFilteredStudentNotes();
      }
    }

    document.querySelectorAll('[data-action="open-knowledge-hub"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        state.currentTab = "knowledge-hub";
        render();
      });
    });

    document.querySelectorAll('[data-action="graph-nav"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        navigateKnowledgeGraph(btn.dataset.target, {
          noteId: btn.dataset.noteId,
          assignmentId: btn.dataset.assignmentId,
          threadId: btn.dataset.threadId,
          subject: btn.dataset.subject,
        });
      });
    });

    // Meeting links: the browser opens the link itself; students are also checked in
    document.querySelectorAll('[data-action="join-meeting"]').forEach((link) => {
      link.addEventListener("click", async () => {
        if (state.role === "faculty") return;
        await api.attendanceCheckIn(link.dataset.id);
        if (state.currentTab === "Dashboard") render();
      });
    });

    document.querySelectorAll('[data-action="edit-meeting-link"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        state.modalData = state.classes.find((c) => Number(c.id) === Number(btn.dataset.id));
        state.activeModal = "meeting_link";
        render();
      });
    });

    // Attendance roster view (faculty timetable)
    document.querySelectorAll('[data-action="view-attendance"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.id);
        api.loadSessionRoster(id);
      });
    });

    // Assignment buttons
    document.querySelectorAll('[data-action="edit-assignment"]').forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.id);
        const a = state.assignments.find((item) => item.id === id);
        await api.loadSubjects();
        state.modalData = a;
        state.activeModal = "assignment_edit";
        render();
      });
    });

    document.querySelectorAll('[data-action="view-submissions"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.id);
        const a = state.assignments.find((item) => item.id === id);
        state.modalData = a;
        api.viewSubmissions(id);
      });
    });

    document.querySelectorAll('[data-action="delete-assignment"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.id);
        api.deleteAssignment(id);
      });
    });

    document.querySelectorAll('[data-action="submit-assignment"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.id);
        const a = state.assignments.find((item) => item.id === id);
        state.modalData = a;
        state.activeModal = "assignment_submit";
        render();
      });
    });

    // Modal Close
    bindModalEvents();
  }

  function bindModalEvents() {
    const backdrop = document.getElementById("modal-backdrop");
    const closeBtn = document.getElementById("btn-close-modal");
    const cancelBtn = document.getElementById("btn-cancel-modal");

    const closeModal = () => {
      state.activeModal = null;
      state.modalData = null;
      render();
    };

    if (backdrop) backdrop.addEventListener("click", closeModal);
    if (closeBtn) closeBtn.addEventListener("click", closeModal);
    if (cancelBtn) cancelBtn.addEventListener("click", closeModal);

    // Create Assignment Form
    const formCreate = document.getElementById("form-create-assignment");
    if (formCreate) {
      formCreate.addEventListener("submit", (e) => {
        e.preventDefault();
        const title = document.getElementById("assign-title").value.trim();
        const subject = document.getElementById("assign-subject").value.trim();
        const batch_id = document.getElementById("assign-batch").value.trim();
        const deadline = document.getElementById("assign-deadline").value;
        const description = document.getElementById("assign-desc").value.trim();
        const fileInput = document.getElementById("assign-file");
        const file = fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;

        api.createAssignment({
          title,
          subject,
          batch_id,
          deadline: new Date(deadline).toISOString(),
          description
        }, file);
      });
    }

    // Edit Assignment Form
    const formEdit = document.getElementById("form-edit-assignment");
    if (formEdit) {
      formEdit.addEventListener("submit", (e) => {
        e.preventDefault();
        const title = document.getElementById("edit-title").value.trim();
        const subject = document.getElementById("edit-subject").value.trim();
        const batch_id = document.getElementById("edit-batch").value.trim();
        const deadline = document.getElementById("edit-deadline").value;
        const description = document.getElementById("edit-desc").value.trim();

        api.updateAssignment(state.modalData.id, {
          title,
          subject,
          batch_id,
          deadline: new Date(deadline).toISOString(),
          description
        });
      });
    }

    // Submit Assignment Form (File Picker & Dropzone)
    const formSubmit = document.getElementById("form-submit-assignment");
    const dropZone = document.getElementById("upload-zone-drop");
    const fileInput = document.getElementById("submit-file-input");
    const fileNameDisplay = document.getElementById("selected-file-name");
    const submitBtn = document.getElementById("btn-do-submit");
    const convertBtn = document.getElementById("btn-convert-submit");
    const convertHint = document.getElementById("submit-convert-hint");
    let chosenFile = null;

    const submitConvertMeta = (file) => {
      if (!file || !file.name) {
        return {
          ready: false,
          label: "Convert & Submit",
          hint: "",
          title: "Choose a .docx or .pdf file to convert",
        };
      }
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".docx")) {
        return {
          ready: true,
          label: "Convert to PDF & Submit",
          hint: "Word file detected — we'll convert to PDF on the server, then submit.",
          title: "Convert to PDF via /api/tools/convert, then submit",
        };
      }
      if (lower.endsWith(".pdf")) {
        return {
          ready: true,
          label: "Convert to Word & Submit",
          hint: "PDF detected — we'll convert to Word on the server, then submit.",
          title: "Convert to Word via /api/tools/convert, then submit",
        };
      }
      return {
        ready: false,
        label: "Convert & Submit",
        hint: "",
        title: "Conversion is available for .docx and .pdf files only",
      };
    };

    const syncSubmitFileUi = () => {
      const meta = submitConvertMeta(chosenFile);
      if (convertBtn) {
        convertBtn.textContent = meta.label;
        convertBtn.disabled = !meta.ready || state.loading;
        convertBtn.classList.toggle("submit-convert-btn--ready", meta.ready);
        convertBtn.title = meta.title;
      }
      if (convertHint) {
        convertHint.textContent = meta.hint;
        convertHint.style.display = meta.hint ? "block" : "none";
      }
      if (submitBtn) submitBtn.disabled = !chosenFile || state.loading;
    };

    const pickSubmitFile = (file) => {
      if (!file) return;
      chosenFile = file;
      state.submitPendingFile = file;
      if (fileNameDisplay) {
        fileNameDisplay.textContent = `Selected: ${chosenFile.name} (${Math.round(chosenFile.size / 1024)} KB)`;
      }
      syncSubmitFileUi();
    };

    if (dropZone && fileInput) {
      dropZone.addEventListener("click", () => fileInput.click());
      dropZone.addEventListener("dragover", (e) => { e.preventDefault(); dropZone.classList.add("dragging"); });
      dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragging"));
      dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        dropZone.classList.remove("dragging");
        if (e.dataTransfer.files.length) pickSubmitFile(e.dataTransfer.files[0]);
      });
      fileInput.addEventListener("change", () => {
        if (fileInput.files.length) pickSubmitFile(fileInput.files[0]);
      });
    }

    if (convertBtn) {
      convertBtn.addEventListener("click", () => {
        const meta = submitConvertMeta(chosenFile);
        if (chosenFile && state.modalData && meta.ready) {
          api.submitAssignment(state.modalData.id, chosenFile, { convertAndSubmit: true });
        }
      });
    }

    if (formSubmit) {
      formSubmit.addEventListener("submit", (e) => {
        e.preventDefault();
        if (chosenFile && state.modalData) {
          api.submitAssignment(state.modalData.id, chosenFile);
        }
      });
    }

    // Sudden Class Form
    const formMeetingLink = document.getElementById("form-meeting-link");
    if (formMeetingLink) {
      const save = async (url) => {
        const buttons = formMeetingLink.querySelectorAll("button");
        buttons.forEach((b) => { b.disabled = true; });
        try {
          await api.saveMeetingLink(state.modalData.id, url);
          closeModal(); // no pop-up: when it disappears it would empty the next form being filled in
        } catch (e) {
          document.getElementById("meeting-url-error").textContent = e.message;
          buttons.forEach((b) => { b.disabled = false; });
        }
      };
      formMeetingLink.addEventListener("submit", (e) => {
        e.preventDefault();
        save(document.getElementById("meeting-url").value.trim());
      });
      const removeBtn = document.getElementById("btn-remove-meeting-link");
      if (removeBtn) removeBtn.addEventListener("click", () => save(""));
    }

    const formSudden = document.getElementById("form-sudden-class");
    if (formSudden) {
      formSudden.addEventListener("submit", (e) => {
        e.preventDefault();
        const subject = (document.getElementById("sudden-subject") || {}).value
          || document.getElementById("sudden-title").value.trim();
        const class_date = document.getElementById("sudden-date").value;
        const start_time = document.getElementById("sudden-time").value;
        const batch = document.getElementById("sudden-batch").value;
        const duration_minutes = Number(document.getElementById("sudden-duration").value);

        api.scheduleSuddenClass({
          subject,
          class_date,
          start_time,
          batch,
          duration_minutes,
          meeting_url: document.getElementById("sudden-meeting-url").value.trim(),
          faculty_name: state.user?.name || "Priya Menon",
          faculty_email: state.user?.email || "priya.menon@college.edu"
        });
      });
    }

    // Upload Timetable Form
    const formUploadTt = document.getElementById("form-upload-timetable");
    const dropZoneTt = document.getElementById("upload-zone-tt");
    const fileInputTt = document.getElementById("tt-file-input");
    const fileNameTt = document.getElementById("tt-file-name");
    const uploadTtBtn = document.getElementById("btn-do-upload-tt");

    const dropZoneMaster = document.getElementById("upload-zone-master");
    const fileInputMaster = document.getElementById("master-file-input");
    const fileNameMaster = document.getElementById("master-file-name");

    const acceptExcelFile = (file, kind) => {
      if (!file) return;
      const name = String(file.name || "").toLowerCase();
      if (!name.endsWith(".xlsx") && !name.endsWith(".xlsm")) {
        showToast("Please choose a .xlsx or .xlsm workbook.");
        return;
      }
      if (kind === "master") {
        state.pendingMasterFile = file;
        if (fileNameMaster) fileNameMaster.textContent = file.name;
        if (dropZoneMaster) {
          dropZoneMaster.classList.add("has-file");
          const title = dropZoneMaster.querySelector("strong");
          if (title) title.textContent = "Master Data selected";
        }
      } else {
        state.pendingTimetableFile = file;
        if (fileNameTt) fileNameTt.textContent = file.name;
        if (dropZoneTt) {
          dropZoneTt.classList.add("has-file");
          const title = dropZoneTt.querySelector("strong");
          if (title) title.textContent = "Time Table selected";
        }
      }
      if (uploadTtBtn) uploadTtBtn.disabled = !(state.pendingTimetableFile || state.pendingMasterFile);
    };

    const acceptTimetableFile = (file) => acceptExcelFile(file, "timetable");

    if (dropZoneTt && fileInputTt) {
      ["dragenter", "dragover"].forEach((evt) => {
        dropZoneTt.addEventListener(evt, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropZoneTt.classList.add("dragging");
        });
      });
      dropZoneTt.addEventListener("dragleave", (e) => {
        e.preventDefault();
        dropZoneTt.classList.remove("dragging");
      });
      dropZoneTt.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZoneTt.classList.remove("dragging");
        acceptTimetableFile(e.dataTransfer.files[0]);
      });
      fileInputTt.addEventListener("change", () => {
        acceptTimetableFile(fileInputTt.files[0]);
      });
    }

    if (dropZoneMaster && fileInputMaster) {
      ["dragenter", "dragover"].forEach((evt) => {
        dropZoneMaster.addEventListener(evt, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropZoneMaster.classList.add("dragging");
        });
      });
      dropZoneMaster.addEventListener("dragleave", (e) => {
        e.preventDefault();
        dropZoneMaster.classList.remove("dragging");
      });
      dropZoneMaster.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZoneMaster.classList.remove("dragging");
        acceptExcelFile(e.dataTransfer.files[0], "master");
      });
      fileInputMaster.addEventListener("change", () => {
        acceptExcelFile(fileInputMaster.files[0], "master");
      });
    }

    if (formUploadTt) {
      formUploadTt.addEventListener("submit", (e) => {
        e.preventDefault();
        const file = (fileInputTt && fileInputTt.files && fileInputTt.files[0]) || state.pendingTimetableFile;
        const master = (fileInputMaster && fileInputMaster.files && fileInputMaster.files[0]) || state.pendingMasterFile;
        if (master) state.pendingMasterFile = master;
        if (!file && master) {
          fetch("/api/ingest/master-data", {
            method: "POST",
            headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
            body: (() => { const fd = new FormData(); fd.append("file", master); return fd; })()
          }).then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || "Master Data ingest failed");
            showToast(`Master Data ingested · ${data.subscriptions || 0} subscriptions`);
            state.activeModal = null;
            state.pendingMasterFile = null;
            await api.loadDashboardData();
            render();
          }).catch((err) => showToast(err.message));
          return;
        }
        if (!file) {
          showToast("Select Time Table.xlsx first.");
          return;
        }
        api.uploadTimetable(file);
      });
    }

    // Start Thread Form
    const formThread = document.getElementById("form-start-thread");
    if (formThread) {
      formThread.querySelectorAll('input[name="thread_scope"]').forEach((radio) => {
        radio.addEventListener("change", () => {
          state.threadComposeScope = radio.value;
          const batchFields = document.getElementById("thread-batch-fields");
          const facultyFields = document.getElementById("thread-faculty-fields");
          if (batchFields) batchFields.style.display = radio.value === "batch" ? "grid" : "none";
          if (facultyFields) facultyFields.style.display = radio.value === "private" ? "grid" : "none";
        });
      });
      formThread.addEventListener("submit", (e) => {
        e.preventDefault();
        const title = document.getElementById("thread-title-input").value.trim();
        const body = (document.getElementById("thread-body-input") || {}).value || "";
        const scopeEl = formThread.querySelector('input[name="thread_scope"]:checked');
        const scope_type = (scopeEl && scopeEl.value) || "public";
        if (!title) return;
        const payload = { title, body: body.trim(), scope_type };
        if (scope_type === "batch") {
          payload.batch_id = (document.getElementById("thread-batch-input") || {}).value;
          payload.subject = (document.getElementById("thread-subject-input") || {}).value;
        }
        if (scope_type === "private") {
          const facVal = (document.getElementById("thread-faculty-input") || {}).value;
          payload.recipient_faculty_id = facVal ? Number(facVal) : null;
        }
        api.createThread(payload);
      });
    }

    // Attendance Roster Modal — toggle & save
    const rosterList = document.getElementById("attendance-roster-list");
    if (rosterList && state.attendanceRoster) {
      // Maintain a local mutable copy of roster statuses for toggling
      const localRoster = (state.attendanceRoster.roster || []).map(r => ({ ...r }));

      rosterList.addEventListener("click", (e) => {
        const toggleBtn = e.target.closest(".attendance-status-toggle");
        if (!toggleBtn) return;
        const idx = Number(toggleBtn.dataset.idx);
        if (isNaN(idx) || !localRoster[idx]) return;

        const cycle = { Present: "Late", Late: "Absent", Absent: "Present" };
        localRoster[idx].status = cycle[localRoster[idx].status] || "Present";

        // Update the parent row's data-status and re-style the button
        const row = rosterList.querySelector(`.attendance-row[data-idx="${idx}"]`);
        if (row) row.dataset.status = localRoster[idx].status;

        const statusColors = {
          Present: { bg: "rgba(72,199,142,0.15)", text: "#48c78e", border: "rgba(72,199,142,0.3)" },
          Late: { bg: "rgba(255,193,7,0.15)", text: "#ffc107", border: "rgba(255,193,7,0.3)" },
          Absent: { bg: "rgba(255,107,107,0.12)", text: "#ff8b7b", border: "rgba(255,107,107,0.25)" }
        };
        const sc = statusColors[localRoster[idx].status];
        toggleBtn.textContent = localRoster[idx].status;
        toggleBtn.style.background = sc.bg;
        toggleBtn.style.color = sc.text;
        toggleBtn.style.borderColor = sc.border;
      });

      const saveBtn = document.getElementById("btn-save-attendance");
      if (saveBtn) {
        saveBtn.addEventListener("click", () => {
          const overrides = localRoster.map(r => ({
            student_id: r.student_id,
            student_name: r.student_name,
            batch_id: r.batch_id,
            status: r.status
          }));
          api.saveAttendanceOverrides(state.attendanceRoster.class_id, overrides);
        });
      }
    }

    bindSubjectBatchPair("assign-subject", "assign-batch");
    bindSubjectBatchPair("edit-subject", "edit-batch");
    bindSubjectBatchPair("note-subject", "notes-specialization");
    bindSubjectBatchPair("sudden-subject", "sudden-batch");
    bindSubjectBatchPair("thread-subject-input", "thread-batch-input");
    scheduleDayRollover();
  }

  function bindAiWidgetEvents() {
    const toggle = document.getElementById("btn-ai-widget-toggle");
    if (toggle) {
      toggle.addEventListener("click", () => {
        state.aiWidgetOpen = !state.aiWidgetOpen;
        render();
      });
    }
    const closeBtn = document.getElementById("btn-ai-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        state.aiWidgetOpen = false;
        render();
      });
    }
    document.querySelectorAll("[data-ai-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.aiMode = btn.getAttribute("data-ai-mode") || "study";
        state.aiEmailDraft = null;
        render();
      });
    });
    const form = document.getElementById("form-ai-chat");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("ai-input");
        const text = (input && input.value || "").trim();
        if (!text) return;
        if (state.aiMode === "email") {
          state.aiMessages = [...(state.aiMessages || []), { role: "user", text, html: escapeHtml(text).replace(/\n/g, "<br>") }];
          try {
            const draft = await api.aiDraftEmail(text);
            state.aiEmailDraft = draft;
            state.aiMessages = [
              ...state.aiMessages,
              {
                role: "assistant",
                text: draft.body,
                html: `<strong>${escapeHtml(draft.subject || "")}</strong><br><br>${formatAiAnswer(draft.body || "")}`,
              },
            ];
            if (input) input.value = "";
            showToast("Email draft ready");
          } catch (err) {
            showToast(`Error: ${err.message}`);
          }
          render();
          return;
        }
        state.aiMessages = [...(state.aiMessages || []), { role: "user", text, html: escapeHtml(text) }];
        render();
        try {
          const subj = state.notesSubjectFilter && state.notesSubjectFilter !== "All" ? state.notesSubjectFilter : null;
          const data = await api.aiAsk(text, subj);
          state.aiMessages = [
            ...state.aiMessages,
            {
              role: "assistant",
              text: data.answer,
              html: formatAiAnswer(data.answer),
              sources: data.sources || [],
            },
          ];
          if (input) input.value = "";
        } catch (err) {
          showToast(`Error: ${err.message}`);
        }
        render();
      });
    }
  }

  function bindWorkspaceSettingsEvents() {
    if (state.currentTab === "Workspace Settings" && !state.googleStatus) {
      state.googleStatus = { can_connect: false }; // ask once, not on every render
      api.loadGoogleStatus();
    }
    const connectBtn = document.getElementById("btn-connect-google");
    if (connectBtn) connectBtn.addEventListener("click", () => api.connectGoogle());
    const saveBtn = document.getElementById("btn-save-workspace-settings");
    if (saveBtn) {
      saveBtn.addEventListener("click", () => {
        const nameEl = document.getElementById("settings-display-name");
        state.workspaceSettings = state.workspaceSettings || {};
        if (nameEl) state.workspaceSettings.displayName = nameEl.value.trim();
        const c1 = document.getElementById("toggle-notify-class");
        const c2 = document.getElementById("toggle-notify-assignments");
        const g = document.getElementById("toggle-google-cal");
        const m = document.getElementById("toggle-ms-365");
        if (c1) state.workspaceSettings.notifyClassStart = c1.checked;
        if (c2) state.workspaceSettings.notifyAssignments = c2.checked;
        if (g) state.workspaceSettings.googleCalendar = g.checked;
        if (m) state.workspaceSettings.microsoft365 = m.checked;
        if (state.user && state.workspaceSettings.displayName) {
          state.user.name = state.workspaceSettings.displayName;
          try { localStorage.setItem("openclass_user", JSON.stringify(state.user)); } catch (e) {}
        }
        persistWorkspaceSettings();
        showToast("Workspace settings saved");
        render();
      });
    }
    const light = document.getElementById("btn-settings-theme-light");
    const dark = document.getElementById("btn-settings-theme-dark");
    if (light) light.addEventListener("click", () => { state.theme = "light"; applyTheme(); try { localStorage.setItem("openclass_theme", "light"); } catch (e) {} render(); });
    if (dark) dark.addEventListener("click", () => { state.theme = "dark"; applyTheme(); try { localStorage.setItem("openclass_theme", "dark"); } catch (e) {} render(); });
  }

  function bindAchievementsEvents() {
    const certInput = document.getElementById("achievements-cert-input");
    const certDrop = document.getElementById("achievements-cert-drop");
    const certUploadBtn = document.getElementById("btn-certificate-upload");
    let certFile = null;

    const setCertFile = (file) => {
      if (!file) return;
      certFile = file;
      state.certificateFileName = file.name;
      render();
    };

    if (certInput) {
      certInput.addEventListener("change", () => setCertFile(certInput.files && certInput.files[0]));
    }
    if (certDrop && certInput) {
      certDrop.addEventListener("click", () => certInput.click());
      certDrop.addEventListener("dragover", (e) => { e.preventDefault(); certDrop.classList.add("dragging"); });
      certDrop.addEventListener("dragleave", () => certDrop.classList.remove("dragging"));
      certDrop.addEventListener("drop", (e) => {
        e.preventDefault();
        certDrop.classList.remove("dragging");
        setCertFile(e.dataTransfer.files && e.dataTransfer.files[0]);
      });
    }
    if (certUploadBtn) {
      certUploadBtn.addEventListener("click", async () => {
        if (!certFile) {
          showToast("Choose a PDF or image certificate first");
          return;
        }
        const titleEl = document.getElementById("cert-upload-title");
        const issuerEl = document.getElementById("cert-upload-issuer");
        const verifyEl = document.getElementById("cert-upload-verify");
        const notesEl = document.getElementById("cert-upload-notes");
        try {
          await api.uploadCredential(certFile, {
            title: titleEl && titleEl.value.trim(),
            issuer: issuerEl && issuerEl.value.trim(),
            verify_url: verifyEl && verifyEl.value.trim(),
            description: notesEl && notesEl.value.trim(),
          });
          certFile = null;
          if (titleEl) titleEl.value = "";
          if (issuerEl) issuerEl.value = "";
          if (verifyEl) verifyEl.value = "";
          if (notesEl) notesEl.value = "";
        } catch (e) {
          showToast(`Error: ${e.message}`);
        }
      });
    }

    const ingestBtn = document.getElementById("btn-credential-ingest");
    const urlInput = document.getElementById("credential-url-input");
    if (ingestBtn && urlInput) {
      ingestBtn.addEventListener("click", async () => {
        const url = (urlInput.value || "").trim();
        if (!url) {
          showToast("Paste a verification URL first");
          return;
        }
        try {
          await api.ingestCredentialUrl(url);
          urlInput.value = "";
        } catch (e) {
          showToast(`Error: ${e.message}`);
        }
      });
    }

    document.querySelectorAll("[data-action='connect-integration']").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const platform = btn.getAttribute("data-platform");
        const tokenEl = document.querySelector(`[data-platform-token="${platform}"]`);
        const profileEl = document.querySelector(`[data-platform-profile="${platform}"]`);
        const token = tokenEl && tokenEl.value ? tokenEl.value.trim() : "";
        const profile = profileEl && profileEl.value ? profileEl.value.trim() : "";
        if (!token) {
          showToast("Enter an access token");
          return;
        }
        try {
          await api.connectIntegration(platform, token, profile || null);
          if (tokenEl) tokenEl.value = "";
        } catch (e) {
          showToast(`Error: ${e.message}`);
        }
      });
    });

    document.querySelectorAll("[data-action='sync-integration']").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const platform = btn.getAttribute("data-platform");
        try {
          await api.syncIntegration(platform);
        } catch (e) {
          showToast(`Error: ${e.message}`);
        }
      });
    });

    document.querySelectorAll("[data-action='delete-credential']").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-id"));
        if (id) api.deleteCredential(id);
      });
    });

    document.querySelectorAll("[data-action='open-credential-download']").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-id"));
        if (!id) return;
        try {
          await api.openCredentialDownload(id);
        } catch (e) {
          showToast(`Error: ${e.message}`);
        }
      });
    });
  }

  function bindFacultyAttendanceUploadEvents() {
    const input = document.getElementById("faculty-attendance-input");
    const drop = document.getElementById("faculty-attendance-drop");
    const runBtn = document.getElementById("btn-faculty-attendance-upload");

    const pick = (file) => {
      if (!file) return;
      state.facultyAttendanceFile = file;
      render();
    };

    if (input) input.addEventListener("change", () => pick(input.files && input.files[0]));
    if (drop) {
      drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("dragging"); });
      drop.addEventListener("dragleave", () => drop.classList.remove("dragging"));
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("dragging");
        pick(e.dataTransfer.files && e.dataTransfer.files[0]);
      });
    }
    if (runBtn) {
      runBtn.addEventListener("click", async () => {
        const file = state.facultyAttendanceFile;
        if (!file) {
          showToast("Choose a CSV or Excel attendance file first");
          return;
        }
        state.facultyAttendanceUploadBusy = true;
        render();
        try {
          const result = await api.uploadFacultyAttendance(file);
          showToast(`Attendance updated for ${result.updated || 0} rows`);
          state.facultyAttendanceFile = null;
          await api.loadFacultyAttendanceSummary();
        } catch (err) {
          showToast(`Error: ${err.message}`);
        } finally {
          state.facultyAttendanceUploadBusy = false;
          render();
        }
      });
    }
  }

  function bindHubConverterEvents() {
    const input = document.getElementById("hub-convert-input");
    const drop = document.getElementById("hub-convert-drop");
    const target = document.getElementById("hub-convert-target");
    const runBtn = document.getElementById("btn-hub-convert");

    const pickFile = (file) => {
      if (!file) return;
      state.hubConvertFile = file;
      state.convertFileName = file.name;
      render();
    };

    if (input) {
      input.addEventListener("change", () => pickFile(input.files && input.files[0]));
    }
    if (drop) {
      drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("dragging"); });
      drop.addEventListener("dragleave", () => drop.classList.remove("dragging"));
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("dragging");
        pickFile(e.dataTransfer.files && e.dataTransfer.files[0]);
      });
    }
    if (target) {
      target.addEventListener("change", () => {
        state.convertTarget = target.value;
      });
    }
    if (runBtn) {
      runBtn.addEventListener("click", async () => {
        const file = state.hubConvertFile;
        if (!file) {
          showToast("Choose a .docx or .pdf file first");
          return;
        }
        state.convertBusy = true;
        render();
        try {
          const blob = await api.convertDocument(file, state.convertTarget || "pdf");
          const ext = (state.convertTarget || "pdf") === "pdf" ? "pdf" : "docx";
          const base = file.name.replace(/\.[^.]+$/, "");
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `${base}-converted.${ext}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          showToast("Download started");
        } catch (err) {
          showToast(`Error: ${err.message}`);
        } finally {
          state.convertBusy = false;
          render();
        }
      });
    }
  }

  function renderToast() {
    if (!state.toast) return "";
    return `
      <div class="toast">
        ${getIcon("check", 14)}
        <span>${state.toast}</span>
      </div>
    `;
  }

  // --- Initial Startup ---
  window.addEventListener("DOMContentLoaded", async () => {
    if (state.token && state.user) {
      await restoreSession();
    } else {
      render();
    }
    scheduleDayRollover();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.token) {
      const ymd = kolkataYmd();
      if (ymd !== window.__ocLastYmd) {
        window.__ocLastYmd = ymd;
        api.loadDashboardData().then(() => render());
      }
    }
  });
})();