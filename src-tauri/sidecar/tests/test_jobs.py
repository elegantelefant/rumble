# ABOUTME: Tests for async job endpoints — draft, review, research.
# ABOUTME: Validates job creation, polling, completion, and error handling.

import asyncio
import json

import pytest
from routes.jobs import _normalise_issue_kind

# --- Draft ---

async def test_log_holds_no_document_text(client, caplog):
    from unittest.mock import AsyncMock, patch

    from services import jobs

    document_text = "Confidential acquisition price: 127 million dollars."
    provider = AsyncMock(side_effect=ValueError(f"Provider rejected input: {document_text}"))
    with (
        patch("services.llm.run_single_turn", new=provider),
        caplog.at_level("ERROR", logger="services.jobs"),
    ):
        response = await client.post("/draft", json={"prompt": document_text})
        assert response.status_code == 200
        job_id = response.json()["job_id"]
        await asyncio.wait_for(jobs._tasks[job_id], timeout=1)
        result = await client.get(f"/draft/{job_id}/result")

    assert result.json()["status"] == "failed"
    assert provider.call_args.args[0] == document_text
    records = [record for record in caplog.records if record.name == "services.jobs"]
    assert len(records) == 1
    record = records[0]
    assert record.levelname == "ERROR"
    assert "ValueError" in record.getMessage()
    assert job_id in record.getMessage()
    assert record.exc_info is None
    assert record.stack_info is None
    assert all(document_text not in record.getMessage() for record in caplog.records)
    assert document_text not in caplog.text


async def test_draft_creates_job(client):
    resp = await client.post("/draft", json={"prompt": "NDA between two parties"})
    assert resp.status_code == 200
    data = resp.json()
    assert "job_id" in data
    assert data["status"] == "queued"
    assert "/draft/" in data["poll_url"]
    assert "/result" in data["poll_url"]


async def test_draft_completes(client):
    resp = await client.post("/draft", json={"prompt": "NDA between two parties"})
    job_id = resp.json()["job_id"]
    # Let the background task complete
    await asyncio.sleep(0.1)
    result = await client.get(f"/draft/{job_id}/result")
    assert result.status_code == 200
    data = result.json()
    assert data["status"] == "completed"
    assert data["result"] is not None
    assert "draft" in data["result"] or "Draft" in json.dumps(data["result"])


async def test_draft_nonexistent_job(client):
    resp = await client.get("/draft/no-such-id/result")
    assert resp.status_code == 404


async def test_draft_retry_logs_the_missing_fields_key_not_its_value(client, caplog):
    """A retry's log line names which field was missing by key, never by
    value (#46) -- a value is the user's own document content."""
    from unittest.mock import AsyncMock, patch

    import routes.jobs as jobs_module

    first_attempt = "A draft that never mentions the employee by name."
    second_attempt = "A complete draft naming Tester as the employee."

    with (
        patch("services.llm.run_single_turn", new=AsyncMock(side_effect=[first_attempt, second_attempt])),
        caplog.at_level("WARNING", logger=jobs_module.__name__),
    ):
        resp = await client.post("/draft", json={
            "prompt": "Draft an agreement",
            "fields": [{"key": "employeeName", "label": "Employee Name", "value": "Tester"}],
        })
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/draft/{job_id}/result")

    assert result.json()["result"]["draft"] == second_attempt
    retry_logs = [r.message for r in caplog.records if "Draft retry" in r.message]
    assert len(retry_logs) == 1
    assert "employeeName" in retry_logs[0]
    assert "Tester" not in retry_logs[0]


async def test_draft_strips_markdown_from_the_final_draft(client):
    """The model sometimes wraps clause headings in markdown; the /draft
    route's own response must come back with it stripped (#46), not just
    the substitution helper in isolation."""
    from unittest.mock import AsyncMock, patch

    raw = "# SERVICE AGREEMENT\n\n**1. TERM**\nThis agreement begins on the Start Date."

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        resp = await client.post("/draft", json={"prompt": "Draft an agreement"})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/draft/{job_id}/result")

    draft = result.json()["result"]["draft"]
    assert draft == "SERVICE AGREEMENT\n\n1. TERM\nThis agreement begins on the Start Date."


async def test_draft_warns_about_an_unresolvable_bracket(client):
    """An unresolved placeholder the model invents itself -- not tied to any
    known field, e.g. its own "[YEARS NOT PROVIDED]" -- still needs to reach
    the user. "Draft prepared" over a draft with a stray bracket in it is
    dishonest (#46 review, Ask 1); DocumentDraftView.vue already renders
    warnings, so the route just needs to populate it."""
    from unittest.mock import AsyncMock, patch

    raw = "This Agreement is entered into on September 19, [YEARS NOT PROVIDED]."

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        resp = await client.post("/draft", json={"prompt": "Draft an agreement"})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/draft/{job_id}/result")

    warnings = result.json()["result"]["warnings"]
    assert warnings != []
    assert any("unresolved placeholder" in w for w in warnings)


