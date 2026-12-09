# ABOUTME: LLM service wrapping PydanticAI for Ollama and BYOK providers.
# ABOUTME: Provides send_message, stream_message for chat, and run_single_turn for stateless endpoints.

import functools
import logging
import os
from collections.abc import AsyncIterator

import httpx
from anthropic import AsyncAnthropic, omit as anthropic_omit
from openai import AsyncOpenAI, omit
from pydantic_ai import Agent
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    UserPromptPart,
)
from pydantic_ai.models import DEFAULT_HTTP_TIMEOUT, cached_async_http_client
from pydantic_ai.models.anthropic import AnthropicModel
from pydantic_ai.models.openai import OpenAIModel
from pydantic_ai.providers.anthropic import AnthropicProvider
from pydantic_ai.providers.openai import OpenAIProvider

from services import mode, prompts

logger = logging.getLogger(__name__)

# The openai SDK's own default, pinned so an inherited OPENAI_BASE_URL can't redirect BYOK traffic (#74).
OPENAI_API_BASE_URL = "https://api.openai.com/v1"
# The anthropic SDK's own default, pinned so an inherited ANTHROPIC_BASE_URL can't redirect BYOK traffic (#74).
ANTHROPIC_API_BASE_URL = "https://api.anthropic.com"

DEFAULT_OPENAI_MODEL = "gpt-4o-mini"
DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6"

BYOK_MODELS: tuple[dict[str, object], ...] = (
    {"id": DEFAULT_OPENAI_MODEL, "provider": "openai", "name": "GPT-4o Mini", "default": True},
    {"id": "gpt-4o", "provider": "openai", "name": "GPT-4o", "default": False},
    {"id": DEFAULT_ANTHROPIC_MODEL, "provider": "anthropic", "name": "Claude Sonnet 4.6", "default": False},
)
_BYOK_MODEL_PROVIDERS: dict[str, str] = {str(m["id"]): str(m["provider"]) for m in BYOK_MODELS}

# Connect timeout for the Ollama client, matching pydantic-ai's default.
LLM_CONNECT_TIMEOUT_S = 5

DRAFT_MAX_OUTPUT_TOKENS = 2048

# Drops the headers the openai SDK would otherwise fill from OPENAI_ORG_ID / OPENAI_PROJECT_ID.
_NO_ENV_HEADERS = {"OpenAI-Organization": omit, "OpenAI-Project": omit}
# Drops the Authorization header the anthropic SDK would otherwise fill from ANTHROPIC_AUTH_TOKEN.
_NO_ANTHROPIC_ENV_HEADERS = {"Authorization": anthropic_omit}

async def _resolve_ollama_model(model_name: str | None = None) -> str:
    """Return the /api/tags name of a local model: the requested one, else OLLAMA_DEFAULT_MODEL, else the first pulled.

    Every candidate, the configured default included, is checked against
    Ollama's own metadata (services.mode.local_model). A requested name that
    isn't a pulled local model is refused rather than passed through: what an
    unlisted name resolves to is Ollama's decision, so it can't be verified local.

    Resolved on every call, never cached: `ollama cp <cloud-model> llama3.2`
    can turn a name that was local into a cloud one while the sidecar runs.
    """
    tags = await mode.ollama_tags()
    if model_name:
        resolved = mode.local_model(model_name, tags)
        if resolved is None:
            raise ValueError(f"model {model_name!r} is not a pulled local Ollama model")
        return resolved
    return mode.resolve_default(tags)


@functools.cache
def _loopback_http_client() -> httpx.AsyncClient:
    """Ollama's pooled client. trust_env=False: no proxy, from env or macOS system settings, sees loopback traffic (#73)."""
    return httpx.AsyncClient(timeout=httpx.Timeout(DEFAULT_HTTP_TIMEOUT, connect=LLM_CONNECT_TIMEOUT_S), trust_env=False)


def _provider(base_url: str, api_key: str, http_client: httpx.AsyncClient) -> OpenAIProvider:
    """An OpenAI-compatible provider whose destination, key and headers come from its arguments, never OPENAI_* env."""
    return OpenAIProvider(
        openai_client=AsyncOpenAI(
            base_url=base_url, api_key=api_key, http_client=http_client, default_headers=_NO_ENV_HEADERS
        )
    )


def _anthropic_provider(base_url: str, api_key: str, http_client: httpx.AsyncClient) -> AnthropicProvider:
    """An Anthropic provider whose destination, key and headers come from its arguments, never ANTHROPIC_* env."""
    return AnthropicProvider(
        anthropic_client=AsyncAnthropic(
            base_url=base_url,
            api_key=api_key,
            http_client=http_client,
            default_headers=_NO_ANTHROPIC_ENV_HEADERS,
        )
    )


def byok_models() -> list[dict[str, object]]:
    """Return BYOK models available for the configured provider keys.

    BYOK_API_KEY is treated as an OpenAI key only (matching the desktop host's
    byok_openai keychain wiring); Anthropic models are listed only when
    BYOK_ANTHROPIC_API_KEY is set.
    """
    has_openai = bool(os.environ.get("BYOK_OPENAI_API_KEY") or os.environ.get("BYOK_API_KEY"))
    has_anthropic = bool(os.environ.get("BYOK_ANTHROPIC_API_KEY"))
    if has_openai and has_anthropic:
        return [dict(m) for m in BYOK_MODELS]
    allowed = "anthropic" if has_anthropic and not has_openai else "openai"
    filtered = [dict(m, default=False) for m in BYOK_MODELS if m["provider"] == allowed]
    if filtered:
        filtered[0]["default"] = True
    return filtered


