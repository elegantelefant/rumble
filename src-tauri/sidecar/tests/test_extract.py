# ABOUTME: Tests for document text extraction.
# ABOUTME: Builds real PDF and DOCX bytes rather than mocking the parsers.

import asyncio
import io
import multiprocessing
import time
import traceback
import zipfile
from pathlib import Path

import pytest
from docx import Document
from pypdf import PdfWriter
from services import extract as extract_service
from services.extract import DOCX_TOO_LARGE, ExtractionError, extract, extract_docx


def _docx_bytes(paragraphs: list[str], table: list[list[str]] | None = None) -> bytes:
    doc = Document()
    for p in paragraphs:
        doc.add_paragraph(p)
    if table:
        t = doc.add_table(rows=len(table), cols=len(table[0]))
        for r, row in enumerate(table):
            for c, value in enumerate(row):
                t.cell(r, c).text = value
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def test_extracts_docx_paragraphs():
    data = _docx_bytes(["First clause.", "Second clause."])
    text = extract_docx(data)
    assert "First clause." in text
    assert "Second clause." in text


def test_extracts_docx_tables():
    data = _docx_bytes(["Intro"], table=[["Party", "Obligation"], ["Acme", "Pay"]])
    text = extract_docx(data)
    assert "Party | Obligation" in text
    assert "Acme | Pay" in text


def test_merged_docx_cell_text_appears_once():
    doc = Document()
    table = doc.add_table(rows=3, cols=2)
    table.cell(0, 0).merge(table.cell(0, 1)).text = "Merged"
    table.cell(1, 0).merge(table.cell(2, 0)).text = "Party"
    table.cell(1, 1).text = "A"
    table.cell(2, 1).text = "B"
    buf = io.BytesIO()
    doc.save(buf)
    assert extract_docx(buf.getvalue()) == "Merged\n\nParty | A\n\nB"


# Each made row.cells raise a ValueError, which escaped as a 500.
@pytest.mark.parametrize(
    "table",
    [
        b'<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="abc"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>',
        b"<w:tbl><w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>",
    ],
    ids=["non-numeric-gridSpan", "vMerge-with-no-row-above"],
)
def test_docx_with_malformed_table_markup_still_extracts(table):
    assert extract_docx(_padded_docx_bytes(table)) == "Clause."


def test_docx_with_a_huge_gridspan_extracts_the_cell_once():
    # row.cells repeated the cell once per spanned column: 50 of these ran past the host timeout.
    cell = b'<w:tc><w:tcPr><w:gridSpan w:val="2000000000"/></w:tcPr><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc>'
    assert extract_docx(_padded_docx_bytes(b"<w:tbl><w:tr>" + cell + b"</w:tr></w:tbl>")) == "Clause.\n\nx"


def test_empty_docx_raises():
    with pytest.raises(ExtractionError, match="No text found"):
        extract_docx(_docx_bytes([]))


def test_unreadable_docx_raises():
    with pytest.raises(ExtractionError, match="could not be read"):
        extract_docx(b"not a docx at all")


def test_unreadable_docx_message_hides_parser_internals():
    with pytest.raises(ExtractionError) as info:
        extract_docx(b"not a docx at all")
    assert "zip" not in str(info.value).lower()


def _padded_docx_bytes(filler: bytes) -> bytes:
    """A valid .docx with `filler` added to its body; repetitive filler deflates ~1000:1, as a crafted upload would."""
    source = zipfile.ZipFile(io.BytesIO(_docx_bytes(["Clause."])))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        for member in source.infolist():
            part = source.read(member.filename)
            if member.filename == "word/document.xml":
                part = part.replace(b"</w:body>", filler + b"</w:body>")
            archive.writestr(member.filename, part)
    return buf.getvalue()


def test_docx_over_the_uncompressed_limit_is_refused(monkeypatch):
    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 1024 * 1024)
    data = _padded_docx_bytes(b"<!--" + b" " * 2 * 1024 * 1024 + b"-->")
    assert len(data) < 64 * 1024  # small on the wire, like the 232 KB original
    with pytest.raises(ExtractionError, match=DOCX_TOO_LARGE):
        extract_docx(data)


# python-docx's template alone has ~53,000 elements and attributes.
TEMPLATE_NODE_LIMIT = 100_000