async def test_draft_warns_with_the_missing_fields_label_not_its_key(client):
    """A still-missing field is named by its label in the warning, not its
    programmatic key -- "employeeName" means nothing to a lawyer, "Employee
    Name" does (#46 review, Ask 1)."""
    from unittest.mock import AsyncMock, patch

    raw = "A draft that never mentions the employee by name."

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        resp = await client.post("/draft", json={
            "prompt": "Draft an agreement",
            "fields": [{"key": "employeeName", "label": "Employee Name", "value": "Tester"}],
        })
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/draft/{job_id}/result")

    warnings = result.json()["result"]["warnings"]
    assert any("Employee Name" in w for w in warnings)
    assert not any("employeeName" in w for w in warnings)


async def test_draft_keeps_whichever_attempt_has_fewer_missing_fields(client):
    """The retry regenerates the whole draft -- it isn't automatically
    better just because it ran second. Keep whichever attempt actually left
    fewer fields missing (#46 review, Ask 2), not attempt 2 unconditionally."""
    from unittest.mock import AsyncMock, patch

    first_attempt = "A draft naming Tester as the employee, with no mention of the role."
    second_attempt = "A draft that names neither the employee nor the role."

    with patch("services.llm.run_single_turn", new=AsyncMock(side_effect=[first_attempt, second_attempt])):
        resp = await client.post("/draft", json={
            "prompt": "Draft an agreement",
            "fields": [
                {"key": "employeeName", "label": "Employee Name", "value": "Tester"},
                {"key": "position", "label": "Position", "value": "Engineer"},
            ],
        })
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/draft/{job_id}/result")

    # First attempt has 1 missing field (position); the retry has 2
    # (employeeName, position). The first attempt must survive.
    assert result.json()["result"]["draft"] == first_attempt


async def test_draft_fails_the_job_when_the_final_draft_is_blank(client):
    """A blank raw used to complete the job with {"draft": ""} -- an info
    toast instead of the error path, and without fields there was no retry
    to recover it. Blank output must fail the job like any other drafting
    failure (#46 review, Ask 4)."""
    from unittest.mock import AsyncMock, patch

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value="   ")):
        resp = await client.post("/draft", json={"prompt": "Draft an agreement"})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/draft/{job_id}/result")

    data = result.json()
    assert data["status"] == "failed"
    assert "no content" in data["result"]["error"].lower()


# --- Review ---

async def test_review_creates_job(client):
    resp = await client.post("/review", json={"text": "This agreement shall be governed by..."})
    assert resp.status_code == 200
    data = resp.json()
    assert "job_id" in data
    assert data["status"] == "queued"


async def test_review_completes(client):
    resp = await client.post("/review", json={
        "text": "This agreement shall be governed by the laws of Singapore.",
        "instructions": "Check for ambiguities",
    })
    job_id = resp.json()["job_id"]
    await asyncio.sleep(0.1)
    result = await client.get(f"/review/{job_id}/result")
    assert result.status_code == 200
    data = result.json()
    assert data["status"] == "completed"
    assert data["result"] is not None


@pytest.mark.parametrize(
    "raw,error",
    [
        ('[]', "validation failed: expected a JSON object"),
        ('{"issues": []}', "summary"),
    ],
)
async def test_review_invalid_shape_fails_before_storage(client, raw, error):
    from unittest.mock import AsyncMock, patch

    from services import db, jobs

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        response = await client.post("/review", json={"text": "Some contract text."})
        job_id = response.json()["job_id"]
        await asyncio.wait_for(jobs._tasks[job_id], timeout=1)

    stored = await db.get_job(job_id)
    assert stored["status"] == "failed"
    assert stored["result"] is None
    assert error in stored["error"]
    for _ in range(2):
        result = await client.get(f"/review/{job_id}/result")
        assert result.status_code == 200
        assert result.json()["status"] == "failed"
        assert error in result.json()["result"]["error"]


async def test_review_stores_normalised_validated_result(client):
    from unittest.mock import AsyncMock, patch

    from services import db, jobs

    raw = json.dumps({
        "summary": "One risk found.",
        "issues": [{"kind": "RISKS", "message": "Uncapped liability.", "severity": "High"}],
    })
    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        response = await client.post("/review", json={"text": "Some contract text."})
        job_id = response.json()["job_id"]
        await asyncio.wait_for(jobs._tasks[job_id], timeout=1)

    stored = await db.get_job(job_id)
    assert stored["status"] == "completed"
    payload = json.loads(stored["result"])
    assert payload["issues"][0]["kind"] == "risk"
    assert "severity" not in payload["issues"][0]
    assert payload["repaired"] is False
    result = await client.get(f"/review/{job_id}/result")
    assert result.status_code == 200
    assert result.json()["result"] == payload


async def test_draft_missing_required_field_fails_before_storage(client):
    from unittest.mock import patch

    from routes.jobs import _safe_construct
    from services import db, jobs

    def missing_draft(model, data):
        # Drafts are assembled from prose, so inject a missing required key
        # at the construction boundary rather than returning JSON from the LLM.
        data = dict(data)
        data.pop("draft")
        return _safe_construct(model, data)

    with patch("routes.jobs._safe_construct", side_effect=missing_draft):
        response = await client.post("/draft", json={"prompt": "Draft an agreement"})
        job_id = response.json()["job_id"]
        await asyncio.wait_for(jobs._tasks[job_id], timeout=1)

    stored = await db.get_job(job_id)
    assert stored["status"] == "failed"
    assert stored["result"] is None
    assert "draft" in stored["error"]
    assert "Field required" in stored["error"]
    result = await client.get(f"/draft/{job_id}/result")
    assert result.status_code == 200
    assert result.json()["status"] == "failed"
    assert "Field required" in result.json()["result"]["error"]


