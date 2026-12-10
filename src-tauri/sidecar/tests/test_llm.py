# ABOUTME: Unit tests for _build_agent's provider selection logic.
# ABOUTME: Covers mode-driven branching (never key-presence-driven) and cloud-model refusal.
from unittest.mock import MagicMock

import httpx
import pytest
from pydantic_ai.models.anthropic import AnthropicModel
from pydantic_ai.models.openai import OpenAIModel

from services import llm
from tests.conftest import CHAT_COMPLETION

ANTHROPIC_MESSAGE = {
    "id": "msg_test",
    "type": "message",
    "role": "assistant",
    "model": "claude-sonnet-4-6",
    "content": [{"type": "text", "text": "anthropic reply"}],
    "stop_reason": "end_turn",
    "usage": {"input_tokens": 5, "output_tokens": 3},
}


def _mock_provider(monkeypatch):
    mock_cls = MagicMock(return_value=MagicMock())
    monkeypatch.setattr(llm, "OpenAIProvider", mock_cls)
    return mock_cls


def _never_resolve_ollama_model(monkeypatch):
    """Fail the test if the byok path ever tries to resolve an Ollama model."""

    async def _fail():
        raise AssertionError("byok mode must never call _resolve_ollama_model")

    monkeypatch.setattr(llm, "_resolve_ollama_model", _fail)


