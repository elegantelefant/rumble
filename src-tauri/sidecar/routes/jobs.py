# ABOUTME: Async job endpoints for heavy LLM tasks — draft, review, research.
# ABOUTME: POST creates a job and spawns background work; GET polls for results.

import json
import logging
import re
from datetime import UTC, datetime, timedelta

import anyio
from fastapi import APIRouter, File, Form, HTTPException, Response, UploadFile
from models.generated import (
    DraftField,
    DraftRequest,
    DraftResponse,
    ErrorResponse,
    JobCreatedResponse,
    JobListResponse,
    JobResponse,
    JobResultResponse,
    ResearchRequest,
    ResearchResponse,
    ResearchResultResponse,
    ReviewExportFinding,
    ReviewRequest,
    ReviewResponse,
)
from pydantic import ValidationError
from routes.ai import _parse_llm_json, _safe_construct
from routes.extract import MAX_UPLOAD_BYTES, _read_upload_bounded
from services import db, docx_annotate, draft_substitution, jobs, llm, prompts

logger = logging.getLogger(__name__)


def _parse_job_json(raw: str, *, allow_repair: bool = False, info: dict | None = None) -> dict:
    """Parse LLM output as JSON for background jobs. Raises ValueError, not HTTPException."""
    from fastapi import HTTPException
    try:
        return _parse_llm_json(raw, allow_repair=allow_repair, info=info)
    except HTTPException as exc:
        raise ValueError(exc.detail) from exc

router = APIRouter(tags=["jobs"])


# --- Draft ---

def _draft_warnings(draft: str, fields: list[DraftField], missing_keys: list[str]) -> list[str]:
    """Tells the user what's still blank, rather than an unqualified "Draft
    prepared" over a draft with gaps in it (rumble#46 review, Ask 1): the
    still-missing field labels (not keys -- "employeeName" means nothing to
    a lawyer, "Employee Name" does) and the count of brackets left
    unresolved in the final text, whether or not they ever matched a known
    field (the model's own "[YEARS NOT PROVIDED]"-style flags included)."""
    warnings: list[str] = []
    if missing_keys:
        label_by_key = {f.key: f.label for f in fields}
        missing_labels = [label_by_key.get(key, key) for key in missing_keys]
        warnings.append(f"Missing: {', '.join(missing_labels)}")
    unresolved = len(draft_substitution.BRACKET_RE.findall(draft))
    if unresolved:
        warnings.append(f"{unresolved} unresolved placeholder{'s' if unresolved != 1 else ''} left in the draft")
    return warnings


async def _run_draft(request: DraftRequest) -> dict:
    context_parts = []
    if request.document_type:
        context_parts.append(f"Document type: {request.document_type}")
    if request.drafting_style:
        context_parts.append(f"Style: {request.drafting_style}")
    if request.parties:
        context_parts.append(f"Parties: {json.dumps(request.parties)}")
    if request.document_terms:
        context_parts.append(f"Terms: {json.dumps(request.document_terms)}")
    user_text = "\n".join([request.prompt, *context_parts]) if context_parts else request.prompt

    # Plain prose, not JSON (rumble#46, services/prompts.py's DRAFT comment):
    # the model's raw text IS the draft, substituted against the form's own
    # fields rather than parsed as a contract the model has to get exactly
    # right. One retry if a provided value is still missing afterwards --
    # not retried indefinitely, since a model that omits it once tends to
    # omit it again, and the job should still resolve.
    fields = request.fields or []
    raw = await llm.run_single_turn(
        user_text, prompts.DRAFT, model_name=request.model or None, max_output_tokens=llm.DRAFT_MAX_OUTPUT_TOKENS
    )
    draft, _ = draft_substitution.apply(raw, fields)
    missing_keys: list[str] = []

    if fields:
        presence = draft_substitution.all_present(draft, fields)
        missing_keys = [key for key, present in presence.items() if not present]
        if missing_keys:
            # warning, not info: uvicorn's log_level="warning" (main.py) sets
            # the root logger's effective level, so info() here would be
            # silently dropped and never visible without changing the
            # deployed log level.
            # Keys only, never values: a value is the user's own document
            # content (an employee's name, a client's address), and a log
            # line is not where that belongs.
            logger.warning("Draft retry: missing field(s) %s after substitution", missing_keys)
            retry_raw = await llm.run_single_turn(
                user_text, prompts.DRAFT, model_name=request.model or None,
                max_output_tokens=llm.DRAFT_MAX_OUTPUT_TOKENS,
            )
            retry_draft, _ = draft_substitution.apply(retry_raw, fields)
            retry_missing = [
                key for key, present in draft_substitution.all_present(retry_draft, fields).items() if not present
            ]
            # The retry regenerates the whole draft, so it isn't strictly an
            # improvement just because it ran second -- keep whichever
            # attempt actually left fewer fields missing.
            if len(retry_missing) < len(missing_keys):
                draft, missing_keys = retry_draft, retry_missing

    # The model sometimes wraps clause headings in markdown ("**1. TERM**",
    # "## Heading"), which would otherwise show up literally in the draft
    # panel and the Word export rather than as styling.
    draft = draft_substitution.strip_markdown(draft)

    if not draft.strip():
        raise ValueError("Draft generation produced no content.")

    result = {"draft": draft, "warnings": _draft_warnings(draft, fields, missing_keys)}
    return _safe_construct(DraftResponse, result).model_dump()