# --- Review issue kind normalisation (#49) ---

@pytest.mark.parametrize(
    "raw,expected",
    [
        # Real values from the #49 review baseline (.scratch/49-review-baseline):
        ("risk|ambiguity", "risk"),
        ("risk|ambiguity|missing|style|other", "risk"),
        ("style|other", "style"),
        ("risks", "risk"),
        ("rhetorical error", "rhetorical error"),  # no "|", stripping "s" doesn't help -- left for validation
        # Already-valid values pass through unchanged.
        ("risk", "risk"),
        ("other", "other"),
        # Stray case and spacing (Ask 1, #91 review):
        (" Risk ", "risk"),
        ("RISKS", "risk"),
        ("risk | ambiguity", "risk"),
    ],
)
def test_normalise_issue_kind_baseline_values(raw, expected):
    assert _normalise_issue_kind(raw) == expected


def test_normalise_issue_kind_leaves_a_non_string_alone():
    assert _normalise_issue_kind(None) is None


async def test_review_result_returns_the_validated_payload_not_the_raw_one(client):
    """get_review_result used to call _safe_construct only to discard its
    result (#49) -- an off-contract key on an issue shipped to the client
    unchanged. It must not survive now that the endpoint matches
    get_draft_result's pattern."""
    from unittest.mock import AsyncMock, patch

    raw = json.dumps({
        "summary": "One risk found.",
        "issues": [
            {"kind": "risk", "message": "Liability is uncapped.", "severity": "High"},
        ],
    })

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/review/{job_id}/result")

    issue = result.json()["result"]["issues"][0]
    assert "severity" not in issue
    assert issue["kind"] == "risk"
    assert issue["message"] == "Liability is uncapped."


async def test_review_result_normalises_a_pipe_joined_kind_through_the_real_route(client):
    from unittest.mock import AsyncMock, patch

    raw = json.dumps({
        "summary": "Mixed signals.",
        "issues": [{"kind": "risk|ambiguity|missing|style|other", "message": "Several things at once."}],
    })

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=raw)):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/review/{job_id}/result")

    assert result.json()["result"]["issues"][0]["kind"] == "risk"


# --- Review retry-on-unrepairable-failure (#90) ---

async def test_review_retries_once_when_still_unparseable_after_repair(client, caplog):
    """_parse_llm_json already tries a repair pass; this covers what happens
    when even that fails -- a real, genuinely garbled fixture from
    .scratch/90-parse-experiments/ for the first attempt, a clean response
    for the regenerated second."""
    from pathlib import Path
    from unittest.mock import AsyncMock, patch

    import routes.jobs as jobs_module

    unrepairable = (Path(__file__).parent / "fixtures" / "review-parse-unrepairable.txt").read_text()
    second_attempt = '{"summary": "Recovered on retry.", "issues": []}'

    with (
        patch("services.llm.run_single_turn", new=AsyncMock(side_effect=[unrepairable, second_attempt])),
        caplog.at_level("WARNING", logger=jobs_module.__name__),
    ):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/review/{job_id}/result")

    assert result.json()["result"]["summary"] == "Recovered on retry."
    # The second attempt parsed cleanly with plain json.loads -- no repair
    # fired for the result actually returned.
    assert result.json()["result"]["repaired"] is False
    retry_logs = [r.message for r in caplog.records if "Review retry" in r.message]
    assert len(retry_logs) == 1


async def test_review_retries_on_truncated_output_too(client, caplog):
    """Truncated output (no closing brace/bracket) takes the same retry path
    as genuinely garbled output -- repair is skipped outright, not attempted
    and failed."""
    from pathlib import Path
    from unittest.mock import AsyncMock, patch

    import routes.jobs as jobs_module

    truncated = (Path(__file__).parent / "fixtures" / "review-parse-truncated.txt").read_text()
    second_attempt = '{"summary": "Recovered on retry.", "issues": []}'

    with (
        patch("services.llm.run_single_turn", new=AsyncMock(side_effect=[truncated, second_attempt])),
        caplog.at_level("WARNING", logger=jobs_module.__name__),
    ):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/review/{job_id}/result")

    assert result.json()["result"]["summary"] == "Recovered on retry."
    retry_logs = [r.message for r in caplog.records if "Review retry" in r.message]
    assert len(retry_logs) == 1
    # Truncation must skip repair outright -- it never even attempts it.
    assert not any("Repaired malformed LLM JSON" in r.message for r in caplog.records)


async def test_review_does_not_retry_when_repair_alone_fixes_it(client):
    """A repairable failure (trailing comma, real fixture) should never reach
    the retry path -- only one model call should happen."""
    from pathlib import Path
    from unittest.mock import AsyncMock, patch

    repairable = (Path(__file__).parent / "fixtures" / "review-parse-trailing-comma.txt").read_text()
    mock_llm = AsyncMock(return_value=repairable)

    with patch("services.llm.run_single_turn", new=mock_llm):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/review/{job_id}/result")

    assert result.json()["status"] == "completed"
    assert mock_llm.call_count == 1
    # rumble#90 Ask 2: the result says it was repaired, rather than looking
    # indistinguishable from a clean generation.
    assert result.json()["result"]["repaired"] is True


