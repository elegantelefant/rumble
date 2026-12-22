# ABOUTME: Pure-Python OOXML margin-comment injector for Word (.docx) review exports.
# ABOUTME: Anchors findings by quote/clause/fuzzy match with paragraph-1 fallback; never mutates input bytes.

from __future__ import annotations

import copy
import difflib
import io
import logging
import posixpath
import re
import zipfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import Enum
from typing import Any, Literal

from lxml import etree
from services import extract as extract_service

logger = logging.getLogger(__name__)

DEFAULT_AUTHOR = "Elefant Rumble"
DEFAULT_INITIALS = "ER"
DOCX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
MAX_FINDINGS = 500
MAX_AUTHOR_LEN = 120
MAX_INITIALS_LEN = 16

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_NS = "http://www.w3.org/XML/1998/namespace"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"

COMMENTS_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
COMMENTS_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"
DEFAULT_COMMENTS_TARGET = "comments.xml"

_W = f"{{{W_NS}}}"
_XML = f"{{{XML_NS}}}"
_REL = f"{{{REL_NS}}}"
_CT = f"{{{CT_NS}}}"

_P_TAG = f"{_W}p"
_PPR_TAG = f"{_W}pPr"
_R_TAG = f"{_W}r"
_RPR_TAG = f"{_W}rPr"
_T_TAG = f"{_W}t"
_TBL_TAG = f"{_W}tbl"
_TR_TAG = f"{_W}tr"
_TC_TAG = f"{_W}tc"
_SDT_TAG = f"{_W}sdt"
_SDT_CONTENT_TAG = f"{_W}sdtContent"
_CUSTOM_XML_TAG = f"{_W}customXml"
_SECTPR_TAG = f"{_W}sectPr"
_COMMENT_TAG = f"{_W}comment"
_COMMENT_RANGE_START_TAG = f"{_W}commentRangeStart"
_COMMENT_RANGE_END_TAG = f"{_W}commentRangeEnd"
_COMMENT_REF_TAG = f"{_W}commentReference"

_SKIP_TEXT_TAGS = {
    f"{_W}del",
    f"{_W}moveFrom",
    f"{_W}pPr",
    f"{_W}rPr",
    f"{_W}fldChar",
    f"{_W}instrText",
    f"{_W}drawing",
    f"{_W}pict",
    f"{_W}object",
    f"{_W}proofErr",
    f"{_W}bookmarkStart",
    f"{_W}bookmarkEnd",
    _COMMENT_RANGE_START_TAG,
    _COMMENT_RANGE_END_TAG,
    _COMMENT_REF_TAG,
}
_INLINE_CONTAINERS = {
    _R_TAG,
    f"{_W}hyperlink",
    f"{_W}smartTag",
    _SDT_TAG,
    _SDT_CONTENT_TAG,
    _CUSTOM_XML_TAG,
    f"{_W}fldSimple",
    f"{_W}ins",
    f"{_W}moveTo",
}
_CHAR_TAGS = {
    f"{_W}tab": "\t",
    f"{_W}ptab": "\t",
    f"{_W}noBreakHyphen": "-",
}
_BREAK_TAGS = {
    f"{_W}br",
    f"{_W}cr",
}

# XML 1.0 forbids NUL and C0 control chars except TAB (0x09), LF (0x0A), CR (0x0D),
# as well as lone surrogates and U+FFFE/U+FFFF.
_ILLEGAL_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ud800-\udfff\ufffe\uffff]")

_CLAUSE_REF_RE = re.compile(
    r"(?i)\b(?:section|sec\.?|clause|cl\.?|article|art\.?|schedule|annex|part|para(?:graph)?)\s+"
    r"(\d+(?:\.\d+)*[a-z]?|[A-Z]\b)"
)
_LEADING_NUM_RE = re.compile(r"^\s*(\d+(?:\.\d+)+)\b")
_PAREN_OR_COLON_TOPIC_RE = re.compile(r"(?:\(([^()]{3,80})\)|[:\-–—]\s*([^:\n]{3,80}))")
_TOKEN_RE = re.compile(r"[a-z0-9]+")
_RID_RE = re.compile(r"^rId(\d+)$")

_STOP_WORDS = frozenset({
    "the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
    "shall", "may", "not", "any", "all", "its", "their", "under", "into", "such",
    "clause", "section", "article", "paragraph", "document", "agreement",
})

