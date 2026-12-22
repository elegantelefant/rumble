# ABOUTME: Single source of truth for the sidecar's operating mode, its Ollama base URL, and which models are local.
# ABOUTME: Both routes/health.py and services/llm.py read mode and config through here, never independently.

import functools
import logging
import os
import re
from typing import Literal
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

Mode = Literal["ollama", "byok"]

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}

CLOUD_MODEL_SUFFIXES = (":cloud", "-cloud")

DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
DEFAULT_OLLAMA_MODEL = "qwen3:8b"

# Versioned manifest of recommended local Ollama chat models for this Rumble release.
RECOMMENDED_OLLAMA_MODELS: tuple[dict[str, object], ...] = (
    {
        "id": "qwen3:8b",
        "name": "Qwen 3 8B",
        "tier": "16 GB",
        "notes": "Default starter. Fast with strong structured JSON and multilingual legal reasoning.",
        "default": True,
        "pull_command": "ollama pull qwen3:8b",
    },
    {
        "id": "gemma3:12b",
        "name": "Gemma 3 12B",
        "tier": "16-24 GB",
        "notes": "Balanced mid-tier model for longer contract review and drafting.",
        "default": False,
        "pull_command": "ollama pull gemma3:12b",
    },
    {
        "id": "gpt-oss:20b",
        "name": "GPT-OSS 20B",
        "tier": "32 GB+",
        "notes": "High-memory reasoning model for complex legal analysis.",
        "default": False,
        "pull_command": "ollama pull gpt-oss:20b",
    },
    {
        "id": "qwen3:32b",
        "name": "Qwen 3 32B",
        "tier": "32 GB+",
        "notes": "High-memory flagship for deep reasoning and multilingual legal work.",
        "default": False,
        "pull_command": "ollama pull qwen3:32b",
    },
)

STRONG_MODERN_FAMILIES: tuple[str, ...] = (
    "qwen3",
    "qwen2.5",
    "gemma3",
    "gemma4",
    "gpt-oss",
    "llama3.3",
    "deepseek-r1",
    "mistral",
)

# Minimum parameter size (in billions) for a modern chat family to count as strong without an advisory.
MIN_STRONG_MODEL_PARAMS_B = 7.0

# Well-known Ollama :latest default parameter sizes when /api/tags omits details.parameter_size.
_IMPLICIT_LATEST_SIZE_B: dict[str, float] = {
    "qwen3": 8.0,
    "qwen2.5": 7.0,
    "gemma3": 4.0,
    "gemma4": 8.0,
    "gpt-oss": 20.0,
    "llama3.3": 70.0,
    "deepseek-r1": 8.0,
    "mistral": 7.0,
    "mistral-nemo": 12.0,
    "mistral-small": 24.0,
    "mistral-large": 123.0,
}

# Known embedding-only model base names and encoder-only Ollama families.
_EMBEDDING_MODEL_BASES: frozenset[str] = frozenset(
    {
        "nomic-embed-text",
        "mxbai-embed-large",
        "bge-m3",
        "bge-large",
        "bge-small",
        "bge-base",
        "all-minilm",
        "snowflake-arctic-embed",
        "snowflake-arctic-embed2",
        "paraphrase-multilingual",
        "granite-embedding",
        "qwen3-embedding",
    }
)
_EMBEDDING_MODEL_PREFIXES: tuple[str, ...] = (
    "nomic-embed",
    "mxbai-embed",
    "bge-m3",
    "bge-large",
    "bge-small",
    "bge-base",
    "all-minilm",
    "snowflake-arctic-embed",
)
_EMBEDDING_FAMILIES: frozenset[str] = frozenset(
    {
        "bert",
        "nomic-bert",
        "jina-bert-v2",
        "xlm-roberta",
        "bge",
    }
)

_PARAM_SIZE_RE = re.compile(r"(?:^|[-_:\s])(\d+(?:\.\d+)?)\s*b(?=$|[-_:\s])", re.IGNORECASE)

OLLAMA_TAGS_TIMEOUT_S = 5.0

# Ollama's implicit tag for an untagged name: "qwen3" means "qwen3:latest".
_IMPLICIT_TAG = ":latest"


def current_mode() -> Mode:
    """Return the sidecar's operating mode, failing closed to "ollama" if the
    host's RUMBLE_BACKEND_MODE is missing or unrecognised — a spawn that
    forgot to set it, or set it to something the sidecar doesn't know (e.g.
    "premium", which never reaches the sidecar in practice), must never be
    read as byok.
    """
    raw = os.environ.get("RUMBLE_BACKEND_MODE")
    if raw == "byok":
        return "byok"
    if raw != "ollama":
        _warn_fail_closed(raw)
    return "ollama"


@functools.cache
def _warn_fail_closed(raw: str | None) -> None:
    """Warn once per distinct value: packaged builds pass no mode, and current_mode() runs on every request."""
    logger.warning("Unrecognised or missing RUMBLE_BACKEND_MODE=%r; failing closed to ollama", raw)