@pytest.mark.parametrize(
    "filler",
    [
        b"<w:p/>" * 60_000,  # elements
        b"<w:p " + b" ".join(b'a%d=""' % i for i in range(60_000)) + b"/>",  # attributes
    ],
    ids=["elements", "attributes"],
)
def test_docx_over_the_node_limit_is_refused(monkeypatch, filler):
    monkeypatch.setattr(extract_service, "MAX_DOCX_XML_NODES", TEMPLATE_NODE_LIMIT)
    data = _padded_docx_bytes(filler)  # well under the byte limit
    with pytest.raises(ExtractionError, match=DOCX_TOO_LARGE):
        extract_docx(data)


def test_docx_under_both_limits_is_extracted(monkeypatch):
    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 4 * 1024 * 1024)
    monkeypatch.setattr(extract_service, "MAX_DOCX_XML_NODES", TEMPLATE_NODE_LIMIT)
    data = _padded_docx_bytes(b"<!--" + b" " * 2 * 1024 * 1024 + b"-->" + b"<w:p/>" * 40_000)
    assert extract_docx(data) == "Clause."


def test_docx_forged_file_size_zip_bomb_is_refused_by_actual_inflated_bytes(monkeypatch):
    """A forged ZIP header declaring a tiny file_size must not bypass the uncompressed byte cap."""
    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 64 * 1024)
    monkeypatch.setattr(extract_service, "_INFLATE_CHUNK_BYTES", 16 * 1024)

    class _CountingStream(io.BytesIO):
        def __init__(self, payload: bytes):
            super().__init__(payload)
            self.bytes_read = 0

        def read(self, size: int = -1) -> bytes:
            chunk = super().read(size)
            self.bytes_read += len(chunk)
            return chunk

    # Payload has zero '<' or '=' so only the actual inflated byte count can trip the guard.
    stream = _CountingStream(b" " * (512 * 1024))
    forged_info = zipfile.ZipInfo("word/document.xml")
    forged_info.file_size = 16  # forged tiny declared size

    class _ForgedZip:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def infolist(self):
            return [forged_info]

        def open(self, member):
            return stream

    reason = extract_service._docx_over_limit(_ForgedZip())
    assert reason is not None
    assert "bytes uncompressed" in reason
    # Must stop immediately after crossing the 64 KiB cap rather than inflating all 512 KiB.
    assert stream.bytes_read == 64 * 1024 + 1

    # Also verify through extract_docx end-to-end.
    stream2 = _CountingStream(b" " * (512 * 1024))

    class _ForgedZip2(_ForgedZip):
        def open(self, member):
            return stream2

    monkeypatch.setattr(extract_service.zipfile, "ZipFile", lambda *_a, **_kw: _ForgedZip2())
    with pytest.raises(ExtractionError, match=DOCX_TOO_LARGE):
        extract_docx(b"ignored")


def test_docx_with_binary_forged_zip_header_is_refused(monkeypatch):
    """A real ZIP whose local & central headers lie about file_size is always refused."""
    import struct

    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 64 * 1024)
    raw = bytearray(_padded_docx_bytes(b"<!--" + b" " * (256 * 1024) + b"-->"))
    with zipfile.ZipFile(io.BytesIO(bytes(raw))) as zf:
        doc_info = zf.getinfo("word/document.xml")
        real_size = doc_info.file_size
        lfh_off = doc_info.header_offset
    assert struct.unpack_from("<I", raw, lfh_off + 22)[0] == real_size
    struct.pack_into("<I", raw, lfh_off + 22, 16)
    cd_marker = b"PK\x01\x02"
    pos = 0
    patched_cd = False
    while (idx := raw.find(cd_marker, pos)) != -1:
        name_len = struct.unpack_from("<H", raw, idx + 28)[0]
        if raw[idx + 46 : idx + 46 + name_len] == b"word/document.xml":
            assert struct.unpack_from("<I", raw, idx + 24)[0] == real_size
            struct.pack_into("<I", raw, idx + 24, 16)
            patched_cd = True
            break
        pos = idx + 4
    assert patched_cd
    with pytest.raises(ExtractionError):
        extract_docx(bytes(raw))


W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NOTE_PARTS = {
    "footnotes": ("application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml", "footnote"),
    "endnotes": ("application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml", "endnote"),
}