async def test_review_fails_after_retry_also_unparseable(client):
    """Two garbled attempts in a row still end the job as failed -- the
    retry is a single extra try, not a loop."""
    from pathlib import Path
    from unittest.mock import AsyncMock, patch

    unrepairable = (Path(__file__).parent / "fixtures" / "review-parse-unrepairable.txt").read_text()

    with patch("services.llm.run_single_turn", new=AsyncMock(return_value=unrepairable)):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.1)
        result = await client.get(f"/review/{job_id}/result")

    assert result.json()["status"] == "failed"


# --- Research ---

async def test_research_creates_job(client):
    resp = await client.post("/research", json={"question": "What are the elements of negligence?"})
    assert resp.status_code == 200
    data = resp.json()
    assert "report_id" in data
    assert data["status"] == "queued"


async def test_research_status(client):
    resp = await client.post("/research", json={"question": "What are the elements of negligence?"})
    report_id = resp.json()["report_id"]
    await asyncio.sleep(0.1)
    status = await client.get(f"/research/{report_id}")
    assert status.status_code == 200
    data = status.json()
    assert data["id"] == report_id
    assert data["status"] in ("queued", "running", "completed")


async def test_research_result(client):
    resp = await client.post("/research", json={"question": "What are the elements of negligence?"})
    report_id = resp.json()["report_id"]
    await asyncio.sleep(0.1)
    result = await client.get(f"/research/{report_id}/result")
    assert result.status_code == 200
    data = result.json()
    assert data["report_id"] == report_id


async def test_research_nonexistent_job(client):
    resp = await client.get("/research/no-such-id")
    assert resp.status_code == 404


async def test_job_task_tracked_in_tasks_dict(client):
    """Background tasks are stored in _tasks dict for lifecycle tracking."""
    from services.jobs import _tasks

    resp = await client.post("/draft", json={"prompt": "NDA"})
    job_id = resp.json()["job_id"]
    # Task should be tracked (may already be done, but was tracked)
    await asyncio.sleep(0.2)
    # After completion, done-callback should have cleaned up
    assert job_id not in _tasks


async def test_research_result_preserves_sources(client):
    """Research sources from LLM response should appear in the result."""
    resp = await client.post("/research", json={"question": "What are torts?"})
    report_id = resp.json()["report_id"]
    await asyncio.sleep(0.2)
    result = await client.get(f"/research/{report_id}/result")
    data = result.json()
    assert "sources" in data


# --- Failed jobs ---

async def test_failed_draft_returns_error_in_result(client):
    """A draft job that fails should have status=failed and error in result."""
    from unittest.mock import AsyncMock, patch

    async def _boom(*args, **kwargs):
        raise RuntimeError("Ollama unreachable")

    with patch("services.llm.run_single_turn", new=AsyncMock(side_effect=_boom)):
        resp = await client.post("/draft", json={"prompt": "NDA"})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.2)
        result = await client.get(f"/draft/{job_id}/result")

    assert result.status_code == 200
    data = result.json()
    assert data["status"] == "failed"
    assert data["result"] is not None
    assert "Ollama unreachable" in data["result"]["error"]


async def test_failed_research_returns_error_in_result(client):
    """A research job that fails should have status=failed and error in result."""
    from unittest.mock import AsyncMock, patch

    async def _boom(*args, **kwargs):
        raise RuntimeError("model not found")

    with patch("services.llm.run_single_turn", new=AsyncMock(side_effect=_boom)):
        resp = await client.post("/research", json={"question": "What is tort?"})
        report_id = resp.json()["report_id"]
        await asyncio.sleep(0.2)
        result = await client.get(f"/research/{report_id}/result")

    assert result.status_code == 200
    data = result.json()
    assert data["status"] == "failed"
    assert data["result"] is not None
    assert "model not found" in data["result"]


async def test_failed_review_returns_error_in_result(client):
    """A review job that fails should have status=failed and error in result."""
    from unittest.mock import AsyncMock, patch

    async def _boom(*args, **kwargs):
        raise ValueError("LLM returned unparseable output")

    with patch("services.llm.run_single_turn", new=AsyncMock(side_effect=_boom)):
        resp = await client.post("/review", json={"text": "Some contract text."})
        job_id = resp.json()["job_id"]
        await asyncio.sleep(0.2)
        result = await client.get(f"/review/{job_id}/result")

    assert result.status_code == 200
    data = result.json()
    assert data["status"] == "failed"
    assert data["result"] is not None
    assert "unparseable" in data["result"]["error"]


async def test_failed_research_status_includes_error(client):
    """The research status endpoint should include the error field for failed jobs."""
    from unittest.mock import AsyncMock, patch

    async def _boom(*args, **kwargs):
        raise RuntimeError("connection refused")

    with patch("services.llm.run_single_turn", new=AsyncMock(side_effect=_boom)):
        resp = await client.post("/research", json={"question": "What is negligence?"})
        report_id = resp.json()["report_id"]
        await asyncio.sleep(0.2)
        status = await client.get(f"/research/{report_id}")

    assert status.status_code == 200
    data = status.json()
    assert data["status"] == "failed"
    assert "connection refused" in data["error"]


