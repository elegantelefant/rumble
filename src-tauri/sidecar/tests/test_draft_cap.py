# ABOUTME: Real LLM calls against fake Ollama pin the local draft output cap.
# ABOUTME: Covers request bodies, terminal job states, no retry and content-free telemetry.

import asyncio
from copy import deepcopy

import pytest
from services import jobs, llm, prompts

from tests.conftest import CHAT_COMPLETION

ERROR = "This draft ran too long and was stopped. Try again, or choose another model in Settings."


@pytest.fixture(autouse=True)
def mock_llm(monkeypatch, fake_ollama):
    """Override the shared mock so these tests exercise the real LLM service."""
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "ollama")
    monkeypatch.setenv("OLLAMA_DEFAULT_MODEL", "llama3.2:latest")
    fake_ollama.set_tags("llama3.2:latest")


def completions(server):
    return [r["body"] for r in server.requests if r["path"] == "/v1/chat/completions"]


async def draft_result(client, **kwargs):
    response = await client.post("/draft", json={"prompt": "Private draft request", **kwargs})
    assert response.status_code == 200
    job_id = response.json()["job_id"]
    await asyncio.wait_for(jobs._tasks[job_id], timeout=5)
    response = await client.get(f"/draft/{job_id}/result")
    assert response.status_code == 200
    return response.json()


async def test_ollama_draft_body_has_cap_and_stop_completes(client, fake_ollama):
    result = await draft_result(client)
    assert result["status"] == "completed"
    assert result["result"]["draft"] == "local reply"
    bodies = completions(fake_ollama)
    assert len(bodies) == 1
    assert bodies[0]["max_tokens"] == 2048
    assert "max_completion_tokens" not in bodies[0]


async def test_byok_draft_has_no_cap(client, fake_ollama, monkeypatch):
    monkeypatch.setenv("RUMBLE_BACKEND_MODE", "byok")
    monkeypatch.setenv("BYOK_API_KEY", "synthetic-test-key")
    monkeypatch.setattr(llm, "OPENAI_API_BASE_URL", f"{fake_ollama.url}/v1")
    result = await draft_result(client)
    assert result["status"] == "completed"
    bodies = completions(fake_ollama)
    assert len(bodies) == 1
    assert "max_tokens" not in bodies[0]
    assert "max_completion_tokens" not in bodies[0]


async def test_length_fails_once_with_approved_error_and_safe_warning(client, fake_ollama, caplog):
    response = deepcopy(CHAT_COMPLETION)
    response["choices"][0]["finish_reason"] = "length"
    response["choices"][0]["message"]["content"] = "Private truncated draft"
    fake_ollama.responses["/v1/chat/completions"] = response
    result = await draft_result(client, fields=[{"key": "name", "label": "Name", "value": "Private name"}])
    assert result["status"] == "failed"
    assert result["result"] == {"error": ERROR}
    assert len(completions(fake_ollama)) == 1
    warnings = [r for r in caplog.records if r.name == "services.llm" and r.levelname == "WARNING"]
    assert len(warnings) == 1
    assert "llama3.2:latest" in warnings[0].getMessage()
    assert "2048" in warnings[0].getMessage()
    assert warnings[0].exc_info is None
    assert "Private" not in caplog.text


async def test_other_single_turn_calls_have_no_cap(fake_ollama):
    assert await llm.run_single_turn("Private review", prompts.REVIEW) == "local reply"
    body = completions(fake_ollama)[0]
    assert "max_tokens" not in body
    assert "max_completion_tokens" not in body
