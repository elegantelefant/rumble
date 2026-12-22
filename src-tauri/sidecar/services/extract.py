# ABOUTME: Text extraction from uploaded documents for the review path.
# ABOUTME: Handles PDF and DOCX (with tracked changes, comments, notes, headers and footers); fails honestly when there is no text layer.

import io
import logging
import multiprocessing
import zipfile
from collections.abc import Callable
from multiprocessing.connection import Connection

from docx import Document
from docx.oxml.ns import qn
from docx.oxml.parser import parse_xml
from pypdf import PasswordType, PdfReader

logger = logging.getLogger(__name__)

UNREADABLE_PDF = "This PDF could not be read. It may be damaged or not a real PDF."
UNREADABLE_DOCX = (
    "This Word document could not be read. It may be damaged, or saved in the "
    "older .doc format rather than .docx."
)
PASSWORD_PROTECTED_PDF = (
    "This PDF is password protected. Remove the password and upload it again."
)
# Below the host's 300-second request timeout, including spawn and cleanup.
EXTRACTION_TIMEOUT_SECONDS = 60
EXTRACTION_TIMED_OUT = "timed out"
EXTRACTION_FAILED = "This document could not be processed."

DOCX_TOO_LARGE = "This Word document is too large or complex to process."

# A .docx is a zip, and python-docx inflates every part into memory and builds
# an XML tree from each XML part: a 232 KB upload of repetitive XML took 1.6 GB
# and 69 s. Two bounds, both checked before python-docx runs:
# - bytes: declared sizes fail fast when already over budget, and streaming also
#   counts actual inflated bytes chunk-by-chunk so a forged ZIP header cannot
#   bypass the limit. A document of images totalling more is refused.
# - nodes: the tree costs ~300-400 bytes per element or attribute whatever its
#   size; every element needs a "<" and every attribute a "=", so counting both
#   bounds it. Word-authored documents run to ~70 per paragraph, so this admits
#   ~20,000 paragraphs, several hundred pages.
MAX_DOCX_UNCOMPRESSED_MB = 32
MAX_DOCX_UNCOMPRESSED_BYTES = MAX_DOCX_UNCOMPRESSED_MB * 1024 * 1024
MAX_DOCX_XML_NODES = 1_500_000
_INFLATE_CHUNK_BYTES = 1024 * 1024


class ExtractionError(Exception):
    """Raised when a document cannot be turned into usable text."""


def _pdf_pages(data: bytes) -> list[str]:
    reader = PdfReader(io.BytesIO(data))

    # Print/copy-restricted PDFs carry only an owner password and open with an
    # empty user password; only a real user password blocks reading.
    if reader.is_encrypted and reader.decrypt("") == PasswordType.NOT_DECRYPTED:
        raise ExtractionError(PASSWORD_PROTECTED_PDF)

    return [page.extract_text() or "" for page in reader.pages]


def extract_pdf(data: bytes) -> str:
    # pypdf parses lazily, so a damaged file can fail at open, at reader.pages or
    # in extract_text(), with anything from PdfReadError to KeyError.
    try:
        pages = _pdf_pages(data)
    except ExtractionError:
        raise
    except Exception as exc:
        logger.warning("PDF parse failed: %s: %s", type(exc).__name__, exc)
        raise ExtractionError(UNREADABLE_PDF) from exc

    text = "\n\n".join(p for p in pages if p.strip())

    if not text.strip():
        # A scanned document is images with no text layer. pypdf returns empty
        # strings rather than failing, so this is the only signal we get.
        raise ExtractionError(
            "No text found in this PDF. It may be a scan or image-only document."
        )

    return text


def _docx_over_limit(archive: zipfile.ZipFile) -> str | None:
    """Which bound the archive exceeds, if any; enforces actual inflated bytes and XML nodes while streaming."""
    members = archive.infolist()
    declared = sum(member.file_size for member in members)
    if declared > MAX_DOCX_UNCOMPRESSED_BYTES:
        return f"{declared} bytes uncompressed"
    inflated = 0
    nodes = 0
    for member in members:
        with archive.open(member) as part:
            while True:
                read_limit = min(_INFLATE_CHUNK_BYTES, MAX_DOCX_UNCOMPRESSED_BYTES - inflated + 1)
                chunk = part.read(read_limit)
                if not chunk:
                    break
                inflated += len(chunk)
                if inflated > MAX_DOCX_UNCOMPRESSED_BYTES:
                    return f"{inflated} bytes uncompressed"
                nodes += chunk.count(b"<") + chunk.count(b"=")
                if nodes > MAX_DOCX_XML_NODES:
                    return f"{nodes} XML elements and attributes"
    return None