def _notes_xml(kind: str, notes: dict[int, str]) -> bytes:
    """A footnotes or endnotes part with Word's separator notes plus `notes`."""
    tag = NOTE_PARTS[kind][1]
    separators = (
        f'<w:{tag} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:{tag}>'
        f'<w:{tag} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:{tag}>'
    )
    body = "".join(f'<w:{tag} w:id="{i}"><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:{tag}>' for i, text in notes.items())
    return f"<w:{kind} {W_NS}>{separators}{body}</w:{kind}>".encode()


def _ooxml_docx(body: str, notes: dict[str, bytes] | None = None, build=None) -> bytes:
    """A python-docx document whose body is `body` (raw <w:p> XML), plus optional notes parts."""
    doc = Document()
    if build:
        build(doc)
    buf = io.BytesIO()
    doc.save(buf)
    source = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
    notes = notes or {}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for member in source.infolist():
            part = source.read(member.filename)
            if member.filename == "word/document.xml":
                part = part.replace(b"<w:body>", b"<w:body>" + body.encode(), 1)
            elif member.filename == "word/_rels/document.xml.rels":
                rels = "".join(
                    f'<Relationship Id="rIdNote{kind}" Type="{REL_NS}/{kind}" Target="{kind}.xml"/>' for kind in notes
                )
                part = part.replace(b"</Relationships>", rels.encode() + b"</Relationships>")
            elif member.filename == "[Content_Types].xml":
                overrides = "".join(
                    f'<Override PartName="/word/{kind}.xml" ContentType="{NOTE_PARTS[kind][0]}"/>' for kind in notes
                )
                part = part.replace(b"</Types>", overrides.encode() + b"</Types>")
            archive.writestr(member.filename, part)
        for kind, xml in notes.items():
            archive.writestr(f"word/{kind}.xml", xml)
    return out.getvalue()


def test_tracked_insertion_is_marked():
    body = '<w:p><w:r><w:t xml:space="preserve">Notice is </w:t></w:r><w:ins w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>sixty</w:t></w:r></w:ins><w:r><w:t xml:space="preserve"> days.</w:t></w:r></w:p>'
    assert extract_docx(_ooxml_docx(body)) == "Notice is [INSERTED: sixty] days."


def test_tracked_deletion_is_marked():
    body = '<w:p><w:r><w:t xml:space="preserve">Notice is </w:t></w:r><w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>thirty</w:delText></w:r></w:del><w:r><w:t xml:space="preserve"> days.</w:t></w:r></w:p>'
    assert extract_docx(_ooxml_docx(body)) == "Notice is [DELETED: thirty] days."


def test_moved_text_is_marked_once_on_each_side():
    body = '<w:p><w:moveFrom w:id="1" w:author="A"><w:r><w:t>Clause 2.</w:t></w:r></w:moveFrom></w:p><w:p><w:moveTo w:id="2" w:author="A"><w:r><w:t>Clause 2.</w:t></w:r></w:moveTo></w:p>'
    assert extract_docx(_ooxml_docx(body)) == "[DELETED: Clause 2.]\n\n[INSERTED: Clause 2.]"


def test_revision_without_text_adds_no_empty_marker():
    body = '<w:p><w:pPr><w:rPr><w:ins w:id="1" w:author="A"/></w:rPr></w:pPr><w:r><w:t>Clause.</w:t></w:r><w:ins w:id="2" w:author="A"><w:r><w:drawing/></w:r></w:ins></w:p>'
    assert extract_docx(_ooxml_docx(body)) == "Clause."


def test_hyperlink_text_is_kept():
    body = f'<w:p xmlns:r="{REL_NS}"><w:r><w:t xml:space="preserve">See </w:t></w:r><w:hyperlink r:id="rIdX"><w:r><w:t>Schedule 1</w:t></w:r></w:hyperlink></w:p>'
    assert extract_docx(_ooxml_docx(body)) == "See Schedule 1"


def test_non_breaking_hyphen_is_kept_as_a_hyphen():
    body = "<w:p><w:r><w:t>12</w:t><w:noBreakHyphen/><w:t>3</w:t></w:r></w:p>"
    assert extract_docx(_ooxml_docx(body)) == "12-3"


def test_positional_tab_is_kept_as_a_tab():
    body = '<w:p><w:r><w:t>A</w:t></w:r><w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/><w:t>B</w:t></w:r></w:p>'
    assert extract_docx(_ooxml_docx(body)) == "A\tB"


