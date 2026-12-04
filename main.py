import json
import logging
import os
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("clauseguard")

BASE_DIR = Path(__file__).resolve().parent


def load_dotenv(path: Path) -> None:
    """Read KEY=VALUE pairs from .env without any extra dependency."""
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


load_dotenv(BASE_DIR / ".env")

app = FastAPI(title="ClauseGuard AI Backend")


def allowed_origins() -> list[str]:
    """Read ALLOWED_ORIGINS as a comma-separated list; '*' (local default)."""
    raw = os.getenv("ALLOWED_ORIGINS", "")
    origins = [origin.strip().rstrip("/") for origin in raw.split(",") if origin.strip()]
    return origins or ["*"]


# CORS: allow the local preview by default, or an explicit origin list in prod.
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins(),
    # No cookies or auth headers are used, so credentialed CORS is not needed.
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
GEMINI_ENDPOINT = (
    "https://generativelanguage.googleapis.com/v1beta/models/"
    f"{GEMINI_MODEL}:generateContent"
)
MAX_CONTRACT_CHARS = 150_000
RISK_ORDER = {"high": 0, "medium": 1, "low": 2}
DEFAULT_DB_PATH = BASE_DIR / "clauseguard.db"

SYSTEM_PROMPT = (
    "You are an expert commercial contract attorney reviewing an agreement for a"
    " small business that is about to sign it. Analyse the supplied contract text"
    " for predatory or one-sided terms, especially: auto-renewal and notice"
    " windows; uncapped or unlimited liability and broad indemnities; IP"
    " assignment, work-product ownership and feedback licences; unilateral price"
    " increases, non-refundable fees and late charges; one-sided termination and"
    " suspension rights; data usage rights and security obligations; governing"
    " law, venue, jury-trial and class-action waivers.\n\n"
    "Return between 1 and 8 flags, ordered from most to least risky. Write each"
    " redline_suggestion as a finished replacement contract clause, not as advice."
)

# Gemini enforces this schema, so the reply is always the shape the UI expects.
RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "risk_score": {"type": "string", "enum": ["Low", "Medium", "High"]},
        "summary": {"type": "string"},
        "flags": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "clause_type": {"type": "string"},
                    "risk_level": {"type": "string", "enum": ["Low", "Medium", "High"]},
                    "explanation": {"type": "string"},
                    "redline_suggestion": {"type": "string"},
                },
                "required": [
                    "clause_type",
                    "risk_level",
                    "explanation",
                    "redline_suggestion",
                ],
            },
        },
    },
    "required": ["risk_score", "summary", "flags"],
}

DEMO_ANALYSIS = {
    "risk_score": "High",
    "summary": (
        "This agreement is heavily weighted toward the vendor: it renews itself"
        " for another full year unless cancelled 90 days ahead, caps the vendor's"
        " liability while leaving yours uncapped, and takes ownership of your"
        " feedback and configurations. Sign only with the redlines below."
    ),
    "flags": [
        {
            "clause_type": "Auto-Renewal",
            "risk_level": "High",
            "explanation": (
                "The term renews automatically for 12 months unless written notice"
                " is given 90 days before the end, so a missed deadline costs a"
                " full extra year."
            ),
            "redline_suggestion": (
                "This Agreement shall renew for successive one-year terms unless"
                " either party provides written notice of non-renewal at least 30"
                " days before the end of the then-current term."
            ),
        },
        {
            "clause_type": "Uncapped Indemnity",
            "risk_level": "High",
            "explanation": (
                "You indemnify the vendor without limit while the vendor's total"
                " liability is capped at three months of fees."
            ),
            "redline_suggestion": (
                "Each party shall indemnify the other against third-party claims"
                " arising from its own negligence or breach of this Agreement. Each"
                " party's aggregate liability shall not exceed the greater of fees"
                " paid in the twelve months preceding the claim or the amount"
                " recoverable under its insurance, and this cap shall not apply to"
                " breaches of confidentiality, IP infringement, or gross"
                " negligence and wilful misconduct."
            ),
        },
        {
            "clause_type": "IP Assignment",
            "risk_level": "Medium",
            "explanation": (
                "All feedback, suggestions and configurations you create become"
                " the vendor's sole property, and the vendor may use your data to"
                " improve its products."
            ),
            "redline_suggestion": (
                "Customer retains all right, title and interest in its data,"
                " configurations and feedback. Customer grants Vendor a limited,"
                " non-exclusive licence to use Customer data solely to provide the"
                " services. Vendor may use aggregated, de-identified usage data"
                " only for improving the services and may not disclose Customer"
                " data to third parties."
            ),
        },
    ],
}