@router.post("/draft", response_model=JobCreatedResponse)
async def create_draft(body: DraftRequest) -> JobCreatedResponse:
    job = await db.create_job("draft", body.model_dump_json())
    await jobs.start_job(job["id"], _run_draft(body))
    return JobCreatedResponse(
        job_id=job["id"],
        status="queued",
        poll_url=f"/draft/{job['id']}/result",
    )


@router.get("/draft/{job_id}/result", response_model=JobResultResponse)
async def get_draft_result(job_id: str) -> JobResultResponse:
    return await _poll_job(job_id)


# --- Review ---

class _ReviewJobRequest(ReviewRequest):
    model: str | None = None


async def _run_review(request: ReviewRequest) -> dict:
    context_parts = []
    if request.instructions:
        context_parts.append(f"Instructions: {request.instructions}")
    context = {key: value for key, value in (request.context or {}).items() if key != "review_session"}
    if context:
        context_parts.append(f"Context: {json.dumps(context)}")
    user_text = "\n".join([request.text, *context_parts]) if context_parts else request.text
    model_name = (getattr(request, "model", None) or "").strip() or None
    turn_kwargs = {"model_name": model_name} if model_name else {}

    raw = await llm.run_single_turn(user_text, prompts.REVIEW, **turn_kwargs)
    info: dict = {}
    try:
        result = _parse_job_json(raw, allow_repair=True, info=info)
    except ValueError:
        # rumble#90: _parse_llm_json already tried a repair pass (or skipped
        # it outright for truncated output); this is only reached when that
        # also failed. One regeneration, not an open-ended loop -- a model
        # that garbles the structure once tends to again.
        logger.warning("Review retry: parsing failed even after repair, regenerating once")
        raw = await llm.run_single_turn(user_text, prompts.REVIEW, **turn_kwargs)
        info = {}
        result = _parse_job_json(raw, allow_repair=True, info=info)
    if not isinstance(result, dict):
        # A parsed JSON value with the wrong shape is a validation failure.
        raise ValueError("Review response validation failed: expected a JSON object.")  # noqa: TRY004
    _normalise_issue_kinds(result)
    # rumble#90 Ask 2: flags when this result came back through json-repair
    # rather than a clean parse, so the caller can stay honest about a
    # result that was guessed at rather than generated whole.
    result["repaired"] = info.get("repaired", False)
    return _safe_construct(ReviewResponse, result).model_dump()


@router.post("/review", response_model=JobCreatedResponse)
async def create_review(body: _ReviewJobRequest) -> JobCreatedResponse:
    job = await db.create_job("review", body.model_dump_json())
    await jobs.start_job(job["id"], _run_review(body))
    return JobCreatedResponse(
        job_id=job["id"],
        status="queued",
        poll_url=f"/review/{job['id']}/result",
    )