async def test_build_agent_byok_mode_uses_key_no_ollama_call(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    _never_resolve_ollama_model(monkeypatch)

    agent = await llm._build_agent(api_key="explicit-key")

    assert agent.model.client.api_key == "explicit-key"


async def test_build_agent_byok_mode_falls_back_to_env_key(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_API_KEY", "env-key-123")
    _never_resolve_ollama_model(monkeypatch)

    agent = await llm._build_agent()

    assert agent.model.client.api_key == "env-key-123"


async def test_build_agent_byok_mode_prefers_explicit_key_over_env(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_API_KEY", "env-key-123")
    _never_resolve_ollama_model(monkeypatch)

    agent = await llm._build_agent(api_key="explicit-key")

    assert agent.model.client.api_key == "explicit-key"


async def test_build_agent_byok_mode_without_key_fails_no_fallback(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.delenv("BYOK_API_KEY", raising=False)
    _mock_provider(monkeypatch)
    _never_resolve_ollama_model(monkeypatch)

    with pytest.raises(ValueError):
        await llm._build_agent()


async def test_build_agent_ollama_mode_ignores_byok_env_key(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "ollama")
    monkeypatch.setenv("BYOK_API_KEY", "should-be-ignored")

    async def fake_resolve(_model_name=None):
        return "llama3.2"

    monkeypatch.setattr(llm, "_resolve_ollama_model", fake_resolve)

    client = (await llm._build_agent()).model.client

    assert (str(client.base_url), client.api_key) == (f"{llm.mode.ollama_openai_base_url()}/", "ollama")


async def test_build_agent_missing_mode_env_defaults_to_ollama(monkeypatch):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    monkeypatch.delenv("BYOK_API_KEY", raising=False)

    async def fake_resolve(_model_name=None):
        return "llama3.2"

    monkeypatch.setattr(llm, "_resolve_ollama_model", fake_resolve)

    client = (await llm._build_agent()).model.client

    assert (str(client.base_url), client.api_key) == (f"{llm.mode.ollama_openai_base_url()}/", "ollama")


async def test_build_agent_refuses_non_loopback_ollama_base_url(monkeypatch):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    monkeypatch.setenv("OLLAMA_BASE_URL", "http://evil.example.com:11434")
    _mock_provider(monkeypatch)

    with pytest.raises(ValueError):
        await llm._build_agent()


async def test_build_agent_refuses_cloud_model_by_name(monkeypatch):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    _mock_provider(monkeypatch)
    _never_resolve_ollama_model(monkeypatch)

    with pytest.raises(ValueError):
        await llm._build_agent(model_name="qwen3.5:cloud")


async def test_resolve_ollama_model_filters_cloud_models_from_candidates(monkeypatch, fake_ollama):
    monkeypatch.setenv("OLLAMA_DEFAULT_MODEL", "llama3.2")
    fake_ollama.set_tags("qwen3.5:cloud", "custom-model")

    resolved = await llm._resolve_ollama_model()

    assert resolved == "custom-model"


async def test_resolve_ollama_model_skips_models_ollama_marks_remote(monkeypatch, fake_ollama):
    monkeypatch.setenv("OLLAMA_DEFAULT_MODEL", "not-pulled")
    fake_ollama.set_tags("mymodel:latest", "llama3.2:latest", remote=("mymodel:latest",))

    assert await llm._resolve_ollama_model() == "llama3.2:latest"


@pytest.mark.parametrize(
    "pulled",
    [
        (),  # not pulled: the old fallback passed the default through unchecked
        ("gpt-oss:120b-cloud", "llama3.2:latest"),
    ],
)
async def test_build_agent_refuses_cloud_default_model_when_none_requested(monkeypatch, fake_ollama, pulled):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    monkeypatch.setenv("OLLAMA_DEFAULT_MODEL", "gpt-oss:120b-cloud")
    fake_ollama.set_tags(*pulled, remote=("gpt-oss:120b-cloud",))
    _mock_provider(monkeypatch)

    with pytest.raises(ValueError, match="OLLAMA_DEFAULT_MODEL"):
        await llm._build_agent()


async def test_build_agent_refuses_default_model_ollama_marks_remote(monkeypatch, fake_ollama):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    monkeypatch.setenv("OLLAMA_DEFAULT_MODEL", "mymodel")  # e.g. `ollama cp qwen3.5:cloud mymodel`
    fake_ollama.set_tags("mymodel:latest", "llama3.2:latest", remote=("mymodel:latest",))
    _mock_provider(monkeypatch)

    with pytest.raises(ValueError, match="remote"):
        await llm._build_agent()


async def test_build_agent_refuses_requested_model_ollama_marks_remote(monkeypatch, fake_ollama):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    fake_ollama.set_tags("mymodel:latest", remote=("mymodel:latest",))
    _mock_provider(monkeypatch)

    with pytest.raises(ValueError, match="remote"):
        await llm._build_agent(model_name="mymodel")


@pytest.mark.parametrize(
    ("default", "requested", "refusal"),
    [
        ("llama3.2", None, "remote"),  # the configured default
        ("not-pulled", None, "no local Ollama model"),  # the first-pulled fallback
        ("not-pulled", "llama3.2", "remote"),  # a model requested by name
    ],
)
async def test_build_agent_refuses_model_ollama_marks_remote_after_an_earlier_local_resolution(
    monkeypatch, fake_ollama, default, requested, refusal
):
    # e.g. `ollama cp gpt-oss:120b-cloud llama3.2` while the sidecar runs
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    monkeypatch.setenv("OLLAMA_DEFAULT_MODEL", default)
    fake_ollama.set_tags("llama3.2:latest")
    _mock_provider(monkeypatch)
    await llm._build_agent(model_name=requested)
    fake_ollama.set_tags("llama3.2:latest", remote=("llama3.2:latest",))

    with pytest.raises(ValueError, match=refusal):
        await llm._build_agent(model_name=requested)


@pytest.mark.parametrize("name", ["gpt-oss:120b-CLOUD", "qwen3.5:cloud ", " gemma3-Cloud"])
async def test_build_agent_refuses_cloud_suffix_regardless_of_case_or_whitespace(monkeypatch, fake_ollama, name):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    _mock_provider(monkeypatch)

    with pytest.raises(ValueError, match="refusing cloud model"):
        await llm._build_agent(model_name=name)


async def test_build_agent_refuses_requested_model_that_is_not_pulled(monkeypatch, fake_ollama):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    fake_ollama.set_tags("llama3.2:latest")
    _mock_provider(monkeypatch)

    with pytest.raises(ValueError, match="not a pulled local"):
        await llm._build_agent(model_name="phi4")


async def test_build_agent_resolves_requested_name_to_the_pulled_tag(monkeypatch, fake_ollama):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    fake_ollama.set_tags("llama3.2:latest")
    _mock_provider(monkeypatch)

    agent = await llm._build_agent(model_name="Llama3.2 ")

    assert agent.model.model_name == "llama3.2:latest"


def _lowercase_headers(request: dict) -> dict:
    return {k.lower(): v for k, v in request["headers"].items()}


async def test_ollama_mode_traffic_bypasses_inherited_proxy_env(monkeypatch, fake_ollama, hostile_env):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "ollama")
    fake_ollama.set_tags("llama3.2:latest")

    await (await llm._build_agent()).run("hi")

    assert (hostile_env.requests, [r["path"] for r in fake_ollama.requests]) == ([], ["/api/tags", "/v1/chat/completions"])


async def test_ollama_mode_completion_ignores_openai_env_and_byok_key(monkeypatch, fake_ollama, hostile_env):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "ollama")
    fake_ollama.set_tags("llama3.2:latest")

    await (await llm._build_agent()).run("hi")

    headers = _lowercase_headers(fake_ollama.requests[-1])
    assert (headers["authorization"], "openai-organization" in headers, "openai-project" in headers) == (
        "Bearer ollama",
        False,
        False,
    )


async def test_byok_mode_sends_to_public_openai_host_despite_openai_base_url(monkeypatch, hostile_env):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    sent: list[httpx.Request] = []

    def _record(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json=CHAT_COMPLETION)

    monkeypatch.setattr(
        llm, "cached_async_http_client", lambda provider: httpx.AsyncClient(transport=httpx.MockTransport(_record))
    )

    await (await llm._build_agent()).run("hi")

    assert (str(sent[0].url), sent[0].headers["authorization"], "openai-organization" in sent[0].headers) == (
        f"{llm.OPENAI_API_BASE_URL}/chat/completions",
        "Bearer byok-key",
        False,
    )


async def test_byok_anthropic_model_routes_to_public_anthropic_host(monkeypatch, hostile_env):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_ANTHROPIC_API_KEY", "byok-anthropic-key")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", hostile_env.url)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "env-anthropic-key")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "env-anthropic-token")
    _never_resolve_ollama_model(monkeypatch)
    sent: list[httpx.Request] = []

    def _record(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json=ANTHROPIC_MESSAGE)

    monkeypatch.setattr(
        llm, "cached_async_http_client", lambda provider: httpx.AsyncClient(transport=httpx.MockTransport(_record))
    )

    agent = await llm._build_agent(model_name="claude-sonnet-4-6")
    result = await agent.run("hi")

    assert isinstance(agent.model, AnthropicModel)
    assert result.output == "anthropic reply"
    assert str(sent[0].url).startswith("https://api.anthropic.com/v1/messages")
    assert sent[0].headers["x-api-key"] == "byok-anthropic-key"
    assert "authorization" not in sent[0].headers
    assert hostile_env.requests == []


