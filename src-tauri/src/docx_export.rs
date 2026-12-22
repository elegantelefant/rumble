//! ABOUTME: Converts drafted legal Markdown text into styled OOXML (.docx) bytes.
//! ABOUTME: Emits real Word headings, bold/italic runs, bullet/numbered lists, and legal page margins.

use std::io::Cursor;

use docx_rs::{
    AbstractNumbering, BorderType, BreakType, Docx, IndentLevel, Level, LevelJc, LevelOverride,
    LevelText, LineSpacing, LineSpacingType, NumberFormat, Numbering, NumberingId, PageMargin,
    Paragraph, ParagraphBorder, ParagraphBorderPosition, ParagraphBorders, Run, RunFonts,
    SpecialIndentType, Start, Style, StyleType, Table, TableCell, TableRow, WidthType,
};

const BODY_FONT: &str = "Calibri";
const CODE_FONT: &str = "Consolas";
/// 11 pt in OOXML half-points.
const BODY_SIZE_HALF_PT: usize = 22;
/// 1 inch = 1440 twips (standard clean legal document margins).
const PAGE_MARGIN_TWIPS: i32 = 1440;
const HEADER_FOOTER_MARGIN_TWIPS: i32 = 720;

/// `docx-rs` always emits `abstractNumId = 1` and `numId = 1` by default, so
/// our custom numbering definitions start at 2.
const BULLET_ABSTRACT_NUM_ID: usize = 2;
const BULLET_NUM_ID: usize = 2;
const ORDERED_ABSTRACT_NUM_ID: usize = 3;
const FIRST_ORDERED_NUM_ID: usize = 3;