@router.get("/review/sessions")
async def list_review_sessions() -> dict:
    sessions = []
    legacy_chats = None
    # Use the same cutoff and ordering as the other views' saved jobs.
    for entry in (await list_jobs(type="review")).jobs:
        job = await db.get_job(entry.id)
        if not job:
            continue
        try:
            request = json.loads(job["request"])
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(request, dict) or not isinstance(request.get("text"), str):
            continue
        context = request.get("context") or {}
        saved = context.get("review_session", {}) if isinstance(context, dict) else {}
        if not isinstance(saved, dict):
            saved = {}
        if not saved and job.get("result") and entry.status == "completed":
            # Older reviews have no explicit link, but their first chat turn
            # contains the exact document and summary. Match both, never just
            # a filename that another document could share.
            if legacy_chats is None:
                legacy_chats = []
                for chat in await db.list_chats():
                    messages = await db.get_messages(chat["id"])
                    if messages and messages[0]["role"] == "user":
                        legacy_chats.append((chat, messages[0]["content"]))
            try:
                result = json.loads(job["result"])
                summary = result.get("summary") or "Review complete."
            except (json.JSONDecodeError, AttributeError):
                continue
            for chat, first_turn in legacy_chats:
                expected = (
                    f"I've uploaded a document called \"{chat['title']}\". Here is the text:\n\n"
                    f'{request["text"]}\n\nThe initial review summary is:\n{summary}'
                )
                if first_turn == expected:
                    saved = {"chat_id": chat["id"], "name": chat["title"]}
                    break
        chat_id = saved.get("chat_id")
        if chat_id and not await db.get_chat(chat_id):
            chat_id = None
        sessions.append({
            "job_id": entry.id,
            "status": entry.status,
            "text": request["text"],
            "chat_id": chat_id,
            "file": {
                "id": saved.get("id", entry.id),
                "name": saved.get("name", "Document Review"),
                "size": saved.get("size", len(request["text"].encode("utf-8"))),
                "lastReviewedAt": entry.completed_at or entry.created_at,
                "prompt": request.get("instructions"),
                "isSample": saved.get("isSample", False),
            },
        })
    return {"sessions": sessions}


_VALID_ISSUE_KINDS = {"risk", "ambiguity", "missing", "style", "other"}


def _normalise_issue_kind(kind: object) -> object:
    """A model asked for one of five kinds sometimes hands back several of
    them joined with "|" (e.g. "risk|ambiguity"), a near-miss like the
    plural "risks", or one with stray case/whitespace ("RISKS", " Risk ")
    (#49's review baseline: 4 of 14 parseable runs had a kind outside the
    five). Recover a valid kind where there's an obvious one; otherwise
    leave the value as-is for _safe_construct's enum validation to reset
    to the field's own default ("other") -- this never needs to invent a
    kind the model didn't effectively already suggest."""
    if not isinstance(kind, str):
        return kind
    cleaned = kind.strip().lower()
    if "|" in cleaned:
        for part in cleaned.split("|"):
            part = part.strip()
            if part in _VALID_ISSUE_KINDS:
                return part
        return kind
    if cleaned in _VALID_ISSUE_KINDS:
        return cleaned
    if cleaned.endswith("s") and cleaned[:-1] in _VALID_ISSUE_KINDS:
        return cleaned[:-1]
    return kind


def _normalise_issue_kinds(result: dict) -> None:
    issues = result.get("issues")
    if not isinstance(issues, list):
        return
    for item in issues:
        if isinstance(item, dict) and "kind" in item:
            item["kind"] = _normalise_issue_kind(item["kind"])


@router.get("/review/{job_id}/result", response_model=JobResultResponse)
async def get_review_result(job_id: str) -> JobResultResponse:
    return await _poll_job(job_id)


_MAX_FINDINGS_JSON_BYTES = 2 * 1024 * 1024
_SAFE_FILENAME_CHARS_RE = re.compile(r"[^A-Za-z0-9._ -]+")
_EXPORT_STEM_MAX_LEN = 80


def _safe_export_filename(raw_filename: str | None) -> str:
    """Derive a header-safe, traversal-free `<stem>-reviewed.docx` attachment filename."""
    basename = re.split(r"[/\\]", (raw_filename or "").strip())[-1]
    cleaned = _SAFE_FILENAME_CHARS_RE.sub("_", basename)
    if cleaned.lower().endswith(".docx"):
        cleaned = cleaned[:-5]
    while ".." in cleaned:
        cleaned = cleaned.replace("..", ".")
    stem = cleaned.strip(" ._")[:_EXPORT_STEM_MAX_LEN].strip(" ._") or "document"
    return f"{stem}-reviewed.docx"


