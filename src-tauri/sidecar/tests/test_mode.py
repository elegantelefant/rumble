# ABOUTME: Unit tests for services/mode.py — the single source of truth for operating mode.
# ABOUTME: Covers fail-closed defaults, loopback enforcement, and cloud-model name detection.
import pytest

from services import mode


def test_current_mode_byok_when_set(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    assert mode.current_mode() == "byok"


def test_current_mode_ollama_when_set(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "ollama")
    assert mode.current_mode() == "ollama"


def test_current_mode_missing_defaults_to_ollama(monkeypatch):
    monkeypatch.delenv("RUMBLE_BACKEND_MODE", raising=False)
    assert mode.current_mode() == "ollama"


def test_current_mode_unrecognised_defaults_to_ollama(monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "premium")
    assert mode.current_mode() == "ollama"


def test_current_mode_warns_once_for_repeated_unrecognised_value(monkeypatch, caplog):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "warn-once-probe")
    with caplog.at_level("WARNING", logger=mode.__name__):
        mode.current_mode()
        mode.current_mode()
    assert len(caplog.records) == 1


def test_ollama_api_base_defaults_to_ipv4_loopback(monkeypatch):
    monkeypatch.delenv("OLLAMA_BASE_URL", raising=False)
    assert mode.ollama_api_base() == "http://127.0.0.1:11434"
    assert mode.ollama_openai_base_url() == "http://127.0.0.1:11434/v1"


def test_ollama_api_base_accepts_loopback(monkeypatch):
    monkeypatch.setenv("OLLAMA_BASE_URL", "http://127.0.0.1:11434")
    assert mode.ollama_api_base() == "http://127.0.0.1:11434"


def test_ollama_api_base_rejects_non_loopback(monkeypatch):
    monkeypatch.setenv("OLLAMA_BASE_URL", "http://example.com:11434")
    with pytest.raises(ValueError):
        mode.ollama_api_base()


def test_ollama_openai_base_url_adds_v1_suffix(monkeypatch):
    monkeypatch.setenv("OLLAMA_BASE_URL", "http://localhost:11434")
    assert mode.ollama_openai_base_url() == "http://localhost:11434/v1"


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:11434",
        "http://localhost:11434",
        "http://[::1]:11434",
    ],
)
def test_ollama_api_base_accepts_loopback_forms(monkeypatch, url):
    monkeypatch.setenv("OLLAMA_BASE_URL", url)
    assert mode.ollama_api_base() == url


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost.evil.com:11434",  # a naive prefix/substring check would wrongly accept this
        "http://127.0.0.1.evil.com:11434",  # same, via the IP form
        "http://0.0.0.0:11434",  # binds all interfaces, not loopback
        "http://192.168.1.5:11434",  # LAN, not local
    ],
)
def test_ollama_api_base_refuses_lookalike_hosts(monkeypatch, url):
    monkeypatch.setenv("OLLAMA_BASE_URL", url)
    with pytest.raises(ValueError):
        mode.ollama_api_base()


@pytest.mark.parametrize(
    "name",
    ["qwen3.5:cloud", "gemma3-cloud", "gpt-oss:120b-cloud", "deepseek-v3.1:671b-cloud", "x:120b-CLOUD", "qwen3.5:cloud "],
)
def test_is_cloud_model_true(name):
    assert mode.is_cloud_model(name)


@pytest.mark.parametrize("name", ["llama3.2", "qwen3.5:latest", "llama3.2:latest"])
def test_is_cloud_model_false(name):
    assert not mode.is_cloud_model(name)


def test_recommended_ollama_models_manifest():
    assert mode.DEFAULT_OLLAMA_MODEL == "qwen3:8b"
    recommended = mode.recommended_ollama_models()
    ids = [m["id"] for m in recommended]
    assert ids == ["qwen3:8b", "gemma3:12b", "gpt-oss:20b", "qwen3:32b"]
    starter = recommended[0]
    assert starter["default"] is True
    assert starter["tier"] == "16 GB"
    assert starter["pull_command"] == "ollama pull qwen3:8b"
    tiers = {m["id"]: m["tier"] for m in recommended}
    assert tiers["gemma3:12b"] == "16-24 GB"
    assert tiers["gpt-oss:20b"] == "32 GB+"
    assert tiers["qwen3:32b"] == "32 GB+"
    # Returns fresh copies so callers cannot mutate the module constant.
    recommended[0]["id"] = "mutated"
    assert mode.RECOMMENDED_OLLAMA_MODELS[0]["id"] == "qwen3:8b"


@pytest.mark.parametrize(
    "name",
    [
        "nomic-embed-text",
        "nomic-embed-text:latest",
        "mxbai-embed-large:latest",
        "bge-m3",
        "bge-m3:567m",
        "all-minilm:l6-v2",
        "snowflake-arctic-embed:335m",
        "snowflake-arctic-embed2:latest",
        "embeddinggemma:300m",
        "org/custom-embed:v1",
    ],
)
def test_is_embedding_model_true(name):
    assert mode.is_embedding_model(name)


