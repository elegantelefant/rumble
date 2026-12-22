# ABOUTME: Health and readiness endpoints for the sidecar.
# ABOUTME: Reports status, checks Ollama reachability, and lists available models.

import httpx
from fastapi import APIRouter

from services import llm, mode as mode_service

router = APIRouter(tags=["health"])


def _current_mode() -> str:
    return mode_service.current_mode()


@router.get("/health")
async def health() -> dict:
    return {"status": "ok", "mode": _current_mode()}


@router.get("/ready")
async def ready() -> dict:
    current = _current_mode()
    if current == "byok":
        # BYOK mode: just check key is present
        return {"status": "ready", "mode": "byok"}

    # Ollama mode: ready only if a request without a model would get a usable local one
    try:
        mode_service.resolve_default(await mode_service.ollama_tags())
    except (httpx.HTTPError, httpx.ConnectError, httpx.TimeoutException):
        return {"status": "not_ready", "mode": "ollama", "error": "ollama unreachable"}
    except mode_service.NoLocalModel as exc:
        # Ollama itself is fine; checks.models lets setup ask for a pull instead of an install.
        return {"status": "not_ready", "mode": "ollama", "error": str(exc), "checks": {"models": "none"}}
    except ValueError as exc:
        return {"status": "not_ready", "mode": "ollama", "error": str(exc)}
    return {"status": "ready", "mode": "ollama"}


@router.get("/models")
async def list_models() -> dict:
    current = _current_mode()

    if current == "byok":
        return {"models": llm.byok_models()}

    recommended = mode_service.recommended_ollama_models()

    # Ollama mode: query local chat models, filtering out cloud and embedding-only models
    try:
        tags = await mode_service.ollama_tags()
        resolved_default = mode_service.resolve_default(tags)
    except (httpx.HTTPError, httpx.ConnectError, httpx.TimeoutException):
        return {"models": [], "error": "ollama unreachable", "recommended": recommended}
    except mode_service.NoLocalModel as exc:
        return {
            "models": [],
            "error": str(exc),
            "recommended": recommended,
            "advisory": mode_service.compute_model_advisory(tags),
        }
    except ValueError as exc:
        return {"models": [], "error": str(exc), "recommended": recommended}

    names = mode_service.local_model_names(tags)
    models = [
        {"id": name, "provider": "ollama", "name": name, "default": name == resolved_default}
        for name in names
    ]
    return {
        "models": models,
        "recommended": recommended,
        "advisory": mode_service.compute_model_advisory(tags),
    }
