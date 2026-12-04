// ---------------------------------------------------------------------------
// API_BASE_URL — the Python API this dashboard calls.
// Local:      leave it as http://127.0.0.1:8000.
// Production: paste your live Render URL here once the backend is deployed,
//             e.g. "https://clauseguard-api.onrender.com" (no trailing slash).
// ---------------------------------------------------------------------------
const API_BASE_URL = "https://clauseguard-ai.onrender.com";

const RISK_COUNT = { low: 1, medium: 2, high: 3 };

const SEVERITY_NOTE = {
  high: "High severity — do not sign without the redlines below.",
  medium: "Medium severity — negotiate the flagged terms.",
  low: "Low severity — limited exposure, minor clean-up only.",
};

const els = {
  text: document.getElementById("contract-text"),
  charCount: document.getElementById("char-count"),
  sampleButton: document.getElementById("sample-button"),
  auditButton: document.getElementById("audit-button"),
  auditLabel: document.getElementById("audit-label"),
  spinner: document.getElementById("spinner"),
  engine: document.getElementById("engine"),
  engineLabel: document.getElementById("engine-label"),
  empty: document.getElementById("empty-state"),
  loading: document.getElementById("loading-state"),
  error: document.getElementById("error-state"),
  errorMessage: document.getElementById("error-message"),
  results: document.getElementById("results"),
  riskScore: document.getElementById("risk-score"),
  scoreNote: document.getElementById("score-note"),
  modeBadge: document.getElementById("mode-badge"),
  meter: document.getElementById("risk-meter"),
  summary: document.getElementById("summary"),
  flags: document.getElementById("flags"),
  flagCount: document.getElementById("flag-count"),
  historyList: document.getElementById("history-list"),
  historyCount: document.getElementById("history-count"),
  historyEmpty: document.getElementById("history-empty"),
  clearButton: document.getElementById("clear-button"),
  valueCta: document.getElementById("value-cta"),
  pricingButton: document.getElementById("pricing-button"),
  pricingModal: document.getElementById("pricing-modal"),
  pricingClose: document.getElementById("pricing-close"),
  pricingScrim: document.getElementById("pricing-scrim"),
};

function riskLevel(value) {
  const level = String(value || "").trim().toLowerCase();
  return level === "high" || level === "low" ? level : "medium";
}

function setView(view) {
  els.empty.hidden = view !== "empty";
  els.loading.hidden = view !== "loading";
  els.error.hidden = view !== "error";
  els.results.hidden = view !== "results";
}

function updateCharCount() {
  const length = els.text.value.length;
  els.charCount.textContent = `${length.toLocaleString()} ${
    length === 1 ? "character" : "characters"
  }`;
}

function parseLooseJson(raw) {
  const text = String(raw)
    .replace(/^```[a-zA-Z]*\s*/, "")
    .replace(/```\s*$/, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Accepts either { risk_score, summary, flags } or { analysis: "<json>" }.
function normaliseReport(payload) {
  let data = payload || {};
  if (data.analysis) {
    data =
      typeof data.analysis === "string"
        ? parseLooseJson(data.analysis)
        : data.analysis;
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.flags)) {
    return null;
  }

  return {
    riskScore: riskLevel(data.risk_score),
    summary: String(data.summary || "").trim(),
    mode: data.mode === "demo" ? "demo" : "live",
    flags: data.flags
      .filter((flag) => flag && typeof flag === "object")
      .map((flag) => ({
        clauseType: String(flag.clause_type || "Unlabelled clause").trim(),
        riskLevel: riskLevel(flag.risk_level),
        explanation: String(flag.explanation || "").trim(),
        redline: String(flag.redline_suggestion || "").trim(),
      })),
  };
}

function statusMessage(status) {
  if (status === 400) return "The contract text was rejected. Check it and try again.";
  if (status === 413) return "That contract is too long. Split it into sections.";
  if (status === 429) {
    return "You are sending audits too quickly. Wait a moment and try again.";
  }
  if (status === 502 || status === 504) {
    return "The AI engine did not respond in time. Try again shortly.";
  }
  if (status >= 500) return "The server hit an error. Try again in a moment.";
  return `The server returned status ${status}.`;
}

async function copyText(text, button) {
  const original = button.textContent;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const helper = document.createElement("textarea");
      helper.value = text;
      helper.setAttribute("readonly", "");
      helper.style.position = "fixed";
      helper.style.opacity = "0";
      document.body.appendChild(helper);
      helper.select();
      const copied = document.execCommand("copy");
      helper.remove();
      if (!copied) throw new Error("copy command was refused");
    }
    button.textContent = "Copied";
    button.classList.add("is-copied");
  } catch {
    button.textContent = "Press Ctrl+C";
  }
  window.setTimeout(() => {
    button.textContent = original;
    button.classList.remove("is-copied");
  }, 1800);
}