def _resolve_byok_target(model_name: str | None, api_key: str | None = None) -> tuple[str, str]:
    """Resolve (provider_name, model_id) for a BYOK request."""
    if model_name and model_name.strip():
        name = model_name.strip()
        if name in _BYOK_MODEL_PROVIDERS:
            return _BYOK_MODEL_PROVIDERS[name], name
        lower = name.lower()
        if lower.startswith("anthropic:"):
            return "anthropic", name.split(":", 1)[1].strip()
        if lower.startswith("openai:"):
            return "openai", name.split(":", 1)[1].strip()
        if lower.startswith("claude-"):
            return "anthropic", name
        return "openai", name
    if (
        not api_key
        and not os.environ.get("BYOK_OPENAI_API_KEY")
        and not os.environ.get("BYOK_API_KEY")
        and os.environ.get("BYOK_ANTHROPIC_API_KEY")
    ):
        return "anthropic", DEFAULT_ANTHROPIC_MODEL
    return "openai", DEFAULT_OPENAI_MODEL


def _resolve_byok_api_key(provider_name: str, api_key: str | None = None) -> str:
    """Resolve the BYOK API key for the target provider, never reading inherited SDK env vars."""
    if api_key:
        return api_key
    if provider_name == "anthropic":
        resolved = os.environ.get("BYOK_ANTHROPIC_API_KEY")
    else:
        resolved = os.environ.get("BYOK_OPENAI_API_KEY") or os.environ.get("BYOK_API_KEY")
    if not resolved:
        raise ValueError(f"byok mode requires an API key for {provider_name}")
    return resolved


async def _build_agent(
    system_prompt: str = prompts.CHAT,
    model_name: str | None = None,
    api_key: str | None = None,
) -> Agent:
    """Build a PydanticAI agent for the given provider config.

    Branches on services.mode.current_mode(), never on whether a key happens
    to be present: a stray BYOK_API_KEY must not route an ollama-mode request
    to OpenAI or Anthropic, and a byok-mode request must not silently fall back
    to Ollama when no key is configured.
    """
    if mode.current_mode() == "byok":
        provider_name, resolved_model = _resolve_byok_target(model_name, api_key)
        resolved_api_key = _resolve_byok_api_key(provider_name, api_key)
        # Only ever the public provider host, so the default client may honour a corporate proxy: being httpx's
        # trust_env default, it follows HTTP(S)_PROXY/ALL_PROXY/NO_PROXY and trusts SSL_CERT_FILE/SSL_CERT_DIR.
        if provider_name == "anthropic":
            provider = _anthropic_provider(
                ANTHROPIC_API_BASE_URL, resolved_api_key, cached_async_http_client(provider="anthropic")
            )
            model = AnthropicModel(resolved_model, provider=provider)
        else:
            provider = _provider(OPENAI_API_BASE_URL, resolved_api_key, cached_async_http_client(provider="openai"))
            model = OpenAIModel(resolved_model, provider=provider)
    else:
        if model_name and mode.is_cloud_model(model_name):
            raise ValueError(f"refusing cloud model {model_name!r} in ollama mode")
        base_url = mode.ollama_openai_base_url()
        resolved = await _resolve_ollama_model(model_name)
        provider = _provider(base_url, "ollama", _loopback_http_client())
        model = OpenAIModel(resolved, provider=provider)
    return Agent(model=model, system_prompt=system_prompt)


def _to_message_history(messages: list[dict]) -> list[ModelMessage]:
    """Convert DB messages to PydanticAI message history (excludes the last user message)."""
    history: list[ModelMessage] = []
    for msg in messages[:-1]:
        role = msg.get("role", "")
        content = msg.get("content", "")
        if role == "user":
            history.append(ModelRequest(parts=[UserPromptPart(content=content)]))
        elif content:
            history.append(ModelResponse(parts=[TextPart(content=content)]))
    return history


async def send_message(
    messages: list[dict],
    system_prompt: str = prompts.CHAT,
    model_name: str | None = None,
    api_key: str | None = None,
) -> str:
    """Send a message and return the full response text."""
    agent = await _build_agent(system_prompt, model_name, api_key)
    user_text = messages[-1].get("content", "") if messages else ""
    result = await agent.run(user_text, message_history=_to_message_history(messages))
    return result.output


async def stream_message(
    messages: list[dict],
    system_prompt: str = prompts.CHAT,
    model_name: str | None = None,
    api_key: str | None = None,
) -> AsyncIterator[str]:
    """Stream a message response, yielding text chunks."""
    agent = await _build_agent(system_prompt, model_name, api_key)
    user_text = messages[-1].get("content", "") if messages else ""
    async with agent.run_stream(user_text, message_history=_to_message_history(messages)) as stream:
        async for chunk in stream.stream_text(delta=True):
            yield chunk


async def run_single_turn(
    user_text: str,
    system_prompt: str,
    model_name: str | None = None,
    api_key: str | None = None,
    *,
    max_output_tokens: int | None = None,
) -> str:
    """Run a single-turn LLM call and return raw text. For stateless endpoints."""
    agent = await _build_agent(system_prompt, model_name, api_key)
    local_cap = max_output_tokens if mode.current_mode() == "ollama" else None
    # Ollama obeys max_tokens, not the SDK's max_completion_tokens mapping.
    settings = {"extra_body": {"max_tokens": local_cap}} if local_cap is not None else None
    result = await agent.run(user_text, model_settings=settings)
    if local_cap is not None and result.response.finish_reason == "length":
        logger.warning("Draft output cap hit: model=%s cap=%s", agent.model.model_name, local_cap)
        raise ValueError(
            "This draft ran too long and was stopped. Try again, or choose another model in Settings."
        )
    return result.output