AnchorStrategy = Literal["exact", "normalized", "clause", "fuzzy", "fallback"]


class DocxAnnotationError(Exception):
    """Raised when a DOCX buffer or findings payload cannot be annotated safely."""


@dataclass(frozen=True)
class AnnotationAnchor:
    comment_id: int
    strategy: AnchorStrategy
    paragraph_index: int
    matched_text: str | None


@dataclass(frozen=True)
class AnnotationResult:
    docx_bytes: bytes
    comments_added: int
    anchored_count: int
    fallback_count: int
    anchors: tuple[AnnotationAnchor, ...]


@dataclass(frozen=True)
class _NormalizedFinding:
    kind: str | None
    severity: str | None
    title: str | None
    message: str | None
    explanation: str | None
    suggestion: str | None
    suggested_revision: str | None
    target_quote: str | None
    location: str | None
    clause: str | None

    @property
    def anchor_queries(self) -> list[str]:
        seen: set[str] = set()
        out: list[str] = []
        for raw in (self.target_quote, self.location, self.clause):
            if raw:
                cleaned = raw.strip()
                if cleaned and cleaned not in seen:
                    seen.add(cleaned)
                    out.append(cleaned)
        return out

    @property
    def reference_label(self) -> str | None:
        return self.location or self.clause or self.target_quote


@dataclass(frozen=True)
class _ParagraphEntry:
    element: etree._Element
    text: str
    norm_text: str
    norm_to_orig: list[int]
    tokens: frozenset[str]


def _xml_parser() -> etree.XMLParser:
    # Disable entity resolution and network access to block XXE / billion-laughs payloads.
    return etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        huge_tree=False,
        recover=False,
    )


def _sanitize_xml_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return _ILLEGAL_XML_RE.sub("", text)


def _clean_opt_str(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, Enum):
        value = value.value
    if not isinstance(value, str):
        return None
    cleaned = _sanitize_xml_text(value).strip()
    return cleaned or None


def _read_field(finding: Any, key: str) -> Any:
    if isinstance(finding, Mapping):
        return finding.get(key)
    return getattr(finding, key, None)


def _normalize_finding(finding: Any, index: int) -> _NormalizedFinding:
    if not isinstance(finding, Mapping) and not hasattr(finding, "__dict__") and not hasattr(finding, "model_dump"):
        raise DocxAnnotationError(f"Finding #{index + 1} must be an object.")
    norm = _NormalizedFinding(
        kind=_clean_opt_str(_read_field(finding, "kind")),
        severity=_clean_opt_str(_read_field(finding, "severity")),
        title=_clean_opt_str(_read_field(finding, "title")),
        message=_clean_opt_str(_read_field(finding, "message")),
        explanation=_clean_opt_str(_read_field(finding, "explanation")),
        suggestion=_clean_opt_str(_read_field(finding, "suggestion")),
        suggested_revision=_clean_opt_str(_read_field(finding, "suggested_revision")),
        target_quote=_clean_opt_str(_read_field(finding, "target_quote")),
        location=_clean_opt_str(_read_field(finding, "location")),
        clause=_clean_opt_str(_read_field(finding, "clause")),
    )
    if not any((norm.title, norm.message, norm.explanation, norm.suggestion, norm.suggested_revision)):
        raise DocxAnnotationError(
            f"Finding #{index + 1} must include at least a message, explanation, title, or suggestion."
        )
    return norm


def _normalize_char(ch: str) -> str:
    if ch in ("\u2018", "\u2019", "\u201a", "\u201b", "\u2032"):
        return "'"
    if ch in ("\u201c", "\u201d", "\u201e", "\u201f", "\u2033"):
        return '"'
    if ch in ("\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2212"):
        return "-"
    if ch in ("\u00a0", "\u2007", "\u202f", "\t", "\n", "\r"):
        return " "
    return ch.lower()


def _normalize_with_map(text: str) -> tuple[str, list[int]]:
    """Lowercase, fold smart punctuation, and collapse whitespace while mapping each normalized char to its source index."""
    chars: list[str] = []
    index_map: list[int] = []
    prev_space = True
    for orig_idx, ch in enumerate(text):
        norm_ch = _normalize_char(ch)
        if norm_ch == " ":
            if not prev_space:
                chars.append(" ")
                index_map.append(orig_idx)
                prev_space = True
        else:
            chars.append(norm_ch)
            index_map.append(orig_idx)
            prev_space = False
    if chars and chars[-1] == " ":
        chars.pop()
        index_map.pop()
    return "".join(chars), index_map