function buildFlag(flag, index) {
  const item = document.createElement("li");
  item.className = `flag flag--${flag.riskLevel}`;

  const head = document.createElement("div");
  head.className = "flag__head";

  const number = document.createElement("span");
  number.className = "flag__number";
  number.textContent = String(index + 1).padStart(2, "0");

  const title = document.createElement("h3");
  title.className = "flag__title";
  title.textContent = flag.clauseType;

  const badge = document.createElement("span");
  badge.className = `badge badge--${flag.riskLevel}`;
  badge.textContent = flag.riskLevel;

  head.append(number, title, badge);

  const explanation = document.createElement("p");
  explanation.className = "flag__explanation";
  explanation.textContent = flag.explanation;

  const redline = document.createElement("div");
  redline.className = "redline";

  const redlineHead = document.createElement("div");
  redlineHead.className = "redline__head";

  const redlineLabel = document.createElement("span");
  redlineLabel.className = "redline__label";
  redlineLabel.textContent = "Suggested redline";

  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "copy-button";
  copyButton.textContent = "Copy Redline";
  copyButton.disabled = !flag.redline;
  copyButton.addEventListener("click", () => copyText(flag.redline, copyButton));

  const redlineText = document.createElement("p");
  redlineText.className = "redline__text";
  redlineText.textContent = flag.redline || "No counter-language returned.";

  redlineHead.append(redlineLabel, copyButton);
  redline.append(redlineHead, redlineText);

  item.append(head, explanation, redline);
  return item;
}