const DEFAULT_FILENAME_STEM: &str = "draft";
const MAX_FILENAME_STEM_CHARS: usize = 80;

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, PartialEq, Eq)]
enum Block {
    Heading {
        level: u8,
        text: String,
    },
    Paragraph {
        lines: Vec<String>,
    },
    BulletItem {
        level: usize,
        text: String,
    },
    OrderedItem {
        level: usize,
        start: usize,
        text: String,
    },
    Blockquote {
        lines: Vec<String>,
    },
    CodeBlock {
        lines: Vec<String>,
    },
    Table {
        rows: Vec<Vec<String>>,
    },
    HorizontalRule,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct InlineStyle {
    bold: bool,
    italic: bool,
    code: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StyledSpan {
    text: String,
    style: InlineStyle,
}

/// Builds a styled OOXML `.docx` ZIP archive from Markdown text.
pub fn markdown_to_docx_bytes(markdown: &str) -> Result<Vec<u8>, String> {
    let docx = build_docx(markdown);
    let mut buffer = Cursor::new(Vec::new());
    docx.build()
        .pack(&mut buffer)
        .map_err(|e| format!("failed to write docx: {}", e))?;
    Ok(buffer.into_inner())
}

/// Picks a safe default `.docx` filename for the Save dialog.
/// Prefers the first Markdown heading in the draft, falls back to the caller's
/// template/document title, and finally to `"draft.docx"`.
pub fn suggested_docx_filename(title: Option<&str>, markdown: &str) -> String {
    let stem = extract_markdown_title(markdown)
        .as_deref()
        .and_then(sanitize_filename_stem)
        .or_else(|| title.and_then(sanitize_filename_stem))
        .unwrap_or_else(|| DEFAULT_FILENAME_STEM.to_string());
    format!("{stem}.docx")
}

fn extract_markdown_title(markdown: &str) -> Option<String> {
    let normalized = markdown.replace("\r\n", "\n");
    for line in normalized.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((_, heading)) = parse_atx_heading(trimmed) {
            let plain = plain_text_from_inline(&heading);
            if !plain.trim().is_empty() {
                return Some(plain);
            }
        }
        break;
    }
    None
}

pub(crate) fn sanitize_filename_stem(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let without_ext = strip_docx_extension(trimmed);
    let mut cleaned = String::with_capacity(without_ext.len());
    let mut prev_was_space = false;

    for ch in without_ext.chars() {
        let forbidden = ch.is_control()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if forbidden || ch.is_whitespace() {
            if !cleaned.is_empty() && !prev_was_space {
                cleaned.push(' ');
                prev_was_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_was_space = false;
        }
    }

    let cleaned = cleaned.trim_matches(|c: char| c == ' ' || c == '.' || c == '-');
    if cleaned.is_empty() {
        return None;
    }

    let truncated: String = cleaned
        .chars()
        .take(MAX_FILENAME_STEM_CHARS)
        .collect::<String>()
        .trim_end_matches(|c: char| c == ' ' || c == '.' || c == '-')
        .to_string();

    if truncated.is_empty() {
        return None;
    }

    let upper = truncated.to_ascii_uppercase();
    let base = upper.split('.').next().unwrap_or(&upper);
    if WINDOWS_RESERVED_NAMES.contains(&base) {
        return None;
    }

    Some(truncated)
}

fn strip_docx_extension(name: &str) -> &str {
    if name.len() >= 5 && name[name.len() - 5..].eq_ignore_ascii_case(".docx") {
        &name[..name.len() - 5]
    } else {
        name
    }
}

fn build_docx(markdown: &str) -> Docx {
    let blocks = parse_blocks(markdown);

    let mut docx = Docx::new()
        .page_margin(
            PageMargin::new()
                .top(PAGE_MARGIN_TWIPS)
                .bottom(PAGE_MARGIN_TWIPS)
                .left(PAGE_MARGIN_TWIPS)
                .right(PAGE_MARGIN_TWIPS)
                .header(HEADER_FOOTER_MARGIN_TWIPS)
                .footer(HEADER_FOOTER_MARGIN_TWIPS)
                .gutter(0),
        )
        .default_fonts(body_run_fonts())
        .default_size(BODY_SIZE_HALF_PT)
        .default_line_spacing(
            LineSpacing::new()
                .line_rule(LineSpacingType::Auto)
                .line(276)
                .after(120),
        )
        .add_style(heading_style("Heading1", "heading 1", 32, "132C35", 240, 120, 0))
        .add_style(heading_style("Heading2", "heading 2", 26, "132C35", 200, 80, 1))
        .add_style(heading_style("Heading3", "heading 3", 24, "1F3C46", 160, 60, 2))
        .add_style(heading_style("Heading4", "heading 4", 22, "1F3C46", 120, 40, 3))
        .add_style(list_paragraph_style())
        .add_abstract_numbering(bullet_abstract_numbering())
        .add_numbering(Numbering::new(BULLET_NUM_ID, BULLET_ABSTRACT_NUM_ID))
        .add_abstract_numbering(ordered_abstract_numbering());

    if blocks.is_empty() {
        return docx.add_paragraph(Paragraph::new());
    }

    let mut next_ordered_num_id = FIRST_ORDERED_NUM_ID;
    let mut active_ordered_num_id: Option<usize> = None;
    let mut saw_ordered_level0 = false;

    for block in blocks {
        match block {
            Block::OrderedItem { level, start, text } => {
                let start_new_list =
                    active_ordered_num_id.is_none() || (level == 0 && start == 1 && saw_ordered_level0);
                let num_id = if start_new_list {
                    let id = next_ordered_num_id;
                    next_ordered_num_id += 1;
                    let numbering = Numbering::new(id, ORDERED_ABSTRACT_NUM_ID)
                        .add_override(LevelOverride::new(0).start(start));
                    docx = docx.add_numbering(numbering);
                    active_ordered_num_id = Some(id);
                    saw_ordered_level0 = level == 0;
                    id
                } else {
                    if level == 0 {
                        saw_ordered_level0 = true;
                    }
                    active_ordered_num_id.unwrap()
                };

                let paragraph = styled_paragraph_from_lines(&[text])
                    .style("ListParagraph")
                    .numbering(NumberingId::new(num_id), IndentLevel::new(level))
                    .line_spacing(
                        LineSpacing::new()
                            .line_rule(LineSpacingType::Auto)
                            .line(276)
                            .after(80),
                    );
                docx = docx.add_paragraph(paragraph);
            }
            Block::BulletItem { level, text } => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let paragraph = styled_paragraph_from_lines(&[text])
                    .style("ListParagraph")
                    .numbering(NumberingId::new(BULLET_NUM_ID), IndentLevel::new(level))
                    .line_spacing(
                        LineSpacing::new()
                            .line_rule(LineSpacingType::Auto)
                            .line(276)
                            .after(80),
                    );
                docx = docx.add_paragraph(paragraph);
            }
            Block::Heading { level, text } => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let (style_id, outline) = match level {
                    1 => ("Heading1", 0),
                    2 => ("Heading2", 1),
                    3 => ("Heading3", 2),
                    _ => ("Heading4", 3),
                };
                let paragraph = styled_paragraph_from_lines(&[text])
                    .style(style_id)
                    .outline_lvl(outline)
                    .keep_next(true);
                docx = docx.add_paragraph(paragraph);
            }
            Block::Paragraph { lines } => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let paragraph = styled_paragraph_from_lines(&lines).line_spacing(
                    LineSpacing::new()
                        .line_rule(LineSpacingType::Auto)
                        .line(276)
                        .after(120),
                );
                docx = docx.add_paragraph(paragraph);
            }
            Block::Blockquote { lines } => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let paragraph = styled_paragraph_with_base_style(
                    &lines,
                    InlineStyle {
                        bold: false,
                        italic: true,
                        code: false,
                    },
                )
                .indent(Some(720), None, Some(360), None)
                .line_spacing(
                    LineSpacing::new()
                        .line_rule(LineSpacingType::Auto)
                        .line(276)
                        .after(120),
                );
                docx = docx.add_paragraph(paragraph);
            }
            Block::CodeBlock { lines } => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let mut paragraph = Paragraph::new()
                    .indent(Some(360), None, Some(360), None)
                    .line_spacing(
                        LineSpacing::new()
                            .line_rule(LineSpacingType::Auto)
                            .line(240)
                            .after(120),
                    );
                for (idx, line) in lines.iter().enumerate() {
                    if idx > 0 {
                        paragraph = paragraph.add_run(Run::new().add_break(BreakType::TextWrapping));
                    }
                    paragraph = paragraph.add_run(
                        Run::new()
                            .add_text(line)
                            .fonts(code_run_fonts())
                            .size(20),
                    );
                }
                docx = docx.add_paragraph(paragraph);
            }
            Block::Table { rows } => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let table_rows: Vec<TableRow> = rows
                    .into_iter()
                    .enumerate()
                    .map(|(row_idx, cells)| {
                        let base_style = InlineStyle {
                            bold: row_idx == 0,
                            italic: false,
                            code: false,
                        };
                        let table_cells: Vec<TableCell> = cells
                            .into_iter()
                            .map(|cell_text| {
                                TableCell::new().add_paragraph(
                                    styled_paragraph_with_base_style(&[cell_text], base_style.clone())
                                        .line_spacing(
                                            LineSpacing::new()
                                                .line_rule(LineSpacingType::Auto)
                                                .line(240)
                                                .after(40),
                                        ),
                                )
                            })
                            .collect();
                        TableRow::new(table_cells)
                    })
                    .collect();
                let table = Table::new(table_rows).width(9360, WidthType::Dxa);
                docx = docx.add_table(table);
            }
            Block::HorizontalRule => {
                active_ordered_num_id = None;
                saw_ordered_level0 = false;
                let rule = Paragraph::new()
                    .set_borders(
                        ParagraphBorders::new().set(
                            ParagraphBorder::new(ParagraphBorderPosition::Bottom)
                                .val(BorderType::Single)
                                .size(6)
                                .space(1)
                                .color("B7D1D9"),
                        ),
                    )
                    .line_spacing(LineSpacing::new().before(60).after(120));
                docx = docx.add_paragraph(rule);
            }
        }
    }

    docx
}