def test_tracked_changes_in_a_table_cell_are_marked():
    def build(doc):
        doc.add_table(rows=1, cols=1)

    source = zipfile.ZipFile(io.BytesIO(_ooxml_docx("", build=build)))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for member in source.infolist():
            part = source.read(member.filename)
            if member.filename == "word/document.xml":
                part = part.replace(
                    b"<w:p/></w:tc>",
                    b'<w:p><w:r><w:t xml:space="preserve">Fee </w:t></w:r><w:del w:id="1" w:author="A"><w:r><w:delText>100</w:delText></w:r></w:del></w:p></w:tc>',
                )
            archive.writestr(member.filename, part)
    assert extract_docx(out.getvalue()) == "Fee [DELETED: 100]"


def test_footnotes_are_extracted_without_separators():
    data = _ooxml_docx(
        "<w:p><w:r><w:t>Clause.</w:t></w:r></w:p>",
        notes={"footnotes": _notes_xml("footnotes", {1: "See the 2020 Act."})},
    )
    assert extract_docx(data) == "Clause.\n\n[FOOTNOTE 1: See the 2020 Act.]"


def test_endnotes_are_extracted():
    data = _ooxml_docx(
        "<w:p><w:r><w:t>Clause.</w:t></w:r></w:p>",
        notes={"endnotes": _notes_xml("endnotes", {1: "Drafted by the vendor."})},
    )
    assert extract_docx(data) == "Clause.\n\n[ENDNOTE 1: Drafted by the vendor.]"


def test_margin_comments_are_extracted_with_author():
    def build(doc):
        paragraph = doc.add_paragraph("Liability is unlimited.")
        doc.add_comment(paragraph.runs, text="Cap this at fees paid.", author="Counsel")

    assert extract_docx(_ooxml_docx("", build=build)) == (
        "Liability is unlimited.\n\n[COMMENT by Counsel: Cap this at fees paid.]"
    )


def test_headers_and_footers_are_extracted():
    def build(doc):
        doc.add_paragraph("Clause.")
        doc.sections[0].header.paragraphs[0].text = "Confidential draft"
        doc.sections[0].footer.paragraphs[0].text = "Page footer"

    assert extract_docx(_ooxml_docx("", build=build)) == (
        "Clause.\n\n[HEADER: Confidential draft]\n\n[FOOTER: Page footer]"
    )


def test_docx_content_controls_and_nested_sdt_are_extracted():
    body = (
        "<w:p><w:r><w:t>Preamble.</w:t></w:r></w:p>"
        "<w:sdt>"
        '<w:sdtPr><w:alias w:val="HiddenControlName"/></w:sdtPr>'
        "<w:sdtContent>"
        "<w:p><w:r><w:t>Clause 1 inside SDT.</w:t></w:r></w:p>"
        "<w:sdt><w:sdtContent>"
        "<w:p><w:r><w:t>Clause 1.1 nested SDT.</w:t></w:r></w:p>"
        "<w:tbl><w:tr>"
        "<w:tc><w:p><w:r><w:t>Schedule</w:t></w:r></w:p></w:tc>"
        "<w:tc><w:p><w:r><w:t>Fee $500</w:t></w:r></w:p></w:tc>"
        "</w:tr></w:tbl>"
        "</w:sdtContent></w:sdt>"
        "</w:sdtContent>"
        "</w:sdt>"
        "<w:p><w:r><w:t>Closing.</w:t></w:r></w:p>"
    )
    text = extract_docx(_ooxml_docx(body))
    assert "HiddenControlName" not in text
    assert text == "Preamble.\n\nClause 1 inside SDT.\n\nClause 1.1 nested SDT.\n\nSchedule | Fee $500\n\nClosing."


def test_docx_nested_tables_and_table_sdt_are_extracted():
    body = (
        "<w:tbl>"
        "<w:tr>"
        "<w:tc>"
        "<w:p><w:r><w:t>Outer label</w:t></w:r></w:p>"
        "<w:tbl><w:tr>"
        "<w:tc><w:p><w:r><w:t>Inner A</w:t></w:r></w:p></w:tc>"
        "<w:tc><w:p><w:r><w:t>Inner B</w:t></w:r></w:p></w:tc>"
        "</w:tr></w:tbl>"
        "</w:tc>"
        "<w:sdt><w:sdtContent>"
        "<w:tc><w:sdt><w:sdtContent><w:p><w:r><w:t>SDT cell</w:t></w:r></w:p></w:sdtContent></w:sdt></w:tc>"
        "</w:sdtContent></w:sdt>"
        "</w:tr>"
        "<w:sdt><w:sdtContent>"
        "<w:tr><w:tc><w:p><w:r><w:t>SDT row</w:t></w:r></w:p></w:tc></w:tr>"
        "</w:sdtContent></w:sdt>"
        "</w:tbl>"
    )
    text = extract_docx(_ooxml_docx(body))
    assert "Outer label" in text
    assert "Inner A | Inner B" in text
    assert "SDT cell" in text
    assert "SDT row" in text