async def test_byok_routes_openai_and_anthropic_with_provider_specific_keys(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_OPENAI_API_KEY", "openai-key")
    monkeypatch.setenv("BYOK_ANTHROPIC_API_KEY", "anthropic-key")
    monkeypatch.delenv("BYOK_API_KEY", raising=False)
    _never_resolve_ollama_model(monkeypatch)

    openai_agent = await llm._build_agent(model_name="gpt-4o")
    anthropic_agent = await llm._build_agent(model_name="claude-sonnet-4-6")

    assert isinstance(openai_agent.model, OpenAIModel)
    assert openai_agent.model.client.api_key == "openai-key"
    assert str(openai_agent.model.client.base_url).rstrip("/") == "https://api.openai.com/v1"

    assert isinstance(anthropic_agent.model, AnthropicModel)
    assert anthropic_agent.model.client.api_key == "anthropic-key"
    assert str(anthropic_agent.model.client.base_url).rstrip("/") == "https://api.anthropic.com"


async def test_byok_defaults_to_anthropic_when_only_anthropic_key_is_set(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.delenv("BYOK_API_KEY", raising=False)
    monkeypatch.delenv("BYOK_OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("BYOK_ANTHROPIC_API_KEY", "anthropic-only-key")
    _never_resolve_ollama_model(monkeypatch)

    agent = await llm._build_agent()

    assert isinstance(agent.model, AnthropicModel)
    assert agent.model.model_name == llm.DEFAULT_ANTHROPIC_MODEL
    assert agent.model.client.api_key == "anthropic-only-key"


async def test_byok_anthropic_ignores_inherited_anthropic_api_key(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.delenv("BYOK_API_KEY", raising=False)
    monkeypatch.delenv("BYOK_ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "inherited-env-key")
    _never_resolve_ollama_model(monkeypatch)

    with pytest.raises(ValueError, match="anthropic"):
        await llm._build_agent(model_name="claude-sonnet-4-6")


async def test_models_endpoint_reflects_configured_byok_provider(client, monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.delenv("BYOK_API_KEY", raising=False)
    monkeypatch.delenv("BYOK_OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("BYOK_ANTHROPIC_API_KEY", "anthropic-only-key")

    ant_models = (await client.get("/models")).json()["models"]
    assert [(m["id"], m["provider"], m["default"]) for m in ant_models] == [
        ("claude-sonnet-4-6", "anthropic", True),
    ]

    monkeypatch.delenv("BYOK_ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("BYOK_OPENAI_API_KEY", "openai-only-key")

    oai_models = (await client.get("/models")).json()["models"]
    assert [(m["id"], m["provider"], m["default"]) for m in oai_models] == [
        ("gpt-4o-mini", "openai", True),
        ("gpt-4o", "openai", False),
    ]

    monkeypatch.setenv("BYOK_ANTHROPIC_API_KEY", "anthropic-key")

    both_models = (await client.get("/models")).json()["models"]
    assert [(m["id"], m["provider"], m["default"]) for m in both_models] == [
        ("gpt-4o-mini", "openai", True),
        ("gpt-4o", "openai", False),
        ("claude-sonnet-4-6", "anthropic", False),
    ]


async def test_byok_api_key_is_openai_only_and_refuses_anthropic_without_http(client, monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_API_KEY", "sk-openai-only")
    monkeypatch.delenv("BYOK_OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("BYOK_ANTHROPIC_API_KEY", raising=False)
    _never_resolve_ollama_model(monkeypatch)
    sent: list[httpx.Request] = []

    def _forbid_http(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        raise AssertionError(f"unexpected HTTP call to {request.url}")

    monkeypatch.setattr(
        llm, "cached_async_http_client", lambda provider: httpx.AsyncClient(transport=httpx.MockTransport(_forbid_http))
    )

    models = (await client.get("/models")).json()["models"]
    assert models
    assert all(m["provider"] != "anthropic" for m in models)
    assert [(m["id"], m["provider"], m["default"]) for m in models] == [
        ("gpt-4o-mini", "openai", True),
        ("gpt-4o", "openai", False),
    ]

    for model_name in ("claude-sonnet-4-6", "claude-3-5-sonnet"):
        with pytest.raises(ValueError, match="byok mode requires an API key for anthropic"):
            agent = await llm._build_agent(model_name=model_name)
            await agent.run("hi")
    assert sent == []


async def test_byok_unknown_model_name_routes_to_openai(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_API_KEY", "openai-key")
    monkeypatch.delenv("BYOK_OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("BYOK_ANTHROPIC_API_KEY", raising=False)
    _never_resolve_ollama_model(monkeypatch)

    agent = await llm._build_agent(model_name="custom-openai-compatible-model")

    assert isinstance(agent.model, OpenAIModel)
    assert agent.model.model_name == "custom-openai-compatible-model"
    assert agent.model.client.api_key == "openai-key"
    assert str(agent.model.client.base_url).rstrip("/") == "https://api.openai.com/v1"