def _parse_export_findings(raw_json: str) -> list[ReviewExportFinding]:
    if len(raw_json.encode("utf-8")) > _MAX_FINDINGS_JSON_BYTES:
        raise HTTPException(status_code=422, detail="Findings payload is too large.")
    try:
        parsed = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=422, detail="Findings must be valid JSON.") from exc
    if not isinstance(parsed, list):
        raise HTTPException(status_code=422, detail="Findings must be a JSON array.")
    if len(parsed) > docx_annotate.MAX_FINDINGS:
        raise HTTPException(
            status_code=422,
            detail=f"Too many findings to export (maximum {docx_annotate.MAX_FINDINGS}).",
        )
    validated: list[ReviewExportFinding] = []
    for index, item in enumerate(parsed):
        try:
            validated.append(ReviewExportFinding.model_validate(item))
        except ValidationError as exc:
            raise HTTPException(
                status_code=422,
                detail=f"Invalid finding at index {index}: {exc.errors()[0]['msg']}",
            ) from exc
    return validated


async def _render_annotated_docx_response(
    file: UploadFile,
    findings: list[ReviewExportFinding],
    author: str | None,
) -> Response:
    data = await _read_upload_bounded(file, MAX_UPLOAD_BYTES)
    try:
        annotated = await anyio.to_thread.run_sync(
            lambda: docx_annotate.annotate_docx(data, findings, author=author)
        )
    except docx_annotate.DocxAnnotationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    filename = _safe_export_filename(file.filename)
    return Response(
        content=annotated.docx_bytes,
        media_type=docx_annotate.DOCX_CONTENT_TYPE,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-Rumble-Comments-Added": str(annotated.comments_added),
            "X-Rumble-Comments-Anchored": str(annotated.anchored_count),
            "X-Rumble-Comments-Fallback": str(annotated.fallback_count),
        },
    )


@router.post(
    "/review/export-docx",
    responses={413: {"model": ErrorResponse}, 422: {"model": ErrorResponse}},
)
async def export_review_docx_direct(
    file: UploadFile = File(...),
    findings: str = Form(...),
    author: str | None = Form(default=None),
) -> Response:
    parsed_findings = _parse_export_findings(findings)
    return await _render_annotated_docx_response(file, parsed_findings, author)


@router.post(
    "/review/{job_id}/export-docx",
    responses={
        404: {"model": ErrorResponse},
        409: {"model": ErrorResponse},
        413: {"model": ErrorResponse},
        422: {"model": ErrorResponse},
        502: {"model": ErrorResponse},
    },
)
async def export_review_job_docx(
    job_id: str,
    file: UploadFile = File(...),
    findings: str | None = Form(default=None),
    author: str | None = Form(default=None),
) -> Response:
    job = await db.get_job(job_id)
    if not job or job.get("type") != "review":
        raise HTTPException(status_code=404, detail="review job not found")
    if findings is not None:
        parsed_findings = _parse_export_findings(findings)
    else:
        if job["status"] != "completed":
            raise HTTPException(status_code=409, detail="Review job is not completed yet.")
        try:
            result_data = json.loads(job["result"] or "{}")
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=502, detail=f"malformed result: {exc}") from exc
        raw_issues = result_data.get("issues") if isinstance(result_data, dict) else None
        if not isinstance(raw_issues, list):
            raw_issues = []
        allowed_fields = set(ReviewExportFinding.model_fields)
        parsed_findings = [
            ReviewExportFinding.model_validate({k: v for k, v in item.items() if k in allowed_fields})
            for item in raw_issues
            if isinstance(item, dict)
        ]
    return await _render_annotated_docx_response(file, parsed_findings, author)


# --- Research ---

async def _run_research(request: ResearchRequest) -> dict:
    context_parts = []
    if request.constraints:
        context_parts.append(f"Constraints: {json.dumps(request.constraints)}")
    if request.guidelines:
        context_parts.append(f"Guidelines: {request.guidelines}")
    if request.primary_source:
        context_parts.append(f"Primary source: {request.primary_source}")
    user_text = "\n".join([request.question, *context_parts]) if context_parts else request.question

    raw = await llm.run_single_turn(user_text, prompts.RESEARCH, model_name=request.model or None)
    return _parse_job_json(raw)