fn body_run_fonts() -> RunFonts {
    RunFonts::new()
        .ascii(BODY_FONT)
        .hi_ansi(BODY_FONT)
        .cs(BODY_FONT)
}

fn code_run_fonts() -> RunFonts {
    RunFonts::new()
        .ascii(CODE_FONT)
        .hi_ansi(CODE_FONT)
        .cs(CODE_FONT)
}

fn heading_style(
    style_id: &str,
    name: &str,
    size_half_pt: usize,
    color: &str,
    before: u32,
    after: u32,
    outline_lvl: usize,
) -> Style {
    Style::new(style_id, StyleType::Paragraph)
        .name(name)
        .based_on("Normal")
        .next("Normal")
        .q_format(true)
        .bold()
        .size(size_half_pt)
        .color(color)
        .fonts(body_run_fonts())
        .outline_lvl(outline_lvl)
        .line_spacing(
            LineSpacing::new()
                .line_rule(LineSpacingType::Auto)
                .line(276)
                .before(before)
                .after(after),
        )
}

fn list_paragraph_style() -> Style {
    Style::new("ListParagraph", StyleType::Paragraph)
        .name("List Paragraph")
        .based_on("Normal")
        .q_format(true)
        .fonts(body_run_fonts())
        .line_spacing(
            LineSpacing::new()
                .line_rule(LineSpacingType::Auto)
                .line(276)
                .after(80),
        )
}

fn bullet_abstract_numbering() -> AbstractNumbering {
    AbstractNumbering::new(BULLET_ABSTRACT_NUM_ID)
        .add_level(
            Level::new(
                0,
                Start::new(1),
                NumberFormat::new("bullet"),
                LevelText::new("•"),
                LevelJc::new("left"),
            )
            .indent(Some(720), Some(SpecialIndentType::Hanging(360)), None, None),
        )
        .add_level(
            Level::new(
                1,
                Start::new(1),
                NumberFormat::new("bullet"),
                LevelText::new("◦"),
                LevelJc::new("left"),
            )
            .indent(Some(1440), Some(SpecialIndentType::Hanging(360)), None, None),
        )
        .add_level(
            Level::new(
                2,
                Start::new(1),
                NumberFormat::new("bullet"),
                LevelText::new("▪"),
                LevelJc::new("left"),
            )
            .indent(Some(2160), Some(SpecialIndentType::Hanging(360)), None, None),
        )
}

fn ordered_abstract_numbering() -> AbstractNumbering {
    AbstractNumbering::new(ORDERED_ABSTRACT_NUM_ID)
        .add_level(
            Level::new(
                0,
                Start::new(1),
                NumberFormat::new("decimal"),
                LevelText::new("%1."),
                LevelJc::new("left"),
            )
            .indent(Some(720), Some(SpecialIndentType::Hanging(360)), None, None),
        )
        .add_level(
            Level::new(
                1,
                Start::new(1),
                NumberFormat::new("lowerLetter"),
                LevelText::new("(%2)"),
                LevelJc::new("left"),
            )
            .indent(Some(1440), Some(SpecialIndentType::Hanging(360)), None, None),
        )
        .add_level(
            Level::new(
                2,
                Start::new(1),
                NumberFormat::new("lowerRoman"),
                LevelText::new("(%3)"),
                LevelJc::new("left"),
            )
            .indent(Some(2160), Some(SpecialIndentType::Hanging(360)), None, None),
        )
}

