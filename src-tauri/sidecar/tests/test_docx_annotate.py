# ABOUTME: Unit tests for pure-Python OOXML margin-comment injection (services.docx_annotate).
# ABOUTME: Exercises real .docx round-trips, run splitting, fuzzy/fallback anchoring, existing comments, and zip-bomb caps.

from __future__ import annotations

import io
import zipfile
from datetime import UTC, datetime

import pytest
from docx import Document
from lxml import etree
from services import docx_annotate
from services import extract as extract_service
from services.docx_annotate import (
    COMMENTS_CONTENT_TYPE,
    COMMENTS_REL_TYPE,
    CT_NS,
    DEFAULT_AUTHOR,
    REL_NS,
    W_NS,
    DocxAnnotationError,
    annotate_docx,
)

W = f"{{{W_NS}}}"
REL = f"{{{REL_NS}}}"
CT = f"{{{CT_NS}}}"


def _make_docx(
    paragraphs: list[str],
    *,
    table: list[list[str]] | None = None,
    bold_paragraph: tuple[str, str, str] | None = None,
    header_text: str | None = None,
) -> bytes:
    doc = Document()
    if header_text:
        doc.sections[0].header.paragraphs[0].text = header_text
    for text in paragraphs:
        doc.add_paragraph(text)
    if bold_paragraph is not None:
        p = doc.add_paragraph()
        p.style = "Normal"
        r1 = p.add_run(bold_paragraph[0])
        r1.bold = True
        r2 = p.add_run(bold_paragraph[1])
        r2.italic = True
        p.add_run(bold_paragraph[2])
    if table:
        t = doc.add_table(rows=len(table), cols=len(table[0]))
        for r_idx, row in enumerate(table):
            for c_idx, cell_val in enumerate(row):
                t.cell(r_idx, c_idx).text = cell_val
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _padded_docx(filler: bytes) -> bytes:
    source = zipfile.ZipFile(io.BytesIO(_make_docx(["Clause 1. Confidentiality."])))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        for member in source.infolist():
            part = source.read(member.filename)
            if member.filename == "word/document.xml":
                part = part.replace(b"</w:body>", filler + b"</w:body>")
            archive.writestr(member.filename, part)
    return buf.getvalue()


def _parse_docx_parts(data: bytes) -> dict[str, etree._Element]:
    """Open output ZIP and verify every XML part parses cleanly."""
    parsed: dict[str, etree._Element] = {}
    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        assert zf.testzip() is None
        for name in zf.namelist():
            if name.endswith(".xml") or name.endswith(".rels"):
                parsed[name] = etree.fromstring(zf.read(name))
    return parsed


def _comment_texts(comments_root: etree._Element) -> dict[str, tuple[str, str]]:
    """Return {comment_id: (author, joined_text)}."""
    out: dict[str, tuple[str, str]] = {}
    for c in comments_root.findall(f"{W}comment"):
        cid = c.get(f"{W}id")
        author = c.get(f"{W}author") or ""
        paras = ["".join(t.text or "" for t in p.iter(f"{W}t")) for p in c.findall(f"{W}p")]
        out[cid] = (author, "\n".join(paras))
    return out


def _range_ids(doc_root: etree._Element) -> tuple[list[str], list[str], list[str]]:
    starts = [e.get(f"{W}id") for e in doc_root.iter(f"{W}commentRangeStart")]
    ends = [e.get(f"{W}id") for e in doc_root.iter(f"{W}commentRangeEnd")]
    refs = [e.get(f"{W}id") for e in doc_root.iter(f"{W}commentReference")]
    return starts, ends, refs