@pytest.mark.parametrize(
    "name",
    ["qwen3:8b", "gemma3:12b", "gpt-oss:20b", "qwen3:32b", "llama3.2:latest", "mistral:7b"],
)
def test_is_embedding_model_false(name):
    assert not mode.is_embedding_model(name)


@pytest.mark.parametrize(
    "tag",
    [
        {"name": "my-vectors:latest", "details": {"family": "nomic-bert"}},
        {"name": "custom-model:latest", "details": {"families": ["bert"]}},
        {"name": "custom-model:latest", "details": {"family": "text-embed"}},
    ],
)
def test_is_embedding_tag_detects_architecture_family(tag):
    assert mode.is_embedding_tag(tag)


def test_local_model_names_filters_cloud_and_embedding():
    tags = [
        {"name": "nomic-embed-text:latest"},
        {"name": "bge-m3:latest"},
        {"name": "qwen3.5:cloud"},
        {"name": "custom-vec:latest", "details": {"family": "nomic-bert"}},
        {"name": "qwen3:8b"},
        {"name": "llama3.2:latest"},
    ]
    assert mode.local_model_names(tags) == ["qwen3:8b", "llama3.2:latest"]


def test_resolve_default_prefers_qwen3_8b_and_falls_back_to_first_chat_model(monkeypatch):
    monkeypatch.delenv("OLLAMA_DEFAULT_MODEL", raising=False)
    assert mode.resolve_default([{"name": "llama3.2:latest"}, {"name": "qwen3:8b"}]) == "qwen3:8b"
    assert (
        mode.resolve_default([{"name": "nomic-embed-text:latest"}, {"name": "llama3.2:latest"}])
        == "llama3.2:latest"
    )


def test_resolve_default_raises_no_local_model_when_only_embeddings_installed(monkeypatch):
    monkeypatch.delenv("OLLAMA_DEFAULT_MODEL", raising=False)
    with pytest.raises(mode.NoLocalModel, match="embedding"):
        mode.resolve_default([{"name": "nomic-embed-text:latest"}, {"name": "bge-m3:latest"}])


def test_local_model_refuses_embedding_by_name_or_metadata():
    with pytest.raises(ValueError, match="embedding"):
        mode.local_model("nomic-embed-text:latest", [{"name": "nomic-embed-text:latest"}])
    with pytest.raises(ValueError, match="embedding"):
        mode.local_model(
            "custom-vec:latest",
            [{"name": "custom-vec:latest", "details": {"family": "nomic-bert"}}],
        )


@pytest.mark.parametrize(
    "tags",
    [
        [{"name": "qwen3:8b"}],
        [{"name": "gemma3:12b"}],
        [{"name": "gpt-oss:20b"}],
        [{"name": "qwen3:32b"}],
        [{"name": "qwen3:8b-q4_K_M"}],
        [{"name": "qwen2.5:7b"}],
        [{"name": "qwen2.5:14b"}],
        [{"name": "gemma4:12b"}],
        [{"name": "llama3.3:70b"}],
        [{"name": "deepseek-r1:8b"}],
        [{"name": "mistral:7b"}],
        [{"name": "mistral:latest"}],
        [{"name": "gemma3:latest", "details": {"parameter_size": "12.2B"}}],
        [{"name": "llama3.2:latest"}, {"name": "qwen3:8b"}],
    ],
)
def test_compute_model_advisory_none_for_recommended_or_strong_models(tags):
    advisory = mode.compute_model_advisory(tags)
    assert advisory == {"kind": "none", "message": "", "pull_command": ""}


@pytest.mark.parametrize(
    "tags",
    [
        [{"name": "llama3.2:latest"}],
        [{"name": "llama3.2:3b"}],
        [{"name": "phi3:mini"}],
        [{"name": "tinyllama:latest"}],
        [{"name": "qwen3:4b"}],
        [{"name": "qwen3:1.7b"}],
        [{"name": "gemma3:4b"}],
        [{"name": "gemma3:latest"}],
        [{"name": "deepseek-r1:1.5b"}],
        [{"name": "nomic-embed-text:latest"}, {"name": "llama3.2:latest"}],
    ],
)
def test_compute_model_advisory_outdated_or_small(tags):
    advisory = mode.compute_model_advisory(tags)
    assert advisory["kind"] == "outdated_or_small"
    assert advisory["pull_command"] == "ollama pull qwen3:8b"
    assert advisory["message"]
    assert "\u2014" not in advisory["message"]


def test_compute_model_advisory_embedding_only():
    advisory = mode.compute_model_advisory([{"name": "nomic-embed-text:latest"}, {"name": "bge-m3:latest"}])
    assert advisory["kind"] == "embedding_only"
    assert advisory["pull_command"] == "ollama pull qwen3:8b"
    assert "embedding" in advisory["message"].lower()
    assert "\u2014" not in advisory["message"]


def test_compute_model_advisory_empty_or_cloud_only():
    assert mode.compute_model_advisory([])["kind"] == "none"
    assert mode.compute_model_advisory([{"name": "qwen3.5:cloud"}])["kind"] == "none"
