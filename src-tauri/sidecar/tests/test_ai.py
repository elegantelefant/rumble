# ABOUTME: Tests for stateless AI endpoints (clarify, translate, summarise, chat_title).
# ABOUTME: Validates request parsing, LLM dispatch, JSON response structure.

import asyncio
import json
from unittest.mock import patch

import pytest


def test_review_prompt_requests_overview_summary():
    from services import prompts

    assert '"summary"' in prompts.REVIEW
    assert "2-3 sentences" in prompts.REVIEW
    assert "document's purpose, parties, and principal risks" in prompts.REVIEW
    assert "rather than just a document heading" in prompts.REVIEW


async def test_review_job_completes_with_overview_prompt(client):
    from services import jobs

    response = await client.post("/review", json={
        "text": "Consulting agreement between Acme and Birch.",
    })
    assert response.status_code == 200
    job_id = response.json()["job_id"]
    await asyncio.wait_for(jobs._tasks[job_id], timeout=1)

    result = await client.get(f"/review/{job_id}/result")
    assert result.status_code == 200
    data = result.json()
    assert data["status"] == "completed"
    assert data["result"]["summary"]
    assert data["result"]["repaired"] is False


@pytest.mark.parametrize("summary", [
    (
        "This agreement governs consulting services between Acme and Birch. "
        "Its principal risks are uncapped liability and unclear payment deadlines."
    ),
    (
        "This agreement governs consulting services. "
        "Acme provides the services to Birch. "
        "Uncapped liability and unclear payment deadlines are the principal risks."
    ),
])
async def test_review_preserves_multi_sentence_summary(summary):
    from models.generated import ReviewRequest
    from routes.jobs import _run_review
    from services import llm, prompts

    async def fake_review(user_text, system_prompt):
        assert user_text == "Consulting agreement between Acme and Birch."
        assert system_prompt == prompts.REVIEW
        return json.dumps({
            "summary": summary,
            "issues": [{"kind": "risk", "message": "Uncapped liability"}],
        })

    # Restore the shared LLM mock before its fixture tears down.
    with patch.object(llm, "run_single_turn", new=fake_review):
        result = await _run_review(ReviewRequest(text="Consulting agreement between Acme and Birch."))

    assert result["summary"] == summary
    assert result["issues"][0]["message"] == "Uncapped liability"
    assert result["repaired"] is False


def test_invalid_model_output_is_not_logged(caplog):
    from pydantic import BaseModel, Field
    from routes.ai import _drop_invalid_optional_fields

    class ModelOutput(BaseModel):
        key_points: list[str] = Field(default_factory=list)

    private_text = "private-document-derived-model-output-104"
    output = {"key_points": ["valid point", {"document": private_text}]}
    with caplog.at_level("WARNING", logger="routes.ai"):
        _drop_invalid_optional_fields(ModelOutput, output)

    assert output == {"key_points": ["valid point"]}
    assert "Dropping invalid item 1 in ModelOutput.key_points" in caplog.text
    assert private_text not in caplog.text


async def test_clarify_returns_structured_response(client):
    resp = await client.post("/clarify", json={"ask": "what is consideration"})
    assert resp.status_code == 200
    data = resp.json()
    assert "clarified_ask" in data
    assert "Clarified:" in data["clarified_ask"]
    assert isinstance(data["questions"], list)


async def test_clarify_with_context(client):
    resp = await client.post("/clarify", json={
        "ask": "what is consideration",
        "context": {"jurisdiction": "SG"},
        "document_type": "contract",
    })
    assert resp.status_code == 200
    assert "clarified_ask" in resp.json()


async def test_clarify_empty_ask_rejected(client):
    resp = await client.post("/clarify", json={"ask": ""})
    assert resp.status_code == 422


async def test_chat_title_generate(client):
    resp = await client.post("/chat_title/generate", json={
        "messages": ["What is contract law?", "It is a body of law..."],
    })
    assert resp.status_code == 200
    assert resp.json()["title"] == "Generated Title"


async def test_chat_title_empty_messages_rejected(client):
    resp = await client.post("/chat_title/generate", json={"messages": []})
    assert resp.status_code == 422


async def test_translate_returns_translated_text(client):
    resp = await client.post("/translate", json={
        "text": "hello world",
        "target_lang": "es",
    })
    assert resp.status_code == 200
    data = resp.json()
    assert "translated_text" in data
    assert "Translated:" in data["translated_text"]


async def test_translate_missing_target_lang_rejected(client):
    resp = await client.post("/translate", json={"text": "hello"})
    assert resp.status_code == 422