def test_roundtrip_exact_quote_and_ooxml_validity():
    original = _make_docx(
        [
            "1. Scope. This Master Services Agreement governs the services.",
            "2. Liability. Neither party shall be liable for unlimited consequential damages.",
        ],
        header_text="CONFIDENTIAL DRAFT",
    )
    original_snapshot = bytes(original)
    fixed_ts = datetime(2026, 12, 22, 10, 30, 0, tzinfo=UTC)

    result = annotate_docx(
        original,
        [
            {
                "kind": "risk",
                "message": "Liability is uncapped for consequential damages.",
                "location": "unlimited consequential damages",
                "suggestion": "Cap aggregate liability at 12 months of fees.",
            }
        ],
        timestamp=fixed_ts,
    )

    # Original buffer untouched.
    assert original == original_snapshot
    assert result.comments_added == 1
    assert result.anchored_count == 1
    assert result.fallback_count == 0
    assert result.anchors[0].strategy == "exact"
    assert result.anchors[0].paragraph_index == 1

    # Every XML part is well-formed and wired in Content_Types + rels.
    parts = _parse_docx_parts(result.docx_bytes)
    assert "word/comments.xml" in parts
    doc_root = parts["word/document.xml"]
    comments_root = parts["word/comments.xml"]
    rels_root = parts["word/_rels/document.xml.rels"]
    ct_root = parts["[Content_Types].xml"]

    starts, ends, refs = _range_ids(doc_root)
    assert starts == ["0"]
    assert ends == ["0"]
    assert refs == ["0"]

    # Confirm relationship and content-type entries exist once.
    comment_rels = [r for r in rels_root.findall(f"{REL}Relationship") if r.get("Type") == COMMENTS_REL_TYPE]
    assert len(comment_rels) == 1
    assert comment_rels[0].get("Target") == "comments.xml"

    ct_overrides = [
        o for o in ct_root.findall(f"{CT}Override") if o.get("PartName") == "/word/comments.xml"
    ]
    assert len(ct_overrides) == 1
    assert ct_overrides[0].get("ContentType") == COMMENTS_CONTENT_TYPE

    # Confirm comment author, date, and text.
    c_elem = comments_root.find(f"{W}comment")
    assert c_elem is not None
    assert c_elem.get(f"{W}author") == DEFAULT_AUTHOR
    assert c_elem.get(f"{W}initials") == "ER"
    assert c_elem.get(f"{W}date") == "2026-12-22T10:30:00Z"

    comments = _comment_texts(comments_root)
    assert comments["0"][0] == DEFAULT_AUTHOR
    assert "[RISK] Liability is uncapped for consequential damages." in comments["0"][1]
    assert "Suggestion: Cap aggregate liability at 12 months of fees." in comments["0"][1]

    # Exact substring run-splitting: only the matched phrase sits between rangeStart and rangeEnd.
    target_p = list(doc_root.iter(f"{W}p"))[1]
    children = list(target_p)
    start_idx = next(i for i, el in enumerate(children) if el.tag == f"{W}commentRangeStart")
    end_idx = next(i for i, el in enumerate(children) if el.tag == f"{W}commentRangeEnd")
    wrapped = "".join(t.text or "" for el in children[start_idx + 1 : end_idx] for t in el.iter(f"{W}t"))
    assert wrapped == "unlimited consequential damages"

    # python-docx opens cleanly and extract_docx round-trips body + header + injected comment.
    reopened = Document(io.BytesIO(result.docx_bytes))
    assert [p.text for p in reopened.paragraphs] == [
        "1. Scope. This Master Services Agreement governs the services.",
        "2. Liability. Neither party shall be liable for unlimited consequential damages.",
    ]
    extracted = extract_service.extract_docx(result.docx_bytes)
    assert "[HEADER: CONFIDENTIAL DRAFT]" in extracted
    assert "[COMMENT by Elefant Rumble:" in extracted
    assert "Liability is uncapped for consequential damages." in extracted


def test_preserves_formatting_ppr_order_and_rich_finding_fields():
    source = _make_docx(
        ["Preamble paragraph."],
        bold_paragraph=("Clause 5. ", "Indemnity", " applies without any monetary cap."),
    )
    result = annotate_docx(
        source,
        [
            {
                "target_quote": "without any monetary cap",
                "clause": "Clause 5",
                "severity": "high",
                "title": "Uncapped Indemnity",
                "explanation": "Exposes the client to unlimited third-party claims.",
                "suggested_revision": "Cap indemnity at 2x annual fees.",
            }
        ],
        author="Jane Counsel",
    )

    assert result.anchors[0].strategy == "exact"
    parts = _parse_docx_parts(result.docx_bytes)
    doc_root = parts["word/document.xml"]

    # Every <w:pPr> must remain child index 0 of its <w:p>.
    for p in doc_root.iter(f"{W}p"):
        ppr = p.find(f"{W}pPr")
        if ppr is not None:
            assert p.index(ppr) == 0

    # Original bold & italic runs survived intact.
    reopened = Document(io.BytesIO(result.docx_bytes))
    second_p = reopened.paragraphs[1]
    assert second_p.text == "Clause 5. Indemnity applies without any monetary cap."
    assert any(r.bold and "Clause 5." in r.text for r in second_p.runs)
    assert any(r.italic and "Indemnity" in r.text for r in second_p.runs)

    comments = _comment_texts(parts["word/comments.xml"])
    author, body = comments["0"]
    assert author == "Jane Counsel"
    assert "[HIGH] Uncapped Indemnity" in body
    assert "Exposes the client to unlimited third-party claims." in body
    assert "Suggested revision: Cap indemnity at 2x annual fees." in body