# Tracked changes are shown, not resolved: a reviewer needs to see the redline.
_REVISION_LABELS = {
    qn("w:ins"): "INSERTED",
    qn("w:moveTo"): "INSERTED",
    qn("w:del"): "DELETED",
    qn("w:moveFrom"): "DELETED",
}
# Inline wrappers whose runs are document text. Anything else (properties,
# drawings, field codes) is skipped, as python-docx's own Paragraph.text does.
_RUN_CONTAINERS = {
    qn(tag)
    for tag in ("w:r", "w:hyperlink", "w:smartTag", "w:sdt", "w:sdtContent", "w:customXml", "w:fldSimple")
}
_TEXT_TAGS = {qn("w:t"), qn("w:delText")}
_BREAK_TAGS = {qn("w:br"), qn("w:cr")}
# Run children that stand for one character, as python-docx's Run.text reads them.
_CHAR_TAGS = {
    qn("w:tab"): "\t",
    qn("w:ptab"): "\t",
    qn("w:noBreakHyphen"): "-",
}
_NOTE_PARTS = {"/word/footnotes.xml": "FOOTNOTE", "/word/endnotes.xml": "ENDNOTE"}


def _inline_text(element) -> str:
    out = []
    for child in element:
        if child.tag in _TEXT_TAGS:
            out.append(child.text or "")
        elif child.tag in _CHAR_TAGS:
            out.append(_CHAR_TAGS[child.tag])
        elif child.tag in _BREAK_TAGS:
            out.append("\n")
        elif child.tag in _REVISION_LABELS:
            if text := _inline_text(child):
                out.append(f"[{_REVISION_LABELS[child.tag]}: {text}]")
        elif child.tag in _RUN_CONTAINERS:
            out.append(_inline_text(child))
    return "".join(out)


_P_TAG = qn("w:p")
_TBL_TAG = qn("w:tbl")
_TR_TAG = qn("w:tr")
_TC_TAG = qn("w:tc")
_SDT_TAG = qn("w:sdt")
_SDT_CONTENT_TAG = qn("w:sdtContent")
_CUSTOM_XML_TAG = qn("w:customXml")


def _iter_table_elements(container, target_tag: str):
    """Yield direct `target_tag` children, descending through Content Controls (`w:sdt`/`w:sdtContent`)."""
    for child in container:
        if child.tag == target_tag:
            yield child
        elif child.tag == _SDT_TAG:
            for content in child.iterchildren(_SDT_CONTENT_TAG):
                yield from _iter_table_elements(content, target_tag)
        elif child.tag == _CUSTOM_XML_TAG:
            yield from _iter_table_elements(child, target_tag)


def _table_rows_text(table) -> list[str]:
    rows: list[str] = []
    for tr in _iter_table_elements(table, _TR_TAG):
        # The row's own <w:tc> cells, not python-docx's row.cells: that repeats
        # a cell once per grid column it spans and walks up the table for each
        # vertically merged one, so a crafted gridSpan ran past the host
        # timeout (and merged text came out repeated).
        cells = [
            text
            for tc in _iter_table_elements(tr, _TC_TAG)
            if (text := "\n".join(_block_parts(tc)).strip())
        ]
        if cells:
            rows.append(" | ".join(cells))
    return rows


def _block_parts(container) -> list[str]:
    """Extract block-level text in document order, traversing Content Controls and nested tables."""
    parts: list[str] = []
    for child in container:
        if child.tag == _P_TAG:
            if (text := _inline_text(child)).strip():
                parts.append(text)
        elif child.tag == _TBL_TAG:
            parts.extend(_table_rows_text(child))
        elif child.tag == _SDT_TAG:
            for content in child.iterchildren(_SDT_CONTENT_TAG):
                parts.extend(_block_parts(content))
        elif child.tag == _CUSTOM_XML_TAG:
            parts.extend(_block_parts(child))
    return parts