fn styled_paragraph_from_lines(lines: &[String]) -> Paragraph {
    styled_paragraph_with_base_style(lines, InlineStyle::default())
}

fn styled_paragraph_with_base_style(lines: &[String], base: InlineStyle) -> Paragraph {
    let mut paragraph = Paragraph::new();
    for (idx, line) in lines.iter().enumerate() {
        if idx > 0 {
            paragraph = paragraph.add_run(Run::new().add_break(BreakType::TextWrapping));
        }
        let spans = parse_inline(line, &base);
        for span in spans {
            if span.text.is_empty() {
                continue;
            }
            let mut run = Run::new().add_text(span.text);
            if span.style.bold {
                run = run.bold();
            }
            if span.style.italic {
                run = run.italic();
            }
            if span.style.code {
                run = run.fonts(code_run_fonts()).size(20);
            }
            paragraph = paragraph.add_run(run);
        }
    }
    paragraph
}

// --- Block Markdown parser ---

fn parse_blocks(markdown: &str) -> Vec<Block> {
    let normalized = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let mut blocks = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // Fenced code block (``` or ~~~)
        if let Some(fence) = parse_code_fence(trimmed) {
            i += 1;
            let mut code_lines = Vec::new();
            while i < lines.len() {
                if lines[i].trim().starts_with(fence) {
                    i += 1;
                    break;
                }
                code_lines.push(lines[i].to_string());
                i += 1;
            }
            if !code_lines.is_empty() {
                blocks.push(Block::CodeBlock { lines: code_lines });
            }
            continue;
        }

        // ATX Heading (# .. ######)
        if let Some((level, text)) = parse_atx_heading(trimmed) {
            blocks.push(Block::Heading { level, text });
            i += 1;
            continue;
        }

        // Horizontal rule (---, ***, ___)
        if is_horizontal_rule(trimmed) {
            blocks.push(Block::HorizontalRule);
            i += 1;
            continue;
        }

        // Markdown pipe table (header row + separator row)
        if i + 1 < lines.len()
            && looks_like_table_row(trimmed)
            && is_table_separator(lines[i + 1].trim())
        {
            let mut rows = vec![split_table_row(trimmed)];
            i += 2;
            while i < lines.len() && looks_like_table_row(lines[i].trim()) {
                rows.push(split_table_row(lines[i].trim()));
                i += 1;
            }
            blocks.push(Block::Table { rows });
            continue;
        }

        // Bullet list item
        if let Some((level, text)) = parse_bullet_item(line) {
            blocks.push(Block::BulletItem { level, text });
            i += 1;
            continue;
        }

        // Ordered list item
        if let Some((level, start, text)) = parse_ordered_item(line) {
            blocks.push(Block::OrderedItem { level, start, text });
            i += 1;
            continue;
        }

        // Blockquote
        if let Some(first_quote) = strip_blockquote_prefix(trimmed) {
            let mut quote_lines = vec![first_quote.to_string()];
            i += 1;
            while i < lines.len() {
                let next_trimmed = lines[i].trim();
                if let Some(q) = strip_blockquote_prefix(next_trimmed) {
                    quote_lines.push(q.to_string());
                    i += 1;
                } else {
                    break;
                }
            }
            blocks.push(Block::Blockquote { lines: quote_lines });
            continue;
        }

        // Setext heading (single line followed by === or ---)
        if i + 1 < lines.len() {
            if let Some(level) = parse_setext_underline(lines[i + 1].trim()) {
                blocks.push(Block::Heading {
                    level,
                    text: trimmed.to_string(),
                });
                i += 2;
                continue;
            }
        }

        // Normal paragraph (group consecutive plain lines until blank or block boundary)
        let mut para_lines = vec![trimmed.to_string()];
        i += 1;
        while i < lines.len() {
            let next_raw = lines[i];
            let next_trimmed = next_raw.trim();
            if next_trimmed.is_empty()
                || parse_code_fence(next_trimmed).is_some()
                || parse_atx_heading(next_trimmed).is_some()
                || is_horizontal_rule(next_trimmed)
                || parse_bullet_item(next_raw).is_some()
                || parse_ordered_item(next_raw).is_some()
                || strip_blockquote_prefix(next_trimmed).is_some()
                || (i + 1 < lines.len()
                    && looks_like_table_row(next_trimmed)
                    && is_table_separator(lines[i + 1].trim()))
            {
                break;
            }
            para_lines.push(next_trimmed.to_string());
            i += 1;
        }
        blocks.push(Block::Paragraph { lines: para_lines });
    }

    blocks
}

fn parse_code_fence(trimmed: &str) -> Option<&'static str> {
    if trimmed.starts_with("```") {
        Some("```")
    } else if trimmed.starts_with("~~~") {
        Some("~~~")
    } else {
        None
    }
}