def _significant_tokens(norm_text: str) -> frozenset[str]:
    all_tokens = _TOKEN_RE.findall(norm_text)
    filtered = frozenset(tok for tok in all_tokens if len(tok) > 2 and tok not in _STOP_WORDS)
    return filtered or frozenset(all_tokens)


def _inline_text(element: etree._Element) -> str:
    out: list[str] = []
    for child in element:
        tag = child.tag
        if tag in _SKIP_TEXT_TAGS:
            continue
        if tag == _T_TAG:
            out.append(child.text or "")
        elif tag in _CHAR_TAGS:
            out.append(_CHAR_TAGS[tag])
        elif tag in _BREAK_TAGS:
            out.append("\n")
        elif tag in _INLINE_CONTAINERS:
            out.append(_inline_text(child))
    return "".join(out)


def _iter_paragraphs(container: etree._Element):
    """Yield every <w:p> in document order, including tables, nested tables, and content controls."""
    for child in container:
        tag = child.tag
        if tag == _P_TAG:
            yield child
        elif tag == _TBL_TAG:
            for tr in _iter_matching_children(child, _TR_TAG):
                for tc in _iter_matching_children(tr, _TC_TAG):
                    yield from _iter_paragraphs(tc)
        elif tag == _SDT_TAG:
            for content in child.iterchildren(_SDT_CONTENT_TAG):
                yield from _iter_paragraphs(content)
        elif tag == _CUSTOM_XML_TAG:
            yield from _iter_paragraphs(child)


def _iter_matching_children(container: etree._Element, target_tag: str):
    for child in container:
        if child.tag == target_tag:
            yield child
        elif child.tag == _SDT_TAG:
            for content in child.iterchildren(_SDT_CONTENT_TAG):
                yield from _iter_matching_children(content, target_tag)
        elif child.tag == _CUSTOM_XML_TAG:
            yield from _iter_matching_children(child, target_tag)


def _build_paragraph_entries(body: etree._Element) -> list[_ParagraphEntry]:
    entries: list[_ParagraphEntry] = []
    for p in _iter_paragraphs(body):
        text = _inline_text(p)
        norm_text, norm_to_orig = _normalize_with_map(text)
        entries.append(
            _ParagraphEntry(
                element=p,
                text=text,
                norm_text=norm_text,
                norm_to_orig=norm_to_orig,
                tokens=_significant_tokens(norm_text),
            )
        )
    return entries


def _ensure_fallback_paragraph(body: etree._Element, entries: list[_ParagraphEntry]) -> tuple[int, _ParagraphEntry]:
    for idx, entry in enumerate(entries):
        if entry.text.strip():
            return idx, entry
    if entries:
        return 0, entries[0]
    new_p = etree.Element(_P_TAG)
    sect_pr = body.find(_SECTPR_TAG)
    if sect_pr is not None:
        body.insert(body.index(sect_pr), new_p)
    else:
        body.append(new_p)
    entry = _ParagraphEntry(element=new_p, text="", norm_text="", norm_to_orig=[], tokens=frozenset())
    entries.append(entry)
    return 0, entry


