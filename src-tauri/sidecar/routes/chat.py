# ABOUTME: Chat CRUD and messaging endpoints for the sidecar.
# ABOUTME: Handles chat sessions, message history, context seeding, sync responses, and SSE streaming.

import json
import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from services import db, llm
from sse_starlette.sse import EventSourceResponse

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chats", tags=["chat"])


@router.post("")
async def create_chat(body: dict[str, Any] | None = None) -> dict:
    title = (body or {}).get("title")
    review_job_id = (body or {}).get("review_job_id")
    job = await db.get_job(review_job_id) if review_job_id else None
    if review_job_id and (not job or job["type"] != "review"):
        raise HTTPException(status_code=404, detail="review job not found")
    if job:
        request = json.loads(job["request"])
        saved = request.setdefault("context", {})
        if saved is None:
            saved = request["context"] = {}
        saved = saved.setdefault("review_session", {})
        linked_chat = await db.get_chat(saved["chat_id"]) if saved.get("chat_id") else None
        if linked_chat:
            return {"id": linked_chat["id"]}
    chat = await db.create_chat(title=title)
    if job:
        saved["chat_id"] = chat["id"]
        await db._get_db().execute("UPDATE jobs SET request = ? WHERE id = ?", (json.dumps(request), job["id"]))
        await db._get_db().commit()
    return {"id": chat["id"]}


@router.get("")
async def list_chats() -> dict:
    chats = await db.list_chats()
    return {"chats": chats}


@router.get("/{chat_id}")
async def get_chat(chat_id: str) -> dict:
    chat = await db.get_chat(chat_id)
    if not chat:
        raise HTTPException(status_code=404, detail="chat not found")
    messages = await db.get_messages(chat_id)
    return {**chat, "messages": messages}


@router.delete("/{chat_id}")
async def delete_chat(chat_id: str) -> dict:
    deleted = await db.delete_chat(chat_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="chat not found")
    return {"status": "ok"}


@router.patch("/{chat_id}")
async def update_chat(chat_id: str, body: dict[str, Any]) -> dict:
    chat = await db.update_chat(chat_id, title=body.get("title"))
    if not chat:
        raise HTTPException(status_code=404, detail="chat not found")
    return chat


@router.get("/{chat_id}/messages")
async def get_messages(chat_id: str) -> dict:
    chat = await db.get_chat(chat_id)
    if not chat:
        raise HTTPException(status_code=404, detail="chat not found")
    messages = await db.get_messages(chat_id)
    return {"chat_id": chat_id, "messages": messages}


@router.post("/{chat_id}/context")
async def seed_context(chat_id: str, body: dict[str, Any]) -> dict:
    """Store context (e.g. a reviewed document's text) as a user turn, with no model call."""
    chat = await db.get_chat(chat_id)
    if not chat:
        raise HTTPException(status_code=404, detail="chat not found")

    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=422, detail="text is required")

    return await db.add_message(chat_id, "user", text)


@router.post("/{chat_id}/message")
async def send_message(chat_id: str, body: dict[str, Any]) -> dict:
    chat = await db.get_chat(chat_id)
    if not chat:
        raise HTTPException(status_code=404, detail="chat not found")

    text = body.get("text", "")
    if not text:
        raise HTTPException(status_code=422, detail="text is required")

    model_name = body.get("model") or None

    # Store user message
    user_msg = await db.add_message(chat_id, "user", text)

    # Get conversation history for context
    messages = await db.get_messages(chat_id)
    if not messages:
        raise HTTPException(status_code=422, detail="no messages after insert")

    # Get AI response — clean up dangling user message on failure
    try:
        response_text = await llm.send_message(messages, model_name=model_name)
    except Exception as exc:
        await db.delete_message(user_msg["id"])
        raise HTTPException(status_code=502, detail=f"LLM error: {exc}") from exc

    # Store assistant message
    assistant_msg = await db.add_message(chat_id, "assistant", response_text)
    return assistant_msg


@router.post("/{chat_id}/stream")
async def stream_message(chat_id: str, body: dict[str, Any], request: Request) -> EventSourceResponse:
    chat = await db.get_chat(chat_id)
    if not chat:
        raise HTTPException(status_code=404, detail="chat not found")

    text = body.get("text", "")
    if not text:
        raise HTTPException(status_code=422, detail="text is required")

    model_name = body.get("model") or None

    # Store user message
    user_msg = await db.add_message(chat_id, "user", text)

    # Get conversation history
    messages = await db.get_messages(chat_id)
    if not messages:
        raise HTTPException(status_code=422, detail="no messages after insert")

    async def event_generator():
        full_response = []
        assistant_stored = False
        try:
            yield {"event": "message", "data": json.dumps({"type": "status", "value": "generating"})}
            async for chunk in llm.stream_message(messages, model_name=model_name):
                full_response.append(chunk)
                yield {"event": "message", "data": json.dumps({"type": "delta", "value": chunk})}

            # Store complete assistant message
            complete_text = "".join(full_response)
            await db.add_message(chat_id, "assistant", complete_text)
            assistant_stored = True

            yield {"event": "message", "data": json.dumps({"type": "done", "value": complete_text})}
        except Exception as exc:  # noqa: BLE001 — report any provider failure without logging its contents.
            logger.error("SSE stream error for chat %s: %s", chat_id, type(exc).__name__)
            if not assistant_stored:
                await db.delete_message(user_msg["id"])
            yield {"event": "message", "data": json.dumps({"type": "error", "value": str(exc)})}

    return EventSourceResponse(event_generator())