def test_docx_content_control_in_header_is_extracted():
    import re

    def build(doc):
        doc.add_paragraph("Clause.")
        doc.sections[0].header.paragraphs[0].text = "ReplaceMe"

    source = zipfile.ZipFile(io.BytesIO(_ooxml_docx("", build=build)))
    out = io.BytesIO()
    replaced = False
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for member in source.infolist():
            part = source.read(member.filename)
            if member.filename.startswith("word/header"):
                new_part, count = re.subn(
                    rb"<w:p\b.*?</w:p>",
                    b"<w:sdt><w:sdtContent><w:p><w:r><w:t>Template Header</w:t></w:r></w:p></w:sdtContent></w:sdt>",
                    part,
                    flags=re.DOTALL,
                )
                assert count == 1
                part = new_part
                replaced = True
            archive.writestr(member.filename, part)
    assert replaced
    assert extract_docx(out.getvalue()) == "Clause.\n\n[HEADER: Template Header]"


def test_docx_over_the_node_limit_in_footnotes_is_refused(monkeypatch):
    monkeypatch.setattr(extract_service, "MAX_DOCX_XML_NODES", TEMPLATE_NODE_LIMIT)
    filler = "<w:p/>" * 60_000
    data = _ooxml_docx(
        "<w:p><w:r><w:t>Clause.</w:t></w:r></w:p>",
        notes={"footnotes": _notes_xml("footnotes", {1: "Note."}).replace(b"</w:footnotes>", filler.encode() + b"</w:footnotes>")},
    )
    with pytest.raises(ExtractionError, match=DOCX_TOO_LARGE):
        extract_docx(data)


def test_docx_over_the_uncompressed_limit_in_comments_is_refused(monkeypatch):
    monkeypatch.setattr(extract_service, "MAX_DOCX_UNCOMPRESSED_BYTES", 1024 * 1024)

    def build(doc):
        paragraph = doc.add_paragraph("Clause.")
        doc.add_comment(paragraph.runs, text="x" * 2 * 1024 * 1024, author="A")

    with pytest.raises(ExtractionError, match=DOCX_TOO_LARGE):
        extract_docx(_ooxml_docx("", build=build))


FIXTURES = Path(__file__).parent / "fixtures"


def test_extracts_pdf_text_layer():
    data = (FIXTURES / "sample-text.pdf").read_bytes()
    text = extract("sample-text.pdf", data)
    assert "Lorem ipsum dolor sit amet" in text
    assert "commodo consequat" in text


def test_scanned_pdf_fails_honestly():
    # No text layer — pypdf returns empty strings rather than erroring, so the
    # emptiness check is the only signal that this is a scan.
    data = (FIXTURES / "sample-scanned.pdf").read_bytes()
    with pytest.raises(ExtractionError, match="scan or image-only"):
        extract("sample-scanned.pdf", data)


def _user_password_pdf_bytes() -> bytes:
    writer = PdfWriter(clone_from=FIXTURES / "sample-text.pdf")
    writer.encrypt(user_password="open-sesame", algorithm="AES-256")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_owner_password_only_pdf_is_extracted():
    data = (FIXTURES / "sample-owner-password.pdf").read_bytes()
    assert "Lorem ipsum dolor sit amet" in extract("restricted.pdf", data)


def test_user_password_pdf_fails_honestly():
    with pytest.raises(ExtractionError, match="password protected"):
        extract("locked.pdf", _user_password_pdf_bytes())


def test_unreadable_pdf_raises():
    with pytest.raises(ExtractionError, match="could not be read"):
        extract("contract.pdf", b"not a pdf at all")


def test_truncated_pdf_message_hides_parser_internals():
    data = (FIXTURES / "sample-text.pdf").read_bytes()
    with pytest.raises(ExtractionError) as info:
        extract("contract.pdf", data[:200])
    assert "Stream has ended" not in str(info.value)