@pytest.mark.parametrize("started", [False, True])
async def test_cancel_marks_the_job_cancelled_and_frees_its_task(client, started):
    from services import db, jobs

    entered = asyncio.Event()
    stopped = asyncio.Event()

    async def blocked_work():
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    job = await db.create_job("draft", "{}")
    await jobs.start_job(job["id"], blocked_work())
    task = jobs._tasks[job["id"]]
    try:
        if started:
            await asyncio.wait_for(entered.wait(), timeout=1)
        else:
            # Exercise cancellation before the runner gets its first turn.
            await jobs.cancel_job(job["id"])
        response = await client.post(f"/jobs/{job['id']}/cancel")
        assert response.status_code == 200
        assert response.json()["status"] == "failed"
        assert response.json()["result"] == {"error": "cancelled"}
        stored = await db.get_job(job["id"])
        assert stored["error"] == "cancelled"
        assert task.done()
        assert job["id"] not in jobs._tasks
        if started:
            assert stopped.is_set()
        # Retrying cancellation must preserve the terminal result.
        again = await client.post(f"/jobs/{job['id']}/cancel")
        assert again.json() == response.json()
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_cancel_nonexistent_job(client):
    response = await client.post("/jobs/no-such-id/cancel")
    assert response.status_code == 404


async def test_cancel_leaves_a_completed_job_unchanged(client):
    from services import db

    job = await db.create_job("draft", "{}")
    await db.set_job_result(job["id"], result='{"draft": "Finished."}')
    response = await client.post(f"/jobs/{job['id']}/cancel")
    assert response.status_code == 200
    assert response.json()["status"] == "completed"
    assert response.json()["result"] == {"draft": "Finished."}


# --- History (GET /jobs) ---

async def _job_at(job_type: str, request: dict, created_at: str) -> str:
    from services import db

    job = await db.create_job(job_type, json.dumps(request))
    await db._get_db().execute("UPDATE jobs SET created_at = ? WHERE id = ?", (created_at, job["id"]))
    await db._get_db().commit()
    return job["id"]


def _days_ago(days: float) -> str:
    from datetime import UTC, datetime, timedelta

    return (datetime.now(UTC) - timedelta(days=days)).isoformat()


async def test_list_jobs_returns_only_the_requested_type_newest_first_with_the_users_words(client):
    older = await _job_at("research", {"question": "Limitation period for contract claims?"}, _days_ago(2))
    newer = await _job_at("research", {"question": "Is a click-wrap NDA enforceable?"}, _days_ago(1))
    await _job_at("draft", {"prompt": "Draft an NDA"}, _days_ago(1))

    resp = await client.get("/jobs", params={"type": "research"})

    assert resp.status_code == 200
    assert [(j["id"], j["query"]) for j in resp.json()["jobs"]] == [
        (newer, "Is a click-wrap NDA enforceable?"),
        (older, "Limitation period for contract claims?"),
    ]


async def test_list_jobs_leaves_out_jobs_past_the_retention_window(client):
    kept = await _job_at("draft", {"prompt": "Recent draft"}, _days_ago(29))
    await _job_at("draft", {"prompt": "Expired draft"}, _days_ago(31))

    resp = await client.get("/jobs", params={"type": "draft"})

    assert [j["id"] for j in resp.json()["jobs"]] == [kept]


async def test_list_jobs_filters_by_status(client):
    from services import db

    done = await _job_at("draft", {"prompt": "Finished draft"}, _days_ago(1))
    await db.set_job_result(done, result=json.dumps({"draft": "Text", "warnings": []}))
    await _job_at("draft", {"prompt": "Queued draft"}, _days_ago(1))

    resp = await client.get("/jobs", params={"type": "draft", "status": "completed"})

    assert [(j["id"], j["status"]) for j in resp.json()["jobs"]] == [(done, "completed")]


async def test_list_jobs_keeps_history_across_a_sidecar_relaunch(client, tmp_data_dir):
    from services import db

    job_id = await _job_at("research", {"question": "Survives a restart?"}, _days_ago(1))
    await db.close_db()
    await db.init_db(tmp_data_dir)

    resp = await client.get("/jobs", params={"type": "research"})

    assert [j["id"] for j in resp.json()["jobs"]] == [job_id]


async def test_list_jobs_is_empty_once_local_data_is_deleted(client, tmp_data_dir):
    from pathlib import Path

    from services import db

    await _job_at("research", {"question": "Deleted with everything else"}, _days_ago(1))
    await db.close_db()
    for path in Path(tmp_data_dir).iterdir():  # what delete_all_local_data does before respawning the sidecar
        path.unlink()
    await db.init_db(tmp_data_dir)

    resp = await client.get("/jobs", params={"type": "research"})

    assert resp.json()["jobs"] == []


async def test_job_result_is_readable_by_id_whatever_its_type(client):
    from services import db

    job_id = await _job_at("draft", {"prompt": "Restored draft"}, _days_ago(1))
    await db.set_job_result(job_id, result=json.dumps({"draft": "Restored text", "warnings": []}))

    resp = await client.get(f"/jobs/{job_id}/result")

    assert resp.json() == {"id": job_id, "status": "completed", "result": {"draft": "Restored text", "warnings": []}}