fn parse_atx_heading(trimmed: &str) -> Option<(u8, String)> {
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let content = rest.trim().trim_end_matches('#').trim();
    if content.is_empty() {
        return None;
    }
    Some((hashes as u8, content.to_string()))
}

fn parse_setext_underline(trimmed: &str) -> Option<u8> {
    if trimmed.len() < 3 {
        return None;
    }
    if trimmed.bytes().all(|b| b == b'=') {
        Some(1)
    } else if trimmed.bytes().all(|b| b == b'-') {
        Some(2)
    } else {
        None
    }
}

fn is_horizontal_rule(trimmed: &str) -> bool {
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.len() < 3 {
        return false;
    }
    let first = compact.chars().next().unwrap();
    matches!(first, '-' | '*' | '_') && compact.chars().all(|c| c == first)
}

fn leading_indent_level(line: &str) -> (usize, &str) {
    let mut spaces = 0usize;
    let mut byte_idx = 0usize;
    for (idx, ch) in line.char_indices() {
        match ch {
            ' ' => spaces += 1,
            '\t' => spaces += 4,
            _ => {
                byte_idx = idx;
                break;
            }
        }
        byte_idx = idx + ch.len_utf8();
    }
    let level = (spaces / 2).min(2);
    (level, &line[byte_idx..])
}

fn parse_bullet_item(line: &str) -> Option<(usize, String)> {
    let (level, rest) = leading_indent_level(line);
    let after_marker = rest
        .strip_prefix("- ")
        .or_else(|| rest.strip_prefix("* "))
        .or_else(|| rest.strip_prefix("+ "))
        .or_else(|| rest.strip_prefix("• "))
        .or_else(|| rest.strip_prefix("-\t"))
        .or_else(|| rest.strip_prefix("*\t"))
        .or_else(|| rest.strip_prefix("•\t"))?;
    let text = after_marker.trim();
    if text.is_empty() {
        return None;
    }
    Some((level, text.to_string()))
}

fn parse_ordered_item(line: &str) -> Option<(usize, usize, String)> {
    let (level, rest) = leading_indent_level(line);
    let digit_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digit_len == 0 || digit_len > 4 {
        return None;
    }
    let start: usize = rest[..digit_len].parse().ok()?;
    let after_digits = &rest[digit_len..];
    let after_delim = after_digits
        .strip_prefix(". ")
        .or_else(|| after_digits.strip_prefix(") "))
        .or_else(|| after_digits.strip_prefix(".\t"))
        .or_else(|| after_digits.strip_prefix(")\t"))?;
    let text = after_delim.trim();
    if text.is_empty() {
        return None;
    }
    Some((level, start, text.to_string()))
}

fn strip_blockquote_prefix(trimmed: &str) -> Option<&str> {
    if let Some(rest) = trimmed.strip_prefix("> ") {
        Some(rest.trim())
    } else if trimmed == ">" {
        Some("")
    } else {
        None
    }
}

fn looks_like_table_row(trimmed: &str) -> bool {
    trimmed.contains('|') && trimmed.trim_matches('|').contains('|')
}

fn is_table_separator(trimmed: &str) -> bool {
    if !trimmed.contains('|') || !trimmed.contains('-') {
        return false;
    }
    let cells = split_table_row(trimmed);
    !cells.is_empty()
        && cells.iter().all(|cell| {
            let c = cell.trim();
            !c.is_empty() && c.chars().all(|ch| matches!(ch, '-' | ':' | ' ')) && c.contains('-')
        })
}

fn split_table_row(trimmed: &str) -> Vec<String> {
    let inner = trimmed.trim().trim_start_matches('|').trim_end_matches('|');
    inner.split('|').map(|cell| cell.trim().to_string()).collect()
}

// --- Inline Markdown parser ---

fn plain_text_from_inline(input: &str) -> String {
    parse_inline(input, &InlineStyle::default())
        .into_iter()
        .map(|s| s.text)
        .collect()
}