def test_plain_text_passes_through():
    assert extract("notes.txt", b"clause one") == "clause one"
    assert extract("notes.md", b"# heading") == "# heading"


def test_non_utf8_text_raises():
    with pytest.raises(ExtractionError, match="not valid UTF-8"):
        extract("notes.txt", b"\xff\xfe invalid")


def test_unsupported_extension_raises():
    with pytest.raises(ExtractionError, match="Unsupported file type"):
        extract("contract.doc", b"anything")


def test_dispatch_is_case_insensitive():
    data = _docx_bytes(["Clause."])
    assert "Clause." in extract("CONTRACT.DOCX", data)


# The outer process is a watchdog for regressions that remove isolation itself.
# It bounds pytest even when the parser no longer observes the service timeout.
ISOLATION_TEST_TIMEOUT_SECONDS = 2
ISOLATION_TEST_BUDGET_SECONDS = 12


def _slow_worker(*args) -> str:
    time.sleep(30)
    return "too late"


def _subprocess_isolation_probe(sender, through_http):
    extract_service.EXTRACTION_TIMEOUT_SECONDS = ISOLATION_TEST_TIMEOUT_SECONDS
    try:
        if through_http:
            asyncio.run(_subprocess_isolation_http_probe())
        else:
            started = time.monotonic()
            with pytest.raises(ExtractionError, match="^timed out$"):
                extract_service.run_isolated(
                    _slow_worker, timeout_s=ISOLATION_TEST_TIMEOUT_SECONDS
                )
            elapsed = time.monotonic() - started
            assert ISOLATION_TEST_TIMEOUT_SECONDS <= elapsed < ISOLATION_TEST_TIMEOUT_SECONDS + 2
            assert not multiprocessing.active_children()
            # Larger than a pipe buffer: joining before receiving deadlocks.
            text = "clause " * 100_000
            assert extract("notes.txt", text.encode()) == text
            assert extract("contract.docx", _docx_bytes(["Clause."])) == "Clause."
        assert not multiprocessing.active_children()
        sender.send("")
    except Exception:  # noqa: BLE001 - forward every probe failure to the watchdog parent
        sender.send(traceback.format_exc())
    finally:
        sender.close()


async def _subprocess_isolation_http_probe():
    from app import create_app
    from httpx import ASGITransport, AsyncClient

    run_isolated = extract_service.run_isolated

    def isolate_test_worker(worker, *args, timeout_s):
        if args[0] == "slow.txt":
            worker = _slow_worker
        return run_isolated(worker, *args, timeout_s=timeout_s)

    extract_service.run_isolated = isolate_test_worker
    application = create_app(dev=True)
    async with AsyncClient(
        transport=ASGITransport(app=application), base_url="http://test"
    ) as client:
        for _ in range(2):
            started = time.monotonic()
            upload = asyncio.create_task(client.post(
                "/extract", files={"file": ("slow.txt", b"slow worker", "text/plain")}
            ))
            await asyncio.sleep(0.2)
            health = await asyncio.wait_for(client.get("/health"), timeout=1)
            assert health.status_code == 200
            assert not upload.done()
            response = await upload
            assert response.status_code == 422
            assert response.json()["detail"] == extract_service.EXTRACTION_TIMED_OUT
            assert ISOLATION_TEST_TIMEOUT_SECONDS <= time.monotonic() - started < ISOLATION_TEST_TIMEOUT_SECONDS + 2
            assert not multiprocessing.active_children()
            assert (await client.get("/health")).status_code == 200
        response = await client.post(
            "/extract", files={"file": ("notes.txt", b"still serving", "text/plain")}
        )
        assert response.status_code == 200
        assert response.json()["text"] == "still serving"


@pytest.mark.parametrize("through_http", [False, True], ids=["service", "route"])
def test_subprocess_isolation(through_http):
    context = multiprocessing.get_context("spawn")
    receiver, sender = context.Pipe(duplex=False)
    probe = context.Process(target=_subprocess_isolation_probe, args=(sender, through_http))
    try:
        probe.start()
        sender.close()
        assert receiver.poll(ISOLATION_TEST_BUDGET_SECONDS), "extraction exceeded watchdog budget"
        assert receiver.recv() == ""
        probe.join(timeout=5)
        assert probe.exitcode == 0
    finally:
        sender.close()
        receiver.close()
        if probe.pid is not None:
            if probe.is_alive():
                probe.kill()
            probe.join()
        probe.close()