# --- SQLite persistence -----------------------------------------------------
# sqlite3 ships with Python, so history costs no extra infrastructure.

DB_LOCK = threading.Lock()


def db_path() -> Path:
    configured = os.getenv("DATABASE_PATH", "").strip()
    return Path(configured) if configured else DEFAULT_DB_PATH


def init_db() -> None:
    with DB_LOCK:
        connection = sqlite3.connect(db_path(), timeout=5)
        try:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS audits (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at TEXT NOT NULL,
                    risk_score TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'live'
                )
                """
            )
            connection.commit()
        finally:
            connection.close()


def save_audit(risk_score: str, summary: str, mode: str) -> None:
    try:
        with DB_LOCK:
            connection = sqlite3.connect(db_path(), timeout=5)
            try:
                connection.execute(
                    "INSERT INTO audits (created_at, risk_score, summary, mode)"
                    " VALUES (?, ?, ?, ?)",
                    (
                        datetime.now(timezone.utc).isoformat(timespec="seconds"),
                        risk_score,
                        summary,
                        mode,
                    ),
                )
                connection.commit()
            finally:
                connection.close()
    except (sqlite3.Error, OSError) as exc:
        # A full audit should never fail because history could not be written.
        logger.warning("Could not save audit to SQLite: %s", exc)


def fetch_history(limit: int = 10) -> list[dict]:
    try:
        with DB_LOCK:
            connection = sqlite3.connect(db_path(), timeout=5)
            connection.row_factory = sqlite3.Row
            try:
                rows = connection.execute(
                    "SELECT id, created_at, risk_score, summary, mode FROM audits"
                    " ORDER BY id DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            finally:
                connection.close()
    except (sqlite3.Error, OSError) as exc:
        logger.warning("Could not read audit history from SQLite: %s", exc)
        return []

    return [
        {
            "id": row["id"],
            "timestamp": row["created_at"],
            "risk_score": row["risk_score"],
            "summary": row["summary"],
            "mode": row["mode"],
        }
        for row in rows
    ]


try:
    init_db()
except (sqlite3.Error, OSError) as exc:
    logger.warning("Could not initialise the SQLite database: %s", exc)


# --- API --------------------------------------------------------------------


class ContractRequest(BaseModel):
    contract_text: str


def _normalise_level(value: object, fallback: str = "Medium") -> str:
    text = str(value or "").strip().title()
    return text if text in ("Low", "Medium", "High") else fallback


def _parse_analysis(raw: str) -> dict:
    """Turn the model's reply into a validated report, tolerating code fences."""
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text).strip()
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("model reply contained no JSON object")

    parsed = json.loads(text[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("model reply was not a JSON object")
    if not isinstance(parsed.get("flags"), list):
        raise ValueError("model reply had no flags list")

    flags = []
    for item in parsed["flags"]:
        if not isinstance(item, dict):
            continue
        flags.append(
            {
                "clause_type": str(item.get("clause_type") or "Unlabelled clause").strip(),
                "risk_level": _normalise_level(item.get("risk_level")),
                "explanation": str(item.get("explanation") or "").strip(),
                "redline_suggestion": str(item.get("redline_suggestion") or "").strip(),
            }
        )
    flags.sort(key=lambda flag: RISK_ORDER[flag["risk_level"].lower()])

    return {
        "risk_score": _normalise_level(parsed.get("risk_score")),
        "summary": str(parsed.get("summary") or "").strip(),
        "flags": flags[:8],
    }


def _gemini_text(payload: dict) -> str:
    candidates = payload.get("candidates") or []
    if not candidates:
        feedback = payload.get("promptFeedback") or {}
        if feedback.get("blockReason"):
            raise HTTPException(
                status_code=422,
                detail="The AI provider blocked this request. Remove sensitive or"
                " personal data and try again.",
            )
        raise HTTPException(
            status_code=502, detail="The AI model returned no result. Try again."
        )

    candidate = candidates[0]
    parts = (candidate.get("content") or {}).get("parts") or []
    text = "\n".join(
        str(part.get("text") or "")
        for part in parts
        if isinstance(part, dict) and part.get("text")
    ).strip()

    if not text:
        finish_reason = candidate.get("finishReason")
        if finish_reason in ("SAFETY", "PROHIBITED_CONTENT"):
            raise HTTPException(
                status_code=422,
                detail="The AI provider blocked this request. Remove sensitive or"
                " personal data and try again.",
            )
        raise HTTPException(
            status_code=502, detail="The AI model returned an empty report. Try again."
        )
    return text


def _gemini_error(status_code: int, body: str) -> str:
    lowered = body.lower()
    if status_code in (401, 403) or "api key not valid" in lowered or "api_key_invalid" in lowered:
        return "The AI provider rejected GEMINI_API_KEY. Check the key in your environment."
    if status_code == 404:
        return (
            f"Gemini model '{GEMINI_MODEL}' is not available. Set GEMINI_MODEL to a"
            " supported model id."
        )
    if status_code == 429 or "resource_exhausted" in lowered:
        return "The Gemini free tier is rate limiting requests. Wait a minute and try again."
    if status_code == 400:
        return "Gemini rejected the request. Try a shorter or cleaner contract."
    return "Failed to communicate with the AI model."


@app.get("/api/status")
def status():
    return {
        "status": "Online",
        "service": "ClauseGuard AI Engine",
        "provider": "gemini",
        "mode": "live" if os.getenv("GEMINI_API_KEY") else "demo",
        "model": GEMINI_MODEL,
    }


@app.get("/api/history")
def history():
    return {"audits": fetch_history(10)}


@app.post("/api/analyze")
async def analyze_contract(data: ContractRequest):
    contract_text = data.contract_text.strip()
    if not contract_text:
        raise HTTPException(status_code=400, detail="Contract text cannot be empty.")
    if len(contract_text) > MAX_CONTRACT_CHARS:
        raise HTTPException(
            status_code=413,
            detail=(
                "Contract text is too long. Split it into sections under"
                f" {MAX_CONTRACT_CHARS:,} characters."
            ),
        )

    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        # Demo mode: no paid API key configured, so return a sample report.
        report = dict(DEMO_ANALYSIS)
        save_audit(report["risk_score"], report["summary"], "demo")
        return {**report, "mode": "demo", "model": "demo"}

    request_body = {
        "system_instruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [
            {
                "role": "user",
                "parts": [{"text": f"Analyse this contract:\n\n{contract_text}"}],
            }
        ],
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseSchema": RESPONSE_SCHEMA,
            "temperature": 0.2,
            "maxOutputTokens": 8192,
            "thinkingConfig": {"thinkingBudget": 0},
        },
    }

    try:
        async with httpx.AsyncClient(timeout=90.0) as client:
            response = await client.post(
                f"{GEMINI_ENDPOINT}?key={quote(api_key, safe='')}",
                json=request_body,
            )
    except httpx.HTTPError as exc:
        logger.warning("Gemini request failed: %s", exc)
        raise HTTPException(
            status_code=502, detail="Could not reach the AI model. Try again shortly."
        ) from exc

    if response.status_code != 200:
        logger.warning(
            "Gemini returned %s for %s: %s",
            response.status_code,
            GEMINI_MODEL,
            response.text[:500],
        )
        raise HTTPException(
            status_code=502, detail=_gemini_error(response.status_code, response.text)
        )

    try:
        analysis = _parse_analysis(_gemini_text(response.json()))
    except HTTPException:
        raise
    except (ValueError, json.JSONDecodeError) as exc:
        logger.warning("Could not parse Gemini reply (%s): %s", exc, response.text[:500])
        raise HTTPException(
            status_code=502, detail="The AI model returned an unreadable report."
        ) from exc

    save_audit(analysis["risk_score"], analysis["summary"], "live")
    return {**analysis, "mode": "live", "model": GEMINI_MODEL}