def _paragraphs_text(element) -> str:
    """All block text (paragraphs, tables, Content Controls) inside `element`, one per line."""
    return "\n".join(_block_parts(element))


def _notes(root, label: str) -> list[str]:
    # Word's separator notes hold no text, so the text check drops them.
    return [f"[{label} {note.get(qn('w:id'))}: {text}]" for note in root if (text := _paragraphs_text(note))]


def _docx_parts(data: bytes) -> list[str]:
    document = Document(io.BytesIO(data))
    parts = _block_parts(document.element.body)

    # Each related part once, in relationship order. The archive's size and node
    # bounds were checked before Document() inflated any of these.
    headers, footers, notes, comments = [], [], [], []
    for part in document.part.package.iter_parts():
        name = str(part.partname)
        if name.startswith("/word/header") and (text := _paragraphs_text(parse_xml(part.blob))):
            headers.append(f"[HEADER: {text}]")
        elif name.startswith("/word/footer") and (text := _paragraphs_text(parse_xml(part.blob))):
            footers.append(f"[FOOTER: {text}]")
        elif name in _NOTE_PARTS:
            notes.extend(_notes(parse_xml(part.blob), _NOTE_PARTS[name]))
        elif name == "/word/comments.xml":
            for comment in parse_xml(part.blob).iterchildren(qn("w:comment")):
                if text := _paragraphs_text(comment):
                    comments.append(f"[COMMENT by {comment.get(qn('w:author')) or 'unknown'}: {text}]")
    return parts + headers + footers + notes + comments


def extract_docx(data: bytes) -> str:
    # python-docx builds its proxies lazily, so as for PDFs the whole
    # extraction sits inside the guard, not just the open.
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            over_limit = _docx_over_limit(archive)
        if over_limit:
            logger.warning("DOCX refused: %s", over_limit)
            raise ExtractionError(DOCX_TOO_LARGE)
        parts = _docx_parts(data)
    except ExtractionError:
        raise
    except Exception as exc:
        logger.warning("DOCX parse failed: %s: %s", type(exc).__name__, exc)
        raise ExtractionError(UNREADABLE_DOCX) from exc

    text = "\n\n".join(parts)

    if not text.strip():
        raise ExtractionError("No text found in this document.")

    return text


def _extract_inline(filename: str, data: bytes) -> str:
    """Dispatch on file extension. Plain text passes through unchanged."""
    lower = filename.lower()

    if lower.endswith(".pdf"):
        return extract_pdf(data)
    if lower.endswith(".docx"):
        return extract_docx(data)
    if lower.endswith((".txt", ".md")):
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ExtractionError("File is not valid UTF-8 text.") from exc

    raise ExtractionError(f"Unsupported file type: {filename}")


def _extract_worker(sender: Connection, worker: Callable[..., str], args: tuple) -> None:
    """Only the spawned child enters the document parsers."""
    try:
        try:
            result = (True, worker(*args))
        except ExtractionError as exc:
            result = (False, str(exc))
        except Exception:
            logger.exception("Document extraction failed")
            result = (False, EXTRACTION_FAILED)
        sender.send(result)
    finally:
        sender.close()


def run_isolated(worker: Callable[..., str], *args, timeout_s: float) -> str:
    """Run a picklable worker in a fresh process; kill and reap it on timeout."""
    context = multiprocessing.get_context("spawn")
    receiver, sender = context.Pipe(duplex=False)
    process = context.Process(target=_extract_worker, args=(sender, worker, args))
    try:
        process.start()
        sender.close()
        # Drain the result before joining: text larger than the pipe buffer
        # otherwise leaves the child blocked in send() and looks like a timeout.
        if not receiver.poll(timeout_s):
            raise ExtractionError(EXTRACTION_TIMED_OUT)
        try:
            success, result = receiver.recv()
        except EOFError as exc:
            raise ExtractionError(EXTRACTION_FAILED) from exc
        if not success:
            raise ExtractionError(result)
        return result
    finally:
        sender.close()
        receiver.close()
        if process.pid is not None:
            if process.is_alive():
                process.kill()  # SIGKILL on POSIX, including a parser stuck in Python.
            process.join()
        process.close()


def extract(filename: str, data: bytes) -> str:
    """Extract within the document parser time budget."""
    return run_isolated(
        _extract_inline, filename, data, timeout_s=EXTRACTION_TIMEOUT_SECONDS
    )
