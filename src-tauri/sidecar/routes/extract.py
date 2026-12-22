# ABOUTME: Synchronous text-extraction endpoint for uploaded documents.
# ABOUTME: Wraps services.extract: ExtractionError becomes a 422, an oversize upload a 413.

import anyio
from fastapi import APIRouter, HTTPException, UploadFile
from models.generated import ErrorResponse, ExtractDocumentResponse
from services.extract import ExtractionError, extract

router = APIRouter(tags=["extract"])

# Must equal MAX_UPLOAD_MB in src/api/sidecar.ts and src-tauri/src/lib.rs, which refuse larger files
# before reading or sending them; test_upload_limit_matches_the_{frontend,host} hold the three in step.
MAX_UPLOAD_MB = 50
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
_UPLOAD_CHUNK_BYTES = 1024 * 1024


async def _read_upload_bounded(file: UploadFile, max_bytes: int) -> bytes:
    """Read upload bytes with an upper bound, handling uploads where file.size is None."""
    if file.size is not None and file.size > max_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"This file is larger than the {MAX_UPLOAD_MB} MB upload limit.",
        )
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(min(_UPLOAD_CHUNK_BYTES, max_bytes - total + 1))
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"This file is larger than the {MAX_UPLOAD_MB} MB upload limit.",
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.post(
    "/extract",
    response_model=ExtractDocumentResponse,
    responses={413: {"model": ErrorResponse}, 422: {"model": ErrorResponse}},
)
async def extract_document(file: UploadFile) -> ExtractDocumentResponse:
    # Starlette spools uploads over 1 MB to disk; checking file.size when present
    # and bounding streamed reads when absent keeps an oversize file out of memory.
    data = await _read_upload_bounded(file, MAX_UPLOAD_BYTES)
    try:
        # The thread waits for a killable parser subprocess with a fixed budget;
        # /health, chat and job polling keep their event loop meanwhile.
        text = await anyio.to_thread.run_sync(extract, file.filename or "", data)
    except ExtractionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return ExtractDocumentResponse(text=text)