def ollama_api_base() -> str:
    """Return OLLAMA_BASE_URL (no path suffix), refusing anything non-loopback.

    Validated here, once, so every caller — the OpenAI-compatible provider
    in services/llm.py and the /api/tags calls in routes/health.py — gets
    the same guarantee instead of each reading the env var independently.
    """
    raw = os.environ.get("OLLAMA_BASE_URL", DEFAULT_OLLAMA_BASE_URL)
    host = urlparse(raw).hostname
    if host not in _LOOPBACK_HOSTS:
        raise ValueError(f"OLLAMA_BASE_URL must be loopback, got {raw!r}")
    return raw


def ollama_openai_base_url() -> str:
    """Return the Ollama base URL with the /v1 suffix PydanticAI's OpenAI-compatible provider expects."""
    return f"{ollama_api_base()}/v1"


def is_cloud_model(name: str) -> bool:
    """Whether a model name is an Ollama cloud model, by Ollama's own naming convention.

    The second line of defence: is_cloud_tag's remote metadata is the primary
    signal. Normalised first because Ollama itself matches names ignoring case
    and surrounding whitespace, so "x:120b-CLOUD " still resolves to the cloud model.

    Known gap: on Windows, Ollama strips the -cloud suffix during `run` and
    API calls (ollama/ollama#16314), so a model could reach us with the
    suffix already removed by Ollama itself before this check ever sees it.
    This only catches the suffix when Ollama hasn't stripped it first.
    """
    return name.strip().casefold().endswith(CLOUD_MODEL_SUFFIXES)


def is_cloud_tag(tag: dict) -> bool:
    """Whether an /api/tags item is a cloud model: Ollama sets remote_host/remote_model on those, whatever the name."""
    return bool(tag.get("remote_host") or tag.get("remote_model")) or is_cloud_model(tag["name"])


def _split_model_name(name: str) -> tuple[str, str]:
    """Return lowercase (base_name, tag) with registry/namespace prefix stripped."""
    short = name.strip().casefold().rsplit("/", 1)[-1]
    if ":" in short:
        base, tag = short.split(":", 1)
        return base, tag
    return short, "latest"


def is_embedding_model(name: str) -> bool:
    """Whether a model name identifies an embedding-only Ollama model that cannot run chat."""
    base, _ = _split_model_name(name)
    if "embed" in base or base in _EMBEDDING_MODEL_BASES:
        return True
    return any(base.startswith(f"{prefix}-") or base.startswith(f"{prefix}.") for prefix in _EMBEDDING_MODEL_PREFIXES)


def is_embedding_tag(tag: dict) -> bool:
    """Whether an /api/tags item is an embedding-only model by name or Ollama architecture metadata."""
    if is_embedding_model(tag.get("name", "")):
        return True
    details = tag.get("details")
    if not isinstance(details, dict):
        return False
    families: list[str] = []
    family = details.get("family")
    if isinstance(family, str):
        families.append(family)
    extra_families = details.get("families")
    if isinstance(extra_families, list):
        families.extend(item for item in extra_families if isinstance(item, str))
    for item in families:
        norm = item.strip().casefold()
        if "embed" in norm or norm in _EMBEDDING_FAMILIES:
            return True
    return False


def local_model_names(tags: list[dict]) -> list[str]:
    """Return chat-ready local Ollama model names, excluding cloud and embedding-only models."""
    return [tag["name"] for tag in tags if not is_cloud_tag(tag) and not is_embedding_tag(tag)]


def recommended_ollama_models() -> list[dict[str, object]]:
    """Return a fresh copy of the versioned recommended Ollama models manifest."""
    return [dict(item) for item in RECOMMENDED_OLLAMA_MODELS]


def _canonical(name: str) -> str:
    name = name.strip().casefold()
    return name if ":" in name.rsplit("/", 1)[-1] else name + _IMPLICIT_TAG


_RECOMMENDED_CANONICAL_IDS: frozenset[str] = frozenset(
    _canonical(str(item["id"])) for item in RECOMMENDED_OLLAMA_MODELS
)


def _is_strong_modern_family(base: str) -> bool:
    return any(base == fam or base.startswith(f"{fam}.") or base.startswith(f"{fam}-") for fam in STRONG_MODERN_FAMILIES)


def _extract_param_size_b(name: str, tag: dict | None = None) -> float | None:
    """Parse parameter size in billions from tag name, Ollama details, or known :latest defaults."""
    base, model_tag = _split_model_name(name)
    for candidate in (model_tag,):
        match = _PARAM_SIZE_RE.search(candidate)
        if match:
            return float(match.group(1))
    if isinstance(tag, dict):
        details = tag.get("details")
        if isinstance(details, dict):
            raw_size = details.get("parameter_size")
            if isinstance(raw_size, str):
                match = _PARAM_SIZE_RE.search(raw_size.strip())
                if match:
                    return float(match.group(1))
    match = _PARAM_SIZE_RE.search(base)
    if match:
        return float(match.group(1))
    if model_tag == "latest" and base in _IMPLICIT_LATEST_SIZE_B:
        return _IMPLICIT_LATEST_SIZE_B[base]
    return None