def test_normalized_clause_fuzzy_and_fallback_matching():
    source = _make_docx(
        [
            "Master Services Agreement between Acme Corp and Beta Pte Ltd.",
            "Section 4.2 Limitation of Liability. The Vendor\u2019s total liability shall not exceed USD 10,000.",
            "Section 5. Termination. Either party may terminate upon ninety days prior written notice.",
        ],
        table=[["Schedule", "Fees"], ["Schedule A", "Annual fee of SGD 50,000"]],
    )

    findings = [
        # 1) Normalized match (straight apostrophe + different case + extra spaces)
        {
            "kind": "risk",
            "location": "the vendor's   total liability",
            "message": "Liability cap is low.",
        },
        # 2) Clause reference match
        {
            "kind": "ambiguity",
            "location": "Section 5 (Termination)",
            "message": "Notice delivery method is unspecified.",
        },
        # 3) Fuzzy match (paraphrased text)
        {
            "kind": "style",
            "location": "Either side can terminate on ninety days written notice",
            "message": "Consider shortening to 30 days.",
        },
        # 4) Exact match inside a table cell
        {
            "kind": "risk",
            "location": "Annual fee of SGD 50,000",
            "message": "Clarify GST treatment on fees.",
        },
        # 5) Completely unmatched quote -> must fallback cleanly to paragraph 1
        {
            "kind": "missing",
            "location": "Force Majeure clause",
            "message": "No force majeure provision found in the agreement.",
        },
    ]

    result = annotate_docx(source, findings)
    assert result.comments_added == 5
    assert result.anchored_count == 4
    assert result.fallback_count == 1
    assert [a.strategy for a in result.anchors] == ["normalized", "clause", "fuzzy", "exact", "fallback"]
    assert result.anchors[0].paragraph_index == 1
    assert result.anchors[1].paragraph_index == 2
    assert result.anchors[2].paragraph_index == 2
    assert result.anchors[3].paragraph_index >= 3  # inside table cell
    assert result.anchors[4].paragraph_index == 0  # paragraph 1 fallback

    parts = _parse_docx_parts(result.docx_bytes)
    starts, ends, refs = _range_ids(parts["word/document.xml"])
    assert sorted(starts) == ["0", "1", "2", "3", "4"]
    assert sorted(ends) == ["0", "1", "2", "3", "4"]
    assert sorted(refs) == ["0", "1", "2", "3", "4"]

    # Fallback comment retains the unmatched location as a Reference note.
    comments = _comment_texts(parts["word/comments.xml"])
    assert "Reference: Force Majeure clause" in comments["4"][1]

    # Table text is preserved intact.
    reopened = Document(io.BytesIO(result.docx_bytes))
    assert reopened.tables[0].cell(1, 1).text == "Annual fee of SGD 50,000"


def test_preserves_existing_comments_without_id_or_rel_collision():
    base = _make_docx(["Clause 1. Payment due in 30 days.", "Clause 2. Governing law is Singapore."])

    first = annotate_docx(
        base,
        [{"kind": "style", "location": "Payment due in 30 days", "message": "Existing partner comment."}],
        author="Senior Partner",
    )
    # Run a second pass over the already-commented .docx!
    second = annotate_docx(
        first.docx_bytes,
        [{"kind": "risk", "location": "Governing law is Singapore", "message": "Confirm arbitration venue."}],
        author="Elefant Rumble",
    )

    assert second.comments_added == 1
    assert second.anchors[0].comment_id == 1

    parts = _parse_docx_parts(second.docx_bytes)
    comments = _comment_texts(parts["word/comments.xml"])
    assert set(comments.keys()) == {"0", "1"}
    assert comments["0"][0] == "Senior Partner"
    assert "Existing partner comment." in comments["0"][1]
    assert comments["1"][0] == "Elefant Rumble"
    assert "Confirm arbitration venue." in comments["1"][1]

    # Still exactly one comments relationship and one Content_Types Override.
    rels = [
        r for r in parts["word/_rels/document.xml.rels"].findall(f"{REL}Relationship")
        if r.get("Type") == COMMENTS_REL_TYPE
    ]
    assert len(rels) == 1
    overrides = [
        o for o in parts["[Content_Types].xml"].findall(f"{CT}Override")
        if o.get("PartName") == "/word/comments.xml"
    ]
    assert len(overrides) == 1