def _best_window_ratio(needle: str, haystack: str) -> float:
    if not needle or not haystack:
        return 0.0
    if needle in haystack:
        return 1.0
    if len(haystack) <= len(needle) * 1.4:
        return difflib.SequenceMatcher(None, needle, haystack).ratio()

    # Slide a bounded window across long paragraphs so a concise quote still scores high.
    win = max(len(needle), int(len(needle) * 1.25))
    step = max(1, len(needle) // 4)
    best = 0.0
    for start in range(0, max(1, len(haystack) - win + 1), step):
        snippet = haystack[start : start + win]
        score = difflib.SequenceMatcher(None, needle, snippet).ratio()
        if score > best:
            best = score
            if best >= 0.92:
                break
    return best


def _find_clause_match(query: str, entries: list[_ParagraphEntry]) -> tuple[int, str] | None:
    clause_num: str | None = None
    match = _CLAUSE_REF_RE.search(query)
    if match:
        clause_num = match.group(1)
    else:
        lead = _LEADING_NUM_RE.match(query)
        if lead:
            clause_num = lead.group(1)

    topic: str | None = None
    topic_match = _PAREN_OR_COLON_TOPIC_RE.search(query)
    if topic_match:
        raw_topic = (topic_match.group(1) or topic_match.group(2) or "").strip()
        norm_topic, _ = _normalize_with_map(raw_topic)
        if len(norm_topic) >= 3:
            topic = norm_topic

    if not clause_num and not topic:
        return None

    num_pattern = (
        re.compile(rf"(?i)(?:^|\b(?:section|sec\.?|clause|cl\.?|article|art\.?|schedule|annex|part|para(?:graph)?)\s+){re.escape(clause_num)}(?:\b|\.)")
        if clause_num
        else None
    )
    start_num_pattern = (
        re.compile(rf"(?i)^\s*(?:(?:section|sec\.?|clause|cl\.?|article|art\.?|schedule|annex|part)\s+)?{re.escape(clause_num)}(?:[\s.):\-]|$)")
        if clause_num
        else None
    )

    best_idx: int | None = None
    best_score = 0.0
    for idx, entry in enumerate(entries):
        if not entry.norm_text:
            continue
        score = 0.0
        if start_num_pattern and start_num_pattern.search(entry.text):
            score += 3.0
        elif num_pattern and num_pattern.search(entry.text):
            score += 1.5
        if topic and topic in entry.norm_text:
            score += 2.0
        if score > best_score:
            best_score = score
            best_idx = idx

    if best_idx is not None and best_score >= 1.5:
        return best_idx, entries[best_idx].text
    return None


def _locate_finding(
    finding: _NormalizedFinding,
    entries: list[_ParagraphEntry],
    body: etree._Element,
) -> tuple[int, tuple[int, int] | None, AnchorStrategy, str | None]:
    """Locate the best paragraph and optional character span for a finding; always succeeds via fallback."""
    queries = finding.anchor_queries

    # Tier 1: Exact substring match.
    for query in queries:
        for idx, entry in enumerate(entries):
            if not entry.text:
                continue
            pos = entry.text.find(query)
            if pos != -1:
                return idx, (pos, pos + len(query)), "exact", entry.text[pos : pos + len(query)]

    # Tier 2: Whitespace / case / smart-punctuation normalized substring match.
    for query in queries:
        norm_q, _ = _normalize_with_map(query)
        if len(norm_q) < 3:
            continue
        for idx, entry in enumerate(entries):
            if not entry.norm_text:
                continue
            pos = entry.norm_text.find(norm_q)
            if pos != -1:
                orig_start = entry.norm_to_orig[pos]
                orig_end = entry.norm_to_orig[pos + len(norm_q) - 1] + 1
                # Include trailing characters of the final normalized token if needed.
                return idx, (orig_start, orig_end), "normalized", entry.text[orig_start:orig_end]

    # Tier 3: Clause / section number & heading reference match.
    for query in queries:
        clause_hit = _find_clause_match(query, entries)
        if clause_hit is not None:
            idx, matched = clause_hit
            return idx, None, "clause", matched

    # Tier 4: Fuzzy match (token containment + sliding-window SequenceMatcher).
    best_idx: int | None = None
    best_score = 0.0
    for query in queries:
        norm_q, _ = _normalize_with_map(query)
        if len(norm_q) < 4:
            continue
        q_tokens = _significant_tokens(norm_q)
        if not q_tokens:
            continue
        for idx, entry in enumerate(entries):
            if not entry.norm_text:
                continue
            overlap = len(q_tokens & entry.tokens) / len(q_tokens)
            if overlap < 0.35 and len(q_tokens) > 2:
                continue
            seq_ratio = _best_window_ratio(norm_q, entry.norm_text)
            score = max(seq_ratio, 0.55 * overlap + 0.45 * seq_ratio)
            if score > best_score:
                best_score = score
                best_idx = idx

    if best_idx is not None and best_score >= 0.58:
        return best_idx, None, "fuzzy", entries[best_idx].text

    # Tier 5: Graceful fallback to paragraph 1 — never drop a finding.
    fallback_idx, fallback_entry = _ensure_fallback_paragraph(body, entries)
    return fallback_idx, None, "fallback", fallback_entry.text or None


def _is_splittable_run(elem: etree._Element) -> bool:
    if elem.tag != _R_TAG:
        return False
    has_text = False
    for child in elem:
        if child.tag == _RPR_TAG:
            continue
        if child.tag == _T_TAG:
            has_text = True
            continue
        return False
    return has_text


def _make_run_with_text(rpr: etree._Element | None, text: str) -> etree._Element:
    run = etree.Element(_R_TAG)
    if rpr is not None:
        run.append(copy.deepcopy(rpr))
    t = etree.SubElement(run, _T_TAG)
    if text[:1].isspace() or text[-1:].isspace():
        t.set(f"{_XML}space", "preserve")
    t.text = text
    return run


def _split_run_at(paragraph: etree._Element, run: etree._Element, offset: int) -> tuple[etree._Element, etree._Element]:
    """Split a plain text-only <w:r> at character offset into (left_run, right_run), preserving <w:rPr>."""
    full_text = "".join((child.text or "") for child in run if child.tag == _T_TAG)
    rpr = run.find(_RPR_TAG)
    left = _make_run_with_text(rpr, full_text[:offset])
    right = _make_run_with_text(rpr, full_text[offset:])
    pos = paragraph.index(run)
    paragraph.remove(run)
    paragraph.insert(pos, left)
    paragraph.insert(pos + 1, right)
    return left, right


def _make_comment_reference_run(comment_id: int) -> etree._Element:
    run = etree.Element(_R_TAG)
    ref = etree.SubElement(run, _COMMENT_REF_TAG)
    ref.set(f"{_W}id", str(comment_id))
    return run


def _anchor_comment_on_paragraph(
    paragraph: etree._Element,
    comment_id: int,
    char_span: tuple[int, int] | None,
) -> None:
    """Wrap the matched character span (or whole paragraph content) with commentRangeStart/End + commentReference."""
    range_start = etree.Element(_COMMENT_RANGE_START_TAG)
    range_start.set(f"{_W}id", str(comment_id))
    range_end = etree.Element(_COMMENT_RANGE_END_TAG)
    range_end.set(f"{_W}id", str(comment_id))
    ref_run = _make_comment_reference_run(comment_id)

    if char_span is not None:
        match_start, match_end = char_span
        if match_end > match_start:
            # Map direct text-contributing children of <w:p> to character offsets.
            spans: list[tuple[etree._Element, int, int, bool]] = []
            cursor = 0
            for child in list(paragraph):
                if child.tag in _SKIP_TEXT_TAGS:
                    continue
                if child.tag == _T_TAG:
                    text = child.text or ""
                elif child.tag in _CHAR_TAGS:
                    text = _CHAR_TAGS[child.tag]
                elif child.tag in _BREAK_TAGS:
                    text = "\n"
                elif child.tag in _INLINE_CONTAINERS:
                    text = _inline_text(child)
                else:
                    text = ""
                length = len(text)
                if length > 0:
                    spans.append((child, cursor, cursor + length, _is_splittable_run(child)))
                    cursor += length

            first_idx = next((i for i, (_, _s, e, _) in enumerate(spans) if e > match_start), None)
            last_idx = next((i for i in range(len(spans) - 1, -1, -1) if spans[i][1] < match_end), None)

            if first_idx is not None and last_idx is not None and first_idx <= last_idx:
                start_elem, s_start, s_end, s_split = spans[first_idx]
                end_elem, e_start, e_end, e_split = spans[last_idx]

                if s_split and match_start > s_start:
                    _, right = _split_run_at(paragraph, start_elem, match_start - s_start)
                    if start_elem is end_elem:
                        end_elem = right
                        e_start = match_start
                    start_elem = right
                    s_start = match_start

                if e_split and match_end < e_end:
                    left, _ = _split_run_at(paragraph, end_elem, match_end - e_start)
                    if end_elem is start_elem:
                        start_elem = left
                    end_elem = left

                start_pos = paragraph.index(start_elem)
                # Keep <w:pPr> strictly first in <w:p>.
                ppr = paragraph.find(_PPR_TAG)
                min_pos = paragraph.index(ppr) + 1 if ppr is not None else 0
                paragraph.insert(max(start_pos, min_pos), range_start)

                end_pos = paragraph.index(end_elem) + 1
                paragraph.insert(end_pos, range_end)
                paragraph.insert(end_pos + 1, ref_run)
                return

    # Whole-paragraph anchoring: place start immediately after <w:pPr> and end/ref at paragraph end.
    ppr = paragraph.find(_PPR_TAG)
    insert_at = paragraph.index(ppr) + 1 if ppr is not None else 0
    paragraph.insert(insert_at, range_start)
    paragraph.append(range_end)
    paragraph.append(ref_run)


def _format_comment_lines(finding: _NormalizedFinding, strategy: AnchorStrategy) -> list[str]:
    badges: list[str] = []
    if finding.severity:
        badges.append(finding.severity.upper())
    if finding.kind:
        kind_upper = finding.kind.upper()
        if kind_upper not in badges:
            badges.append(kind_upper)
    prefix = f"[{' · '.join(badges)}] " if badges else ""

    paragraphs: list[str] = []
    if finding.title:
        paragraphs.append(f"{prefix}{finding.title}")
        prefix = ""

    body_parts: list[str] = []
    if finding.message:
        body_parts.append(finding.message)
    if finding.explanation and finding.explanation != finding.message:
        body_parts.append(finding.explanation)
    for idx, part in enumerate(body_parts):
        if idx == 0 and prefix:
            paragraphs.append(f"{prefix}{part}")
            prefix = ""
        else:
            paragraphs.append(part)

    suggestions: list[str] = []
    if finding.suggestion:
        suggestions.append(("Suggestion", finding.suggestion))
    if finding.suggested_revision and finding.suggested_revision != finding.suggestion:
        suggestions.append(("Suggested revision", finding.suggested_revision))
    for label, text in suggestions:
        if prefix:
            paragraphs.append(f"{prefix}{label}: {text}")
            prefix = ""
        else:
            paragraphs.append(f"{label}: {text}")

    if strategy == "fallback" and finding.reference_label:
        paragraphs.append(f"Reference: {finding.reference_label}")

    # Expand internal newlines into distinct Word comment paragraphs so line breaks render cleanly.
    lines: list[str] = []
    for block in paragraphs:
        for line in block.split("\n"):
            cleaned = _sanitize_xml_text(line).strip()
            if cleaned:
                lines.append(cleaned)
    return lines or ["Review finding."]


def _build_comment_element(
    comment_id: int,
    lines: list[str],
    *,
    author: str,
    initials: str,
    date_iso: str,
) -> etree._Element:
    comment = etree.Element(_COMMENT_TAG)
    comment.set(f"{_W}id", str(comment_id))
    comment.set(f"{_W}author", author)
    comment.set(f"{_W}initials", initials)
    comment.set(f"{_W}date", date_iso)

    for line in lines:
        p = etree.SubElement(comment, _P_TAG)
        r = etree.SubElement(p, _R_TAG)
        t = etree.SubElement(r, _T_TAG)
        t.set(f"{_XML}space", "preserve")
        t.text = line
    return comment


def _collect_existing_comment_ids(
    document_root: etree._Element,
    comments_root: etree._Element | None,
) -> set[int]:
    ids: set[int] = set()
    id_attr = f"{_W}id"
    for elem in document_root.iter(_COMMENT_RANGE_START_TAG, _COMMENT_RANGE_END_TAG, _COMMENT_REF_TAG):
        raw = elem.get(id_attr)
        if raw is not None:
            try:
                ids.add(int(raw))
            except ValueError:
                pass
    if comments_root is not None:
        for elem in comments_root.iter(_COMMENT_TAG):
            raw = elem.get(id_attr)
            if raw is not None:
                try:
                    ids.add(int(raw))
                except ValueError:
                    pass
    return ids


def _ensure_comments_relationship(rels_bytes: bytes | None) -> tuple[bytes, str]:
    """Ensure word/_rels/document.xml.rels links to comments.xml; return (updated_bytes, comments_part_path)."""
    if rels_bytes is not None:
        rels_root = etree.fromstring(rels_bytes, parser=_xml_parser())
    else:
        rels_root = etree.Element(f"{_REL}Relationships", nsmap={None: REL_NS})

    existing_ids: set[str] = set()
    max_num = 0
    for rel in rels_root:
        if etree.QName(rel).localname != "Relationship":
            continue
        rid = rel.get("Id") or ""
        existing_ids.add(rid)
        m = _RID_RE.match(rid)
        if m:
            max_num = max(max_num, int(m.group(1)))
        if rel.get("Type") == COMMENTS_REL_TYPE:
            target = (rel.get("Target") or DEFAULT_COMMENTS_TARGET).lstrip("/")
            if target.startswith("word/"):
                part_path = posixpath.normpath(target)
            else:
                part_path = posixpath.normpath(posixpath.join("word", target))
            if part_path.startswith("..") or "/" not in part_path:
                part_path = f"word/{DEFAULT_COMMENTS_TARGET}"
            return etree.tostring(rels_root, xml_declaration=True, encoding="UTF-8", standalone=True), part_path

    next_num = max_num + 1
    while f"rId{next_num}" in existing_ids:
        next_num += 1
    new_rel = etree.SubElement(rels_root, f"{_REL}Relationship")
    new_rel.set("Id", f"rId{next_num}")
    new_rel.set("Type", COMMENTS_REL_TYPE)
    new_rel.set("Target", DEFAULT_COMMENTS_TARGET)
    updated = etree.tostring(rels_root, xml_declaration=True, encoding="UTF-8", standalone=True)
    return updated, f"word/{DEFAULT_COMMENTS_TARGET}"


def _ensure_comments_content_type(content_types_bytes: bytes, comments_part_path: str) -> bytes:
    ct_root = etree.fromstring(content_types_bytes, parser=_xml_parser())
    expected_part_name = "/" + comments_part_path.lstrip("/")
    for child in ct_root:
        if etree.QName(child).localname == "Override":
            if (child.get("PartName") or "").lower() == expected_part_name.lower():
                return content_types_bytes
    override = etree.SubElement(ct_root, f"{_CT}Override")
    override.set("PartName", expected_part_name)
    override.set("ContentType", COMMENTS_CONTENT_TYPE)
    return etree.tostring(ct_root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _derive_initials(author: str, initials: str | None) -> str:
    cleaned_initials = _sanitize_xml_text(initials or "").strip()[:MAX_INITIALS_LEN]
    if cleaned_initials:
        return cleaned_initials
    parts = [p[0].upper() for p in author.split() if p]
    return ("".join(parts) or DEFAULT_INITIALS)[:MAX_INITIALS_LEN]


def _clean_zip_info(source_info: zipfile.ZipInfo) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(filename=source_info.filename, date_time=source_info.date_time)
    info.compress_type = (
        source_info.compress_type
        if source_info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
        else zipfile.ZIP_DEFLATED
    )
    info.external_attr = source_info.external_attr
    return info


def annotate_docx(
    docx_bytes: bytes,
    findings: Sequence[Mapping[str, Any] | Any],
    *,
    author: str | None = None,
    initials: str | None = None,
    timestamp: datetime | None = None,
) -> AnnotationResult:
    """Inject review findings as native Word OOXML margin comments into a copy of `docx_bytes`.

    Never mutates `docx_bytes`, enforces extract.py's inflated-byte and XML-node zip-bomb limits,
    preserves all existing comments/styles/tables/media, and falls back to paragraph 1 when a
    finding's quote or location cannot be matched in the document body.
    """
    if not isinstance(docx_bytes, (bytes, bytearray, memoryview)) or not docx_bytes:
        raise DocxAnnotationError(extract_service.UNREADABLE_DOCX)
    if len(findings) > MAX_FINDINGS:
        raise DocxAnnotationError(f"Too many findings to export (maximum {MAX_FINDINGS}).")

    normalized_findings = [_normalize_finding(item, i) for i, item in enumerate(findings)]

    clean_author = _sanitize_xml_text(author or "").strip()[:MAX_AUTHOR_LEN] or DEFAULT_AUTHOR
    clean_initials = _derive_initials(clean_author, initials if author is None else initials)
    ts = (timestamp or datetime.now(UTC)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")

    try:
        with zipfile.ZipFile(io.BytesIO(docx_bytes), "r") as archive:
            over_limit = extract_service._docx_over_limit(archive)
            if over_limit:
                logger.warning("DOCX annotation refused: %s", over_limit)
                raise DocxAnnotationError(extract_service.DOCX_TOO_LARGE)

            names = set(archive.namelist())
            if "word/document.xml" not in names or "[Content_Types].xml" not in names:
                raise DocxAnnotationError(extract_service.UNREADABLE_DOCX)

            doc_xml_bytes = archive.read("word/document.xml")
            content_types_bytes = archive.read("[Content_Types].xml")
            rels_path = "word/_rels/document.xml.rels"
            rels_bytes = archive.read(rels_path) if rels_path in names else None

            # Parse document.xml even when findings is empty to verify well-formed OOXML.
            document_root = etree.fromstring(doc_xml_bytes, parser=_xml_parser())
            body = document_root.find(f"{_W}body")
            if body is None:
                raise DocxAnnotationError(extract_service.UNREADABLE_DOCX)

            if not normalized_findings:
                # Return a clean copy without modifying parts when there are no findings to inject.
                out_buf = io.BytesIO()
                with zipfile.ZipFile(out_buf, "w", zipfile.ZIP_DEFLATED) as out_zip:
                    for info in archive.infolist():
                        out_zip.writestr(_clean_zip_info(info), archive.read(info.filename))
                return AnnotationResult(
                    docx_bytes=out_buf.getvalue(),
                    comments_added=0,
                    anchored_count=0,
                    fallback_count=0,
                    anchors=(),
                )

            updated_rels_bytes, comments_part_path = _ensure_comments_relationship(rels_bytes)
            updated_ct_bytes = _ensure_comments_content_type(content_types_bytes, comments_part_path)

            if comments_part_path in names:
                comments_root = etree.fromstring(archive.read(comments_part_path), parser=_xml_parser())
            else:
                comments_root = etree.Element(f"{_W}comments", nsmap={"w": W_NS})

            existing_ids = _collect_existing_comment_ids(document_root, comments_root)
            next_id = max(existing_ids, default=-1) + 1

            entries = _build_paragraph_entries(body)
            anchors: list[AnnotationAnchor] = []
            anchored_count = 0
            fallback_count = 0

            for finding in normalized_findings:
                para_idx, char_span, strategy, matched_text = _locate_finding(finding, entries, body)
                comment_id = next_id
                next_id += 1

                _anchor_comment_on_paragraph(entries[para_idx].element, comment_id, char_span)
                comment_lines = _format_comment_lines(finding, strategy)
                comments_root.append(
                    _build_comment_element(
                        comment_id,
                        comment_lines,
                        author=clean_author,
                        initials=clean_initials,
                        date_iso=ts,
                    )
                )
                anchors.append(
                    AnnotationAnchor(
                        comment_id=comment_id,
                        strategy=strategy,
                        paragraph_index=para_idx,
                        matched_text=matched_text,
                    )
                )
                if strategy == "fallback":
                    fallback_count += 1
                else:
                    anchored_count += 1

            updated_doc_bytes = etree.tostring(
                document_root, xml_declaration=True, encoding="UTF-8", standalone=True
            )
            updated_comments_bytes = etree.tostring(
                comments_root, xml_declaration=True, encoding="UTF-8", standalone=True
            )

            overrides: dict[str, bytes] = {
                "word/document.xml": updated_doc_bytes,
                comments_part_path: updated_comments_bytes,
                rels_path: updated_rels_bytes,
                "[Content_Types].xml": updated_ct_bytes,
            }

            out_buf = io.BytesIO()
            written: set[str] = set()
            with zipfile.ZipFile(out_buf, "w", zipfile.ZIP_DEFLATED) as out_zip:
                for info in archive.infolist():
                    if info.filename in overrides:
                        if info.filename not in written:
                            out_zip.writestr(info.filename, overrides[info.filename])
                            written.add(info.filename)
                    else:
                        out_zip.writestr(_clean_zip_info(info), archive.read(info.filename))
                for path, payload in overrides.items():
                    if path not in written:
                        out_zip.writestr(path, payload)

            return AnnotationResult(
                docx_bytes=out_buf.getvalue(),
                comments_added=len(anchors),
                anchored_count=anchored_count,
                fallback_count=fallback_count,
                anchors=tuple(anchors),
            )
    except DocxAnnotationError:
        raise
    except (zipfile.BadZipFile, etree.XMLSyntaxError, KeyError, ValueError, OSError) as exc:
        logger.warning("DOCX annotation failed: %s", type(exc).__name__)
        raise DocxAnnotationError(extract_service.UNREADABLE_DOCX) from exc