function renderReport(report) {
  els.riskScore.textContent =
    report.riskScore.charAt(0).toUpperCase() + report.riskScore.slice(1);
  els.riskScore.className = `score score--${report.riskScore}`;
  els.scoreNote.textContent = SEVERITY_NOTE[report.riskScore];

  const segments = els.meter.querySelectorAll("span");
  const filled = RISK_COUNT[report.riskScore];
  segments.forEach((segment, index) => {
    segment.classList.toggle("is-on", index < filled);
  });
  els.meter.className = `meter meter--${report.riskScore}`;

  els.modeBadge.hidden = report.mode !== "demo";
  els.summary.textContent =
    report.summary || "The audit returned no summary for this contract.";

  els.flags.replaceChildren(
    ...report.flags.map((flag, index) => buildFlag(flag, index)),
  );

  const count = report.flags.length;
  els.flagCount.textContent = `${count} ${count === 1 ? "clause" : "clauses"}`;

  setView("results");
  loadHistory();

  if (window.matchMedia("(max-width: 980px)").matches) {
    els.results.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function showError(message) {
  els.errorMessage.textContent = message;
  setView("error");
}

function setBusy(busy) {
  els.auditButton.disabled = busy;
  els.spinner.hidden = !busy;
  els.auditLabel.textContent = busy ? "Auditing…" : "Audit Contract";
}

async function auditContract() {
  const contractText = els.text.value.trim();

  if (!contractText) {
    showError(
      "Add some contract text first — paste an agreement or load the sample MSA.",
    );
    els.text.focus();
    return;
  }

  setBusy(true);
  setView("loading");

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 90_000);

  try {
    const response = await fetch(`${API_BASE_URL}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contract_text: contractText }),
      signal: controller.signal,
    });

    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      const detail = payload && payload.detail;
      throw new Error(
        typeof detail === "string" && detail ? detail : statusMessage(response.status),
      );
    }

    const report = normaliseReport(payload);
    if (!report) {
      throw new Error("The server returned a report in an unexpected format.");
    }
    renderReport(report);
  } catch (error) {
    if (error.name === "AbortError") {
      showError("The audit took too long to finish. Try a shorter contract.");
    } else if (error instanceof TypeError) {
      showError(
        `Could not reach the API at ${API_BASE_URL}. Check your connection and that the server is running.`,
      );
    } else {
      showError(error.message);
    }
  } finally {
    window.clearTimeout(timeout);
    setBusy(false);
  }
}

async function checkEngine() {
  try {
    const response = await fetch(`${API_BASE_URL}/api/status`, {
      cache: "no-store",
    });
    if (!response.ok) throw new Error("offline");
    const data = await response.json();
    els.engine.classList.remove("engine--offline");
    els.engine.classList.add("engine--online");
    els.engineLabel.textContent =
      data.mode === "demo" ? "Engine online (demo mode)" : "Engine online";
  } catch {
    els.engine.classList.remove("engine--online");
    els.engine.classList.add("engine--offline");
    els.engineLabel.textContent = "Engine unreachable";
  }
}

function formatAuditTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || "");
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function buildHistoryRow(audit) {
  const level = riskLevel(audit.risk_score);
  const row = document.createElement("li");
  row.className = "history__row";

  const time = document.createElement("span");
  time.className = "history__time";
  time.textContent = formatAuditTime(audit.timestamp);

  const badge = document.createElement("span");
  badge.className = `badge badge--${level}`;
  badge.textContent = level.charAt(0).toUpperCase() + level.slice(1);

  const summary = document.createElement("span");
  summary.className = "history__summary";
  summary.textContent = audit.summary || "No summary stored.";
  summary.title = audit.summary || "";

  row.append(time, badge, summary);

  if (audit.mode === "demo") {
    const tag = document.createElement("span");
    tag.className = "history__tag";
    tag.textContent = "demo";
    row.append(tag);
  }

  return row;
}

function renderHistory(audits) {
  const count = audits.length;

  if (!count) {
    els.historyList.replaceChildren();
    els.historyCount.textContent = "";
    els.historyEmpty.textContent =
      "No audits yet — the last ten you run will appear here.";
    els.historyEmpty.hidden = false;
    return;
  }

  els.historyEmpty.hidden = true;
  els.historyCount.textContent = `${count} ${count === 1 ? "audit" : "audits"}`;
  els.historyList.replaceChildren(...audits.map(buildHistoryRow));
}

async function loadHistory() {
  try {
    const response = await fetch(`${API_BASE_URL}/api/history`, {
      cache: "no-store",
    });
    if (!response.ok) throw new Error("history unavailable");
    const data = await response.json();
    renderHistory(Array.isArray(data) ? data : data.audits || []);
  } catch {
    els.historyList.replaceChildren();
    els.historyCount.textContent = "";
    els.historyEmpty.textContent = "Could not load recent audits.";
    els.historyEmpty.hidden = false;
  }
}

// --- Pricing modal & onboarding --------------------------------------------

let lastFocused = null;

function openPricing() {
  if (!els.pricingModal.hidden) return;
  lastFocused = document.activeElement;
  els.pricingModal.hidden = false;
  document.body.classList.add("modal-open");
  els.pricingClose.focus();
}

function closePricing() {
  if (els.pricingModal.hidden) return;
  els.pricingModal.hidden = true;
  document.body.classList.remove("modal-open");
  if (lastFocused && typeof lastFocused.focus === "function") {
    lastFocused.focus();
  }
}

function scrollToContract() {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  els.text.focus({ preventScroll: true });
  els.text.scrollIntoView({
    behavior: reduceMotion ? "auto" : "smooth",
    block: "center",
  });
}

function startFreeAudit() {
  closePricing();
  scrollToContract();
}

function clearAuditor() {
  els.text.value = "";
  updateCharCount();
  els.flags.replaceChildren();
  els.flagCount.textContent = "";
  setView("empty");
  els.text.focus();
}

// --- Events ----------------------------------------------------------------

els.text.addEventListener("input", updateCharCount);

els.sampleButton.addEventListener("click", () => {
  els.text.value = window.SAMPLE_CONTRACT || "";
  updateCharCount();
  els.text.focus();
  els.text.setSelectionRange(0, 0);
  els.text.scrollTop = 0;
});

els.clearButton.addEventListener("click", clearAuditor);
els.auditButton.addEventListener("click", auditContract);

els.pricingButton.addEventListener("click", openPricing);
els.pricingClose.addEventListener("click", closePricing);
els.pricingScrim.addEventListener("click", closePricing);
els.valueCta.addEventListener("click", startFreeAudit);

document
  .querySelectorAll("[data-start-audit]")
  .forEach((button) => button.addEventListener("click", startFreeAudit));

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closePricing();
});

updateCharCount();
setView("empty");
checkEngine();
loadHistory();
window.setInterval(checkEngine, 30_000);