async def test_translate_persists_completed_job_across_restart(client, tmp_data_dir):
    from models.generated import TranslateResponse
    from services import db

    resp = await client.post("/translate", json={
        "text": "Indemnity clause text",
        "target_lang": "es",
    })
    assert resp.status_code == 200
    body = resp.json()
    TranslateResponse(**body)

    jobs_resp = await client.get("/jobs", params={"type": "translate"})
    assert jobs_resp.status_code == 200
    listed = jobs_resp.json()["jobs"]
    assert len(listed) == 1
    entry = listed[0]
    assert entry["type"] == "translate"
    assert entry["status"] == "completed"
    assert entry["query"] == "Indemnity clause text"
    assert entry["started_at"] is not None
    assert entry["completed_at"] is not None
    assert entry["error"] is None

    stored = await db.get_job(entry["id"])
    assert json.loads(stored["request"])["target_lang"] == "es"

    # Simulate sidecar restart and confirm translation history + result survive.
    await db.close_db()
    await db.init_db(tmp_data_dir)

    reloaded = (await client.get("/jobs", params={"type": "translate"})).json()["jobs"]
    assert [j["id"] for j in reloaded] == [entry["id"]]
    assert reloaded[0]["query"] == "Indemnity clause text"
    assert reloaded[0]["status"] == "completed"

    result_resp = await client.get(f"/jobs/{entry['id']}/result")
    assert result_resp.status_code == 200
    assert result_resp.json() == {
        "id": entry["id"],
        "status": "completed",
        "result": {
            "translated_text": body["translated_text"],
            "target_lang": "es",
        },
    }


async def test_translate_persists_failed_job_on_llm_error(client):
    from unittest.mock import AsyncMock

    with patch("services.llm.run_single_turn", new=AsyncMock(side_effect=RuntimeError("provider down"))):
        resp = await client.post("/translate", json={"text": "Clause one", "target_lang": "fr"})
    assert resp.status_code == 502

    listed = (await client.get("/jobs", params={"type": "translate"})).json()["jobs"]
    assert len(listed) == 1
    assert listed[0]["status"] == "failed"
    assert listed[0]["query"] == "Clause one"
    assert "provider down" in listed[0]["error"]
    assert listed[0]["completed_at"] is not None

    result = (await client.get(f"/jobs/{listed[0]['id']}/result")).json()
    assert result["status"] == "failed"
    assert "provider down" in result["result"]["error"]


async def test_translate_persists_failed_job_on_unparseable_output(client):
    from unittest.mock import AsyncMock

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value='{"translated_text": "cut')):
        resp = await client.post("/translate", json={"text": "Clause two", "target_lang": "de"})
    assert resp.status_code == 502

    listed = (await client.get("/jobs", params={"type": "translate"})).json()["jobs"]
    assert len(listed) == 1
    assert listed[0]["status"] == "failed"
    assert "unparseable" in listed[0]["error"]


async def test_translate_invalid_target_lang_does_not_create_job(client):
    resp = await client.post("/translate", json={"text": "Hello", "target_lang": "es; DROP TABLE"})
    assert resp.status_code == 422
    assert (await client.get("/jobs", params={"type": "translate"})).json()["jobs"] == []


async def test_translate_passes_optional_model_to_llm(client):
    from unittest.mock import AsyncMock

    mock_turn = AsyncMock(return_value=json.dumps({"translated_text": "Hola"}))
    with patch("services.llm.run_single_turn", new=mock_turn):
        resp = await client.post("/translate", json={
            "text": "Hello",
            "target_lang": "es",
            "model": "claude-sonnet-4-6",
        })
        assert resp.status_code == 200
        assert mock_turn.call_args.kwargs["model_name"] == "claude-sonnet-4-6"

        mock_turn.reset_mock()
        resp_default = await client.post("/translate", json={
            "text": "Hello again",
            "target_lang": "es",
        })
        assert resp_default.status_code == 200
        assert mock_turn.call_args.kwargs.get("model_name") is None


async def test_summarise_document(client):
    resp = await client.post("/summarise/document", json={
        "text": "This agreement is entered into between Party A and Party B...",
    })
    assert resp.status_code == 200
    data = resp.json()
    assert "summary" in data
    assert isinstance(data.get("key_points"), list)


async def test_summarise_chat(client):
    resp = await client.post("/summarise/chat", json={
        "messages": [
            {"role": "user", "content": "What is tort law?"},
            {"role": "assistant", "content": "Tort law deals with civil wrongs."},
        ],
    })
    assert resp.status_code == 200
    data = resp.json()
    assert "summary" in data


async def test_summarise_search(client):
    resp = await client.post("/summarise/search", json={
        "query": "contract breach remedies",
        "results": [
            {"id": "doc-1", "title": "Breach of Contract Overview"},
            {"id": "doc-2", "title": "Remedies for Breach"},
        ],
    })
    assert resp.status_code == 200
    data = resp.json()
    assert "summary" in data
    assert isinstance(data.get("citations"), list)