async def test_review_sessions_and_linked_messages_survive_relaunch(client, tmp_data_dir):
    from services import db, jobs

    file = {"id": "review-file", "name": "contract.pdf", "size": 1234, "isSample": True}
    response = await client.post("/review", json={
        "text": "Private contract text.",
        "instructions": "Focus on renewal",
        "context": {"review_session": file},
    })
    job_id = response.json()["job_id"]
    task = jobs._tasks.get(job_id)
    if task:
        await asyncio.wait_for(task, timeout=1)
    review = (await client.get(f"/review/{job_id}/result")).json()
    chat = await client.post("/chats", json={"title": file["name"], "review_job_id": job_id})
    assert chat.status_code == 200
    chat_id = chat.json()["id"]
    await client.post(f"/chats/{chat_id}/context", json={"text": "Hidden document context."})
    answer = await client.post(f"/chats/{chat_id}/message", json={"text": "Can I terminate early?"})
    assert answer.status_code == 200
    before = (await client.get(f"/chats/{chat_id}")).json()["messages"]

    await db.close_db()
    await db.init_db(tmp_data_dir)

    response = await client.get("/review/sessions")
    assert response.status_code == 200
    saved = response.json()["sessions"]
    assert len(saved) == 1
    assert saved[0]["job_id"] == job_id
    assert saved[0]["status"] == "completed"
    assert saved[0]["text"] == "Private contract text."
    assert saved[0]["chat_id"] == chat_id
    assert saved[0]["file"] == {
        **file, "prompt": "Focus on renewal", "lastReviewedAt": saved[0]["file"]["lastReviewedAt"],
    }
    assert saved[0]["file"]["lastReviewedAt"]
    assert (await client.get(f"/review/{job_id}/result")).json() == review
    after = (await client.get(f"/chats/{chat_id}")).json()["messages"]
    assert after == before
    assert [message["role"] for message in after] == ["user", "user", "assistant"]
    assert after[1]["content"] == "Can I terminate early?"
    # Reopening an interrupted setup reuses its link rather than forking the chat.
    again = await client.post("/chats", json={"title": file["name"], "review_job_id": job_id})
    assert again.json()["id"] == chat_id


async def test_review_sessions_obey_retention_and_keep_legacy_jobs(client, monkeypatch):
    from services import db

    monkeypatch.setattr(db, "job_retention_days", lambda: 7)
    recent = await _job_at("review", {"text": "Recent review"}, _days_ago(1))
    older = await _job_at("review", {"text": "Older review", "instructions": "Check risks"}, _days_ago(6))
    await _job_at("review", {"text": "Expired review"}, _days_ago(8))
    await _job_at("draft", {"prompt": "Unrelated draft"}, _days_ago(1))

    response = await client.get("/review/sessions")
    assert response.status_code == 200
    saved = response.json()["sessions"]
    assert [session["job_id"] for session in saved] == [recent, older]
    assert saved[0]["chat_id"] is None
    assert saved[0]["file"]["name"] == "Document Review"
    assert saved[0]["file"]["id"] == recent
    assert saved[1]["file"]["prompt"] == "Check risks"
    # Legacy requests have a null context; attaching a chat must work too.
    chat = await client.post("/chats", json={"review_job_id": recent})
    assert chat.status_code == 200
    assert (await client.get("/review/sessions")).json()["sessions"][0]["chat_id"] == chat.json()["id"]


async def test_review_chat_link_rejects_missing_and_non_review_jobs(client):
    draft = await _job_at("draft", {"prompt": "Unrelated"}, _days_ago(1))
    for job_id in ["no-such-job", draft]:
        response = await client.post("/chats", json={"review_job_id": job_id})
        assert response.status_code == 404
    assert (await client.get("/chats")).json()["chats"] == []


async def test_review_session_metadata_is_not_sent_to_the_model(client):
    from unittest.mock import AsyncMock, patch

    from services import jobs

    model = AsyncMock(return_value='{"summary": "Review.", "issues": []}')
    with patch("services.llm.run_single_turn", new=model):
        response = await client.post("/review", json={
            "text": "Contract text",
            "context": {"jurisdiction": "SG", "review_session": {"name": "Private filename.pdf"}},
        })
        task = jobs._tasks.get(response.json()["job_id"])
        if task:
            await asyncio.wait_for(task, timeout=1)
    assert model.call_args.args[0] == 'Contract text\nContext: {"jurisdiction": "SG"}'


async def test_legacy_review_recovers_its_chat_by_document_and_summary(client, tmp_data_dir):
    from services import db

    job_id = await _job_at("review", {"text": "Original document"}, _days_ago(1))
    await db.set_job_result(job_id, result=json.dumps({"summary": "Original summary", "issues": []}))
    chat_id = (await client.post("/chats", json={"title": "existing.pdf"})).json()["id"]
    await client.post(f"/chats/{chat_id}/context", json={
        "text": 'I\'ve uploaded a document called "existing.pdf". Here is the text:\n\n'
                'Original document\n\nThe initial review summary is:\nOriginal summary',
    })
    await db.add_message(chat_id, "assistant", "Saved answer")
    # The same title with different text must never steal the review's chat.
    wrong_chat = (await client.post("/chats", json={"title": "existing.pdf"})).json()["id"]
    await client.post(f"/chats/{wrong_chat}/context", json={
        "text": 'I\'ve uploaded a document called "existing.pdf". Here is the text:\n\n'
                'Another document\n\nThe initial review summary is:\nOriginal summary',
    })
    await db.close_db()
    await db.init_db(tmp_data_dir)

    response = await client.get("/review/sessions")
    assert response.status_code == 200
    saved = response.json()["sessions"]
    assert saved[0]["chat_id"] == chat_id
    assert saved[0]["file"]["name"] == "existing.pdf"
    assert (await client.get(f"/chats/{saved[0]['chat_id']}")).json()["messages"][-1]["content"] == "Saved answer"