fn parse_inline(input: &str, base: &InlineStyle) -> Vec<StyledSpan> {
    let mut out = Vec::new();
    let mut plain = String::new();
    let bytes = input.as_bytes();
    let len = input.len();
    let mut i = 0;

    let flush_plain = |plain: &mut String, out: &mut Vec<StyledSpan>, style: &InlineStyle| {
        if !plain.is_empty() {
            out.push(StyledSpan {
                text: std::mem::take(plain),
                style: style.clone(),
            });
        }
    };

    while i < len {
        // Backslash escape for Markdown punctuation
        if bytes[i] == b'\\' && i + 1 < len {
            let next = bytes[i + 1] as char;
            if matches!(
                next,
                '\\' | '*' | '_' | '#' | '`' | '[' | ']' | '(' | ')' | '~' | '>' | '-' | '+'
            ) {
                plain.push(next);
                i += 2;
                continue;
            }
        }

        // Inline code: `code`
        if bytes[i] == b'`' {
            if let Some(rel_end) = input[i + 1..].find('`') {
                let code_text = &input[i + 1..i + 1 + rel_end];
                if !code_text.is_empty() {
                    flush_plain(&mut plain, &mut out, base);
                    let mut style = base.clone();
                    style.code = true;
                    out.push(StyledSpan {
                        text: code_text.to_string(),
                        style,
                    });
                    i = i + 2 + rel_end;
                    continue;
                }
            }
        }

        // Markdown link: [label](url) -- leaves legal placeholders like [Company Name] intact
        if bytes[i] == b'[' {
            if let Some((label, next_i)) = parse_markdown_link(input, i) {
                flush_plain(&mut plain, &mut out, base);
                out.extend(parse_inline(label, base));
                i = next_i;
                continue;
            }
        }

        // Bold + Italic: ***text*** or ___text___
        if input[i..].starts_with("***") {
            if let Some(end) = find_closing_delimiter(input, i + 3, "***") {
                flush_plain(&mut plain, &mut out, base);
                let mut style = base.clone();
                style.bold = true;
                style.italic = true;
                out.extend(parse_inline(&input[i + 3..end], &style));
                i = end + 3;
                continue;
            }
        }
        if input[i..].starts_with("___") && is_word_boundary_before(input, i) {
            if let Some(end) = find_closing_underscore_delimiter(input, i + 3, "___") {
                flush_plain(&mut plain, &mut out, base);
                let mut style = base.clone();
                style.bold = true;
                style.italic = true;
                out.extend(parse_inline(&input[i + 3..end], &style));
                i = end + 3;
                continue;
            }
        }

        // Bold: **text** or __text__
        if input[i..].starts_with("**") {
            if let Some(end) = find_closing_delimiter(input, i + 2, "**") {
                flush_plain(&mut plain, &mut out, base);
                let mut style = base.clone();
                style.bold = true;
                out.extend(parse_inline(&input[i + 2..end], &style));
                i = end + 2;
                continue;
            }
        }
        if input[i..].starts_with("__") && is_word_boundary_before(input, i) {
            if let Some(end) = find_closing_underscore_delimiter(input, i + 2, "__") {
                flush_plain(&mut plain, &mut out, base);
                let mut style = base.clone();
                style.bold = true;
                out.extend(parse_inline(&input[i + 2..end], &style));
                i = end + 2;
                continue;
            }
        }

        // Italic: *text* or _text_
        if bytes[i] == b'*' && !input[i..].starts_with("**") {
            if let Some(end) = find_closing_single_star(input, i + 1) {
                flush_plain(&mut plain, &mut out, base);
                let mut style = base.clone();
                style.italic = true;
                out.extend(parse_inline(&input[i + 1..end], &style));
                i = end + 1;
                continue;
            }
        }
        if bytes[i] == b'_'
            && !input[i..].starts_with("__")
            && is_word_boundary_before(input, i)
        {
            if let Some(end) = find_closing_underscore_delimiter(input, i + 1, "_") {
                flush_plain(&mut plain, &mut out, base);
                let mut style = base.clone();
                style.italic = true;
                out.extend(parse_inline(&input[i + 1..end], &style));
                i = end + 1;
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        plain.push(ch);
        i += ch.len_utf8();
    }

    flush_plain(&mut plain, &mut out, base);
    out
}

fn parse_markdown_link(input: &str, start: usize) -> Option<(&str, usize)> {
    let rest = &input[start + 1..];
    let close_bracket = rest.find(']')?;
    let label = &rest[..close_bracket];
    if label.is_empty() || label.contains('[') {
        return None;
    }
    let after_bracket = &rest[close_bracket + 1..];
    if !after_bracket.starts_with('(') {
        return None;
    }
    let close_paren = after_bracket[1..].find(')')?;
    let url = &after_bracket[1..1 + close_paren];
    if url.is_empty() || url.chars().any(char::is_whitespace) {
        return None;
    }
    let next_idx = start + 1 + close_bracket + 1 + 1 + close_paren + 1;
    Some((label, next_idx))
}

fn is_word_boundary_before(input: &str, idx: usize) -> bool {
    match input[..idx].chars().next_back() {
        None => true,
        Some(ch) => !ch.is_alphanumeric(),
    }
}

fn is_word_boundary_after(input: &str, idx: usize) -> bool {
    match input[idx..].chars().next() {
        None => true,
        Some(ch) => !ch.is_alphanumeric(),
    }
}

fn find_closing_delimiter(input: &str, content_start: usize, delim: &str) -> Option<usize> {
    let rest = &input[content_start..];
    // Opening delimiter must not be immediately followed by whitespace.
    let first = rest.chars().next()?;
    if first.is_whitespace() {
        return None;
    }

    let mut search_from = content_start;
    while let Some(rel) = input[search_from..].find(delim) {
        let mut pos = search_from + rel;
        // When `**bold *italic***` ends with a 3-star run, the first `*` closes the
        // inner italic and the trailing `**` closes the outer bold.
        if delim == "**" {
            let run_len = input[pos..].bytes().take_while(|&b| b == b'*').count();
            if run_len > 2 {
                pos += run_len - 2;
            }
        }
        if pos > content_start {
            let prev = input[..pos].chars().next_back();
            let escaped = prev == Some('\\');
            let ends_with_space = prev.is_some_and(char::is_whitespace);
            if !escaped && !ends_with_space {
                return Some(pos);
            }
        }
        search_from = pos + delim.len();
    }
    None
}

fn find_closing_single_star(input: &str, content_start: usize) -> Option<usize> {
    let rest = &input[content_start..];
    let first = rest.chars().next()?;
    if first.is_whitespace() || first == '*' {
        return None;
    }

    let mut pos = content_start;
    let bytes = input.as_bytes();
    while pos < input.len() {
        if bytes[pos] == b'*' {
            // Skip `**` sequences (nested bold inside italic) so `*a **b** c*` works.
            if input[pos..].starts_with("**") {
                pos += 2;
                continue;
            }
            if pos > content_start {
                let prev = input[..pos].chars().next_back();
                let escaped = prev == Some('\\');
                let ends_with_space = prev.is_some_and(char::is_whitespace);
                if !escaped && !ends_with_space {
                    return Some(pos);
                }
            }
        }
        let ch = input[pos..].chars().next().unwrap();
        pos += ch.len_utf8();
    }
    None
}

fn find_closing_underscore_delimiter(
    input: &str,
    content_start: usize,
    delim: &str,
) -> Option<usize> {
    let rest = &input[content_start..];
    let first = rest.chars().next()?;
    if first.is_whitespace() {
        return None;
    }

    let mut search_from = content_start;
    while let Some(rel) = input[search_from..].find(delim) {
        let pos = search_from + rel;
        let after = pos + delim.len();
        if pos > content_start && is_word_boundary_after(input, after) {
            let prev = input[..pos].chars().next_back();
            let escaped = prev == Some('\\');
            let ends_with_space = prev.is_some_and(char::is_whitespace);
            if !escaped && !ends_with_space {
                return Some(pos);
            }
        }
        search_from = pos + 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_CONTRACT_MARKDOWN: &str = "\
# EMPLOYMENT AGREEMENT

This Employment Agreement (**\"Agreement\"**) is entered into as of *1 January 2025* between **Acme Pte Ltd** (\"Employer\") and **Jane Doe** (\"Employee\").

## 1. Position and Duties

The Employee shall serve as **Senior Software Engineer** and report to the Chief Technology Officer.

### 1.1 Core Responsibilities

- Design and maintain core legal software systems
- Collaborate with *product* and **security** teams
  - Participate in weekly architecture reviews
• Maintain confidentiality of client_matter_records

## 2. Compensation and Benefits

1. **Base Salary:** SGD 120,000 per annum, payable monthly.
2. **Annual Leave:** 18 working days per calendar year.
3. ***Bonus:*** Discretionary performance bonus at Employer's sole discretion.

---

> Note: Review governing law clause for [Jurisdiction] before execution.

## 3. Signatures

| Party | Name |
| --- | --- |
| Employer | Acme Pte Ltd |
| Employee | Jane Doe |
";

    fn round_trip_xml_parts(markdown: &str) -> (String, String, String) {
        let bytes = markdown_to_docx_bytes(markdown).expect("markdown_to_docx_bytes should succeed");
        // Valid ZIP archive starts with PK\x03\x04
        assert!(bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04]), "output must be a valid zip archive");

        // Round-trip through docx-rs's ZIP + XML reader to prove valid OOXML packaging
        let parsed = docx_rs::read_docx(&bytes).expect("generated .docx must round-trip cleanly");
        let built = parsed.build();
        let document_xml =
            String::from_utf8(built.document).expect("word/document.xml must be valid UTF-8");
        let styles_xml =
            String::from_utf8(built.styles).expect("word/styles.xml must be valid UTF-8");
        let numbering_xml =
            String::from_utf8(built.numberings).expect("word/numbering.xml must be valid UTF-8");
        (document_xml, styles_xml, numbering_xml)
    }

    #[test]
    fn converts_contract_markdown_to_styled_ooxml_with_zero_raw_markdown_markers() {
        let (document_xml, styles_xml, numbering_xml) =
            round_trip_xml_parts(SAMPLE_CONTRACT_MARKDOWN);

        // Styled headings emitted in both styles.xml and document.xml
        assert!(styles_xml.contains(r#"w:styleId="Heading1""#), "Heading1 style missing");
        assert!(styles_xml.contains(r#"w:styleId="Heading2""#), "Heading2 style missing");
        assert!(styles_xml.contains(r#"w:styleId="Heading3""#), "Heading3 style missing");
        assert!(
            document_xml.contains(r#"<w:pStyle w:val="Heading1""#),
            "Heading1 paragraph style missing from document.xml"
        );
        assert!(
            document_xml.contains(r#"<w:pStyle w:val="Heading2""#),
            "Heading2 paragraph style missing from document.xml"
        );
        assert!(
            document_xml.contains(r#"<w:pStyle w:val="Heading3""#),
            "Heading3 paragraph style missing from document.xml"
        );

        // Bold and italic runs emitted
        assert!(document_xml.contains("<w:b />") || document_xml.contains("<w:b/>"), "bold run missing");
        assert!(document_xml.contains("<w:i />") || document_xml.contains("<w:i/>"), "italic run missing");

        // Bullet and numbered lists emitted with Word numbering XML
        assert!(document_xml.contains("<w:numPr>"), "list numbering properties missing");
        assert!(numbering_xml.contains(r#"w:val="bullet""#), "bullet numbering definition missing");
        assert!(numbering_xml.contains(r#"w:val="decimal""#), "decimal numbering definition missing");

        // Clean 1-inch legal margins (1440 twips)
        assert!(
            document_xml.contains(r#"w:top="1440""#)
                && document_xml.contains(r#"w:left="1440""#)
                && document_xml.contains(r#"w:bottom="1440""#)
                && document_xml.contains(r#"w:right="1440""#),
            "1-inch legal page margins missing from document.xml"
        );

        // Legal text and placeholders preserved intact
        assert!(document_xml.contains("EMPLOYMENT AGREEMENT"));
        assert!(document_xml.contains("Acme Pte Ltd"));
        assert!(document_xml.contains("client_matter_records"));
        assert!(document_xml.contains("[Jurisdiction]"));
        assert!(document_xml.contains("Base Salary:"));

        // Zero raw Markdown syntax left anywhere in document.xml
        for raw_marker in ["**", "###", "## ", "# EMPLOYMENT", "---", "| --- |", "> Note:"] {
            assert!(
                !document_xml.contains(raw_marker),
                "raw Markdown marker {:?} leaked into word/document.xml",
                raw_marker
            );
        }
    }

    #[test]
    fn headings_with_wrapped_bold_emit_zero_raw_markers() {
        let md = "## **2. Confidentiality Obligations**\n\nThe party agrees to keep *all* records secret.";
        let (document_xml, _, _) = round_trip_xml_parts(md);

        assert!(document_xml.contains(r#"<w:pStyle w:val="Heading2""#));
        assert!(document_xml.contains("2. Confidentiality Obligations"));
        assert!(!document_xml.contains("##"));
        assert!(!document_xml.contains("**"));
        assert!(!document_xml.contains("*all*"));
    }

    #[test]
    fn separate_numbered_lists_get_distinct_numbering_instances_restarting_at_one() {
        let md = "\
## First List

1. Alpha
2. Beta

## Second List

1. Gamma
2. Delta
";
        let (document_xml, _, numbering_xml) = round_trip_xml_parts(md);
        assert!(
            document_xml.contains(r#"w:numId w:val="3""#)
                && document_xml.contains(r#"w:numId w:val="4""#),
            "separate ordered lists should receive distinct numIds"
        );
        assert!(
            numbering_xml.contains(r#"w:numId="3""#) && numbering_xml.contains(r#"w:numId="4""#),
            "numbering.xml should declare both ordered list instances"
        );
    }

    #[test]
    fn inline_parser_handles_nested_bold_italic_links_code_and_preserves_placeholders() {
        let spans = parse_inline(
            "See **Clause *4.2*** in [the Schedule](https://example.com) for `[Amount]` and `client_id`.",
            &InlineStyle::default(),
        );
        let joined: String = spans.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(joined, "See Clause 4.2 in the Schedule for [Amount] and client_id.");

        assert!(spans.iter().any(|s| s.text == "Clause " && s.style.bold && !s.style.italic));
        assert!(spans.iter().any(|s| s.text == "4.2" && s.style.bold && s.style.italic));
        assert!(spans.iter().any(|s| s.text == "[Amount]" && s.style.code));
        assert!(spans.iter().any(|s| s.text == "client_id" && s.style.code));
    }

    #[test]
    fn empty_and_whitespace_markdown_still_produces_valid_docx() {
        let (document_xml, _, _) = round_trip_xml_parts("   \n\n  ");
        assert!(document_xml.contains("<w:body>"));
    }

    #[test]
    fn suggested_docx_filename_prefers_heading_then_title_then_draft_and_sanitizes() {
        assert_eq!(
            suggested_docx_filename(Some("Employment Agreement"), "# **Mutual NDA**\n\nBody."),
            "Mutual NDA.docx"
        );
        assert_eq!(
            suggested_docx_filename(Some("Employment Agreement"), "Plain body without heading."),
            "Employment Agreement.docx"
        );
        assert_eq!(
            suggested_docx_filename(Some("Firm NDA.docx"), "Plain body."),
            "Firm NDA.docx"
        );
        assert_eq!(
            suggested_docx_filename(None, "Plain body without heading."),
            "draft.docx"
        );
        assert_eq!(
            suggested_docx_filename(Some("CON"), "Plain body."),
            "draft.docx"
        );
        assert_eq!(
            suggested_docx_filename(Some("../../../etc:passwd?"), "Plain body."),
            "etc passwd.docx"
        );
        assert_eq!(
            suggested_docx_filename(Some("///...---"), "Plain body."),
            "draft.docx"
        );
    }
}