def is_recommended_or_strong_model(tag: dict) -> bool:
    """Whether an /api/tags item is in RECOMMENDED_OLLAMA_MODELS or a >=7B modern chat model."""
    if is_cloud_tag(tag) or is_embedding_tag(tag):
        return False
    name = tag.get("name", "")
    if _canonical(name) in _RECOMMENDED_CANONICAL_IDS:
        return True
    base, _ = _split_model_name(name)
    if not _is_strong_modern_family(base):
        return False
    size_b = _extract_param_size_b(name, tag)
    return size_b is not None and size_b >= MIN_STRONG_MODEL_PARAMS_B


def compute_model_advisory(tags: list[dict]) -> dict[str, str]:
    """Evaluate installed Ollama models against RECOMMENDED_OLLAMA_MODELS and emit non-blocking guidance."""
    pull_command = f"ollama pull {DEFAULT_OLLAMA_MODEL}"
    local_chat_tags = [tag for tag in tags if not is_cloud_tag(tag) and not is_embedding_tag(tag)]
    local_embedding_tags = [tag for tag in tags if not is_cloud_tag(tag) and is_embedding_tag(tag)]

    if not local_chat_tags:
        if local_embedding_tags:
            return {
                "kind": "embedding_only",
                "message": (
                    "Only embedding models are installed in Ollama, which cannot run legal review or chat. "
                    f"Pull {DEFAULT_OLLAMA_MODEL} to get started."
                ),
                "pull_command": pull_command,
            }
        return {"kind": "none", "message": "", "pull_command": ""}

    if any(is_recommended_or_strong_model(tag) for tag in local_chat_tags):
        return {"kind": "none", "message": "", "pull_command": ""}

    return {
        "kind": "outdated_or_small",
        "message": (
            "Your installed Ollama models differ from this Rumble version's recommended models. "
            f"Pull {DEFAULT_OLLAMA_MODEL} for stronger structured legal review and drafting."
        ),
        "pull_command": pull_command,
    }


def local_model(name: str, tags: list[dict]) -> str | None:
    """Return the /api/tags name `name` refers to, or None if it isn't pulled.

    Raises ValueError if it is a cloud model or an embedding-only model, by name or by Ollama's metadata.
    """
    if is_cloud_model(name):
        raise ValueError(f"refusing cloud model {name!r} in ollama mode")
    if is_embedding_model(name):
        raise ValueError(f"refusing embedding model {name!r} in ollama mode: embedding models cannot run chat")
    wanted = _canonical(name)
    for tag in tags:
        if _canonical(tag["name"]) == wanted:
            if is_cloud_tag(tag):
                raise ValueError(f"refusing cloud model {name!r} in ollama mode: Ollama reports it remote")
            if is_embedding_tag(tag):
                raise ValueError(
                    f"refusing embedding model {name!r} in ollama mode: Ollama reports an embedding architecture"
                )
            return tag["name"]
    return None


def default_model(tags: list[dict]) -> str | None:
    """OLLAMA_DEFAULT_MODEL as local_model resolves it; a cloud or embedding default is refused, never skipped."""
    name = os.environ.get("OLLAMA_DEFAULT_MODEL", DEFAULT_OLLAMA_MODEL)
    try:
        return local_model(name, tags)
    except ValueError as exc:
        raise ValueError(f"OLLAMA_DEFAULT_MODEL: {exc}") from exc


class NoLocalModel(ValueError):
    """Ollama answered, but lists no usable local chat model: none pulled, only cloud, or only embedding."""


def resolve_default(tags: list[dict]) -> str:
    """The model a request without one gets: OLLAMA_DEFAULT_MODEL if pulled, else the first pulled local chat model."""
    resolved = default_model(tags)
    if resolved is not None:
        return resolved
    local = local_model_names(tags)
    if not local:
        has_embedding = any(not is_cloud_tag(tag) and is_embedding_tag(tag) for tag in tags)
        has_cloud = any(is_cloud_tag(tag) for tag in tags)
        if has_embedding and has_cloud:
            raise NoLocalModel(
                "no local chat Ollama model is pulled; embedding-only and cloud models are not used in local mode"
            )
        if has_embedding:
            raise NoLocalModel("no local chat Ollama model is pulled; only embedding models are installed")
        hidden = "; cloud models are not used in local mode" if tags else ""
        raise NoLocalModel(f"no local Ollama model is pulled{hidden}")
    logger.info("Default model not pulled; using %s", local[0])
    return local[0]


async def ollama_tags() -> list[dict]:
    """Fetch Ollama's /api/tags items from the validated loopback base URL, never through a proxy (#73)."""
    async with httpx.AsyncClient(timeout=OLLAMA_TAGS_TIMEOUT_S, trust_env=False) as client:
        resp = await client.get(f"{ollama_api_base()}/api/tags")
        resp.raise_for_status()
        return resp.json().get("models", [])