async def test_review_with_a_deleted_chat_can_create_a_replacement(client):
    job_id = await _job_at("review", {"text": "Original document"}, _days_ago(1))
    chat_id = (await client.post("/chats", json={"review_job_id": job_id})).json()["id"]
    await client.delete(f"/chats/{chat_id}")

    response = await client.get("/review/sessions")
    assert response.json()["sessions"][0]["chat_id"] is None
    replacement = await client.post("/chats", json={"review_job_id": job_id})
    assert replacement.status_code == 200
    assert replacement.json()["id"] != chat_id


async def test_review_passes_optional_model_to_llm_including_retry(client):
    from unittest.mock import AsyncMock, patch

    from services import jobs

    mock_turn = AsyncMock(side_effect=["not json at all", '{"summary": "Reviewed.", "issues": []}'])
    with patch("services.llm.run_single_turn", new=mock_turn):
        resp = await client.post("/review", json={
            "text": "Contract clause.",
            "model": "claude-sonnet-4-6",
        })
        assert resp.status_code == 200
        job_id = resp.json()["job_id"]
        task = jobs._tasks.get(job_id)
        if task:
            await asyncio.wait_for(task, timeout=1)

    result = (await client.get(f"/review/{job_id}/result")).json()
    assert result["status"] == "completed"
    assert mock_turn.call_count == 2
    assert all(call.kwargs.get("model_name") == "claude-sonnet-4-6" for call in mock_turn.call_args_list)


async def test_review_omitted_model_uses_default_fallback(client):
    from unittest.mock import AsyncMock, patch

    from services import jobs

    mock_turn = AsyncMock(return_value='{"summary": "Reviewed.", "issues": []}')
    with patch("services.llm.run_single_turn", new=mock_turn):
        resp = await client.post("/review", json={"text": "Contract clause."})
        assert resp.status_code == 200
        job_id = resp.json()["job_id"]
        task = jobs._tasks.get(job_id)
        if task:
            await asyncio.wait_for(task, timeout=1)

    assert mock_turn.call_count == 1
    assert mock_turn.call_args.kwargs.get("model_name") is None


# --- Review DOCX margin-comment export (#223) ---


def _sample_docx_bytes(paragraphs: list[str]) -> bytes:
    import io

    from docx import Document

    doc = Document()
    for p in paragraphs:
        doc.add_paragraph(p)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