@router.post("/research", response_model=ResearchResponse)
async def create_research(body: ResearchRequest) -> ResearchResponse:
    job = await db.create_job("research", body.model_dump_json())
    await jobs.start_job(job["id"], _run_research(body))
    return ResearchResponse(report_id=job["id"], status="queued")


@router.get("/research/{job_id}")
async def get_research_status(job_id: str) -> dict:
    job = await db.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    return {
        "id": job["id"],
        "type": job["type"],
        "status": job["status"],
        "created_at": job["created_at"],
        "started_at": job.get("started_at"),
        "completed_at": job.get("completed_at"),
        "error": job.get("error"),
    }


def _normalize_sources(raw_sources: list | None) -> list[dict] | None:
    """Convert LLM source output into SearchResult-compatible dicts."""
    if not raw_sources:
        return None
    normalized = []
    for i, src in enumerate(raw_sources):
        if isinstance(src, str):
            normalized.append({"id": f"src-{i}", "title": src})
        elif isinstance(src, dict):
            if "id" not in src:
                src["id"] = f"src-{i}"
            if "title" not in src:
                src["title"] = src.get("name", src.get("url", f"Source {i+1}"))
            normalized.append(src)
    return normalized


@router.get("/research/{job_id}/result", response_model=ResearchResultResponse)
async def get_research_result(job_id: str) -> ResearchResultResponse:
    job = await db.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    if job["status"] == "failed":
        error_msg = job.get("error") or "unknown error"
        return _safe_construct(ResearchResultResponse, {
            "report_id": job["id"],
            "status": job["status"],
            "result": error_msg,
            "sources": None,
        })
    result_data = None
    if job.get("result"):
        try:
            result_data = json.loads(job["result"])
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=502, detail=f"malformed result: {exc}") from exc
    sources = _normalize_sources(result_data.get("sources")) if result_data else None
    return _safe_construct(ResearchResultResponse, {
        "report_id": job["id"],
        "status": job["status"],
        "result": result_data.get("result") if result_data else None,
        "sources": sources,
    })


# --- History ---

def _job_query(request: str | None) -> str | None:
    """The user's own words for a job: the research question, else the draft or review prompt."""
    try:
        payload = json.loads(request or "")
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None
    query = payload.get("question") or payload.get("prompt") or payload.get("text")
    return query if isinstance(query, str) else None


@router.get("/jobs", response_model=JobListResponse)
async def list_jobs(type: str | None = None, status: str | None = None) -> JobListResponse:
    """Jobs still inside the retention window, newest first, so the views restore their history on relaunch.
    The purge runs only at startup; the cutoff here keeps a long-running sidecar from listing expired jobs."""
    cutoff = (datetime.now(UTC) - timedelta(days=db.job_retention_days())).isoformat()
    clauses, params = ["created_at >= ?"], [cutoff]
    if type:
        clauses.append("type = ?")
        params.append(type)
    if status:
        clauses.append("status = ?")
        params.append(status)
    cursor = await db._get_db().execute(
        "SELECT id, type, status, request, created_at, started_at, completed_at, error FROM jobs "
        f"WHERE {' AND '.join(clauses)} ORDER BY created_at DESC",
        params,
    )
    rows = await cursor.fetchall()
    fields = ("id", "type", "status", "created_at", "started_at", "completed_at", "error")
    return JobListResponse(jobs=[JobResponse(query=_job_query(row["request"]), **{k: row[k] for k in fields}) for row in rows])


# --- Shared poll helper ---

@router.post("/jobs/{job_id}/cancel", response_model=JobResultResponse)
async def cancel_job(job_id: str) -> JobResultResponse:
    if not await db.get_job(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    await jobs.cancel_job(job_id)
    return await _poll_job(job_id)


@router.get("/jobs/{job_id}/result", response_model=JobResultResponse)
async def get_job_result(job_id: str) -> JobResultResponse:
    return await _poll_job(job_id)


async def _poll_job(job_id: str) -> JobResultResponse:
    job = await db.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    result_data = None
    if job.get("result"):
        try:
            result_data = json.loads(job["result"])
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=502, detail=f"malformed result: {exc}") from exc
    elif job["status"] == "failed" and job.get("error"):
        result_data = {"error": job["error"]}
    return JobResultResponse(
        id=job["id"],
        status=job["status"],
        result=result_data,
    )