def test_overlapping_and_multiple_comments_on_same_paragraph():
    source = _make_docx(["The Seller shall indemnify and hold harmless the Buyer against all losses."])
    result = annotate_docx(
        source,
        [
            {"kind": "risk", "location": "indemnify and hold harmless", "message": "Broad indemnity."},
            {"kind": "ambiguity", "location": "hold harmless the Buyer", "message": "Define Buyer affiliates."},
            {"kind": "missing", "location": None, "message": "Add mitigation duty."},
        ],
    )
    assert result.comments_added == 3
    parts = _parse_docx_parts(result.docx_bytes)
    starts, ends, refs = _range_ids(parts["word/document.xml"])
    assert sorted(starts) == ["0", "1", "2"]
    assert sorted(ends) == ["0", "1", "2"]
    assert sorted(refs) == ["0", "1", "2"]
    reopened = Document(io.BytesIO(result.docx_bytes))
    assert reopened.paragraphs[0].text == "The Seller shall indemnify and hold harmless the Buyer against all losses."


def test_xml_escaping_and_control_character_sanitization():
    source = _make_docx(["Clause 1. A & B < C."])
    tricky_text = 'Check <script>&"\' values\x00\x0b\x0c and line 1\nline 2.'
    result = annotate_docx(
        source,
        [{"kind": "risk", "location": "A & B < C", "message": tricky_text, "suggestion": "Use > 0 & <= 100."}],
        author='O\'Brien & <Co>\x00',
    )
    parts = _parse_docx_parts(result.docx_bytes)
    comments = _comment_texts(parts["word/comments.xml"])
    author, body = comments["0"]
    assert author == "O'Brien & <Co>"
    assert '<script>&"\' values and line 1' in body
    assert "line 2." in body
    assert "Suggestion: Use > 0 & <= 100." in body
    assert "\x00" not in body


def test_empty_body_creates_paragraph_and_zero_findings_returns_valid_copy():
    empty_doc = _make_docx([])
    # Zero findings still validates and returns a valid copy.
    no_comments = annotate_docx(empty_doc, [])
    assert no_comments.comments_added == 0
    _parse_docx_parts(no_comments.docx_bytes)

    # Finding on a doc with no non-empty paragraphs falls back safely.
    with_comment = annotate_docx(empty_doc, [{"kind": "missing", "message": "Document has no clauses."}])
    assert with_comment.comments_added == 1
    assert with_comment.fallback_count == 1
    parts = _parse_docx_parts(with_comment.docx_bytes)
    assert "word/comments.xml" in parts


def test_zip_bomb_uncompressed_bytes_and_nodes_rejected(monkeypatch):
    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 512 * 1024)
    bomb = _padded_docx(b"<!--" + b" " * (1024 * 1024) + b"-->")
    with pytest.raises(DocxAnnotationError, match=extract_service.DOCX_TOO_LARGE):
        annotate_docx(bomb, [{"kind": "risk", "message": "Check clause."}])

    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 32 * 1024 * 1024)
    monkeypatch.setattr(extract_service, "MAX_DOCX_XML_NODES", 100_000)
    node_bomb = _padded_docx(b"<w:p/>" * 60_000)
    with pytest.raises(DocxAnnotationError, match=extract_service.DOCX_TOO_LARGE):
        annotate_docx(node_bomb, [{"kind": "risk", "message": "Check clause."}])


def test_unreadable_and_invalid_inputs_raise_clean_errors():
    with pytest.raises(DocxAnnotationError, match="could not be read"):
        annotate_docx(b"not a docx zip", [{"kind": "risk", "message": "Hi"}])

    # Valid zip but missing word/document.xml
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("hello.txt", b"hi")
    with pytest.raises(DocxAnnotationError, match="could not be read"):
        annotate_docx(buf.getvalue(), [{"kind": "risk", "message": "Hi"}])

    valid_doc = _make_docx(["Clause 1."])
    with pytest.raises(DocxAnnotationError, match="must include at least"):
        annotate_docx(valid_doc, [{"kind": "risk"}])

    with pytest.raises(DocxAnnotationError, match="Too many findings"):
        annotate_docx(
            valid_doc,
            [{"kind": "risk", "message": f"Finding {i}"} for i in range(docx_annotate.MAX_FINDINGS + 1)],
        )