async def test_export_review_job_docx_injects_stored_issues_as_margin_comments(client):
    import io
    import zipfile

    from lxml import etree
    from services import db, docx_annotate, extract

    docx_bytes = _sample_docx_bytes([
        "1. Scope. Consulting services.",
        "2. Liability. Vendor liability is unlimited for all claims.",
    ])
    job = await db.create_job("review", json.dumps({"text": "1. Scope.\n2. Liability."}))
    await db.set_job_result(
        job["id"],
        result=json.dumps({
            "summary": "Found one risk and one missing clause.",
            "issues": [
                {
                    "kind": "risk",
                    "message": "Liability is uncapped.",
                    "location": "Vendor liability is unlimited",
                    "suggestion": "Cap at 12 months fees.",
                },
                {
                    "kind": "missing",
                    "message": "No governing law clause.",
                    "location": "Governing Law",
                    "suggestion": "Add Singapore governing law.",
                },
            ],
            "repaired": False,
        }),
    )

    resp = await client.post(
        f"/review/{job['id']}/export-docx",
        files={"file": ("Master Services Agreement.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
    )

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith(docx_annotate.DOCX_CONTENT_TYPE)
    assert resp.headers["content-disposition"] == 'attachment; filename="Master Services Agreement-reviewed.docx"'
    assert resp.headers["x-rumble-comments-added"] == "2"
    assert resp.headers["x-rumble-comments-anchored"] == "1"
    assert resp.headers["x-rumble-comments-fallback"] == "1"

    with zipfile.ZipFile(io.BytesIO(resp.content), "r") as zf:
        assert "word/comments.xml" in zf.namelist()
        comments_root = etree.fromstring(zf.read("word/comments.xml"))
        assert len(comments_root.findall(f"{{{docx_annotate.W_NS}}}comment")) == 2

    extracted = extract.extract_docx(resp.content)
    assert "[COMMENT by Elefant Rumble:" in extracted
    assert "Liability is uncapped." in extracted
    assert "No governing law clause." in extracted


async def test_export_review_job_docx_accepts_findings_override_and_author(client):
    from services import db, docx_annotate, extract

    docx_bytes = _sample_docx_bytes(["1. Indemnity. Customer indemnifies Vendor unconditionally."])
    job = await db.create_job("review", json.dumps({"text": "1. Indemnity."}))
    await db.set_job_result(job["id"], result=json.dumps({"summary": "Done.", "issues": []}))

    override = json.dumps([
        {
            "target_quote": "indemnifies Vendor unconditionally",
            "severity": "high",
            "title": "One-sided Indemnity",
            "explanation": "Remove unconditional indemnity.",
            "suggested_revision": "Limit to direct third-party IP claims.",
        }
    ])
    resp = await client.post(
        f"/review/{job['id']}/export-docx",
        files={"file": ("nda.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
        data={"findings": override, "author": "Legal Reviewer"},
    )
    assert resp.status_code == 200
    assert resp.headers["x-rumble-comments-added"] == "1"
    assert resp.headers["x-rumble-comments-anchored"] == "1"
    extracted = extract.extract_docx(resp.content)
    assert "[COMMENT by Legal Reviewer:" in extracted
    assert "One-sided Indemnity" in extracted


async def test_export_review_docx_direct_endpoint(client):
    from services import docx_annotate, extract

    docx_bytes = _sample_docx_bytes(["Clause 1. Payment is due in 90 days."])
    findings = json.dumps([
        {"kind": "risk", "location": "due in 90 days", "message": "Long payment term.", "suggestion": "Use 30 days."}
    ])
    resp = await client.post(
        "/review/export-docx",
        files={"file": ("invoice-terms.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
        data={"findings": findings},
    )
    assert resp.status_code == 200
    assert resp.headers["content-disposition"] == 'attachment; filename="invoice-terms-reviewed.docx"'
    assert resp.headers["x-rumble-comments-added"] == "1"
    assert "Long payment term." in extract.extract_docx(resp.content)


@pytest.mark.parametrize(
    "malicious_name,expected_header_name",
    [
        ("../../etc/passwd.docx", "passwd-reviewed.docx"),
        ("..\\..\\Windows\\System32\\contract.docx", "contract-reviewed.docx"),
        ('bad"\r\nX-Injected: 1/draft.docx', "draft-reviewed.docx"),
        ("....docx", "document-reviewed.docx"),
    ],
)
async def test_export_review_docx_sanitizes_filename_against_traversal_and_header_injection(
    client, malicious_name, expected_header_name
):
    from services import docx_annotate

    docx_bytes = _sample_docx_bytes(["Clause 1. Standard terms."])
    resp = await client.post(
        "/review/export-docx",
        files={"file": (malicious_name, docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
        data={"findings": json.dumps([{"kind": "style", "message": "Check wording."}])},
    )
    assert resp.status_code == 200
    assert resp.headers["content-disposition"] == f'attachment; filename="{expected_header_name}"'
    assert "x-injected" not in resp.headers


async def test_export_review_job_docx_error_statuses(client, monkeypatch):
    from routes import jobs as jobs_route
    from services import db, docx_annotate, extract

    docx_bytes = _sample_docx_bytes(["Clause 1. Standard terms."])

    # 404: nonexistent job
    r_missing = await client.post(
        "/review/does-not-exist/export-docx",
        files={"file": ("a.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
    )
    assert r_missing.status_code == 404

    # 404: non-review job
    draft_job = await db.create_job("draft", json.dumps({"prompt": "NDA"}))
    r_wrong_type = await client.post(
        f"/review/{draft_job['id']}/export-docx",
        files={"file": ("a.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
    )
    assert r_wrong_type.status_code == 404

    # 409: review job not yet completed
    queued_job = await db.create_job("review", json.dumps({"text": "Clause 1."}))
    r_queued = await client.post(
        f"/review/{queued_job['id']}/export-docx",
        files={"file": ("a.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
    )
    assert r_queued.status_code == 409

    # Complete the job for validation tests
    await db.set_job_result(
        queued_job["id"],
        result=json.dumps({"summary": "Ok", "issues": [{"kind": "risk", "message": "Check."}]}),
    )

    # 422: corrupt non-docx upload
    r_corrupt = await client.post(
        f"/review/{queued_job['id']}/export-docx",
        files={"file": ("bad.docx", b"not a docx", docx_annotate.DOCX_CONTENT_TYPE)},
    )
    assert r_corrupt.status_code == 422

    # 422: invalid findings JSON and unknown extra field
    r_bad_json = await client.post(
        "/review/export-docx",
        files={"file": ("a.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
        data={"findings": "{not json"},
    )
    assert r_bad_json.status_code == 422

    r_extra_key = await client.post(
        "/review/export-docx",
        files={"file": ("a.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
        data={"findings": json.dumps([{"message": "Ok", "unexpected_field": 1}])},
    )
    assert r_extra_key.status_code == 422

    # 422: zip-bomb cap enforced on route
    monkeypatch.setattr(extract, "MAX_DOCX_UNCOMPRESSED_BYTES", 1024)
    r_bomb = await client.post(
        f"/review/{queued_job['id']}/export-docx",
        files={"file": ("bomb.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
    )
    assert r_bomb.status_code == 422
    assert extract.DOCX_TOO_LARGE in r_bomb.json()["detail"]

    # 413: oversize upload
    monkeypatch.setattr(jobs_route, "MAX_UPLOAD_BYTES", 64)
    r_oversize = await client.post(
        f"/review/{queued_job['id']}/export-docx",
        files={"file": ("huge.docx", docx_bytes, docx_annotate.DOCX_CONTENT_TYPE)},
    )
    assert r_oversize.status_code == 413
