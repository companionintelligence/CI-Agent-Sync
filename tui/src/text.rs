//! Text from the server, made safe and fitted to the terminal.
//!
//! Everything a response contains is data. [`clean`] turns control characters (C0 but newline
//! and tab, DEL, C1) and bidirectional overrides into U+FFFD, so no escape sequence reaches the
//! terminal and no text can reorder itself on screen; tabs become spaces. ratatui drops control
//! characters too, but silently: replacing them keeps a change visible.
//!
//! [`wrap_line`] word-wraps a styled line to a width, so long lines wrap instead of being cut
//! off; [`truncate`] shortens a label with a visible `…` where a single row must do.

use std::borrow::Cow;

use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// Columns a tab advances to.
pub const TAB_STOP: usize = 4;

fn unsafe_char(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t') || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// Server text as it may be drawn: control characters and bidi overrides become U+FFFD and
/// tabs expand to the next multiple of [`TAB_STOP`]. Borrowed when nothing changes.
pub fn clean(text: &str) -> Cow<'_, str> {
    if !text.chars().any(|c| c == '\t' || c == '\r' || unsafe_char(c)) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len() + 8);
    let mut column = 0usize;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\n' => {
                out.push('\n');
                column = 0;
            }
            // A CRLF line ending is a line ending, not a stray control character.
            '\r' if chars.peek() == Some(&'\n') => {}
            '\t' => {
                let spaces = TAB_STOP - (column % TAB_STOP);
                out.extend(std::iter::repeat_n(' ', spaces));
                column += spaces;
            }
            c if unsafe_char(c) => {
                out.push('\u{FFFD}');
                column += 1;
            }
            c => {
                out.push(c);
                column += UnicodeWidthChar::width(c).unwrap_or(0);
            }
        }
    }
    Cow::Owned(out)
}

/// `text` as one line that is safe to paste into a file or a shell: control characters but
/// tabs (line breaks included), line and paragraph separators and bidi overrides become
/// U+FFFD.
pub fn one_line(text: &str) -> String {
    text.chars().map(|c| if c == '\n' || matches!(c, '\u{2028}' | '\u{2029}') || unsafe_char(c) { '\u{FFFD}' } else { c }).collect()
}

/// [`clean`], owned: for building `Span`s and `Line`s that outlive the payload.
pub fn owned(text: &str) -> String {
    clean(text).into_owned()
}

/// Display width in terminal columns.
pub fn width(text: &str) -> usize {
    UnicodeWidthStr::width(text)
}

/// One row's worth of `text`: cut to `max` columns with a trailing `…` when it is longer.
pub fn truncate(text: &str, max: usize) -> String {
    if width(text) <= max {
        return text.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut out = String::new();
    let mut used = 0;
    for grapheme in text.graphemes(true) {
        let w = width(grapheme);
        if used + w + 1 > max {
            break;
        }
        out.push_str(grapheme);
        used += w;
    }
    out.push('…');
    out
}

/// The end of `text` in `max` columns, after a leading `…` when it is longer: a path keeps the
/// folder it names.
pub fn truncate_start(text: &str, max: usize) -> String {
    if width(text) <= max {
        return text.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let graphemes: Vec<&str> = text.graphemes(true).collect();
    let mut start = graphemes.len();
    let mut used = 1;
    while start > 0 && used + width(graphemes[start - 1]) <= max {
        start -= 1;
        used += width(graphemes[start]);
    }
    format!("…{}", graphemes[start..].concat())
}

/// A command line cut to `max` columns where it tells least: `cd <path> && <command>` loses
/// the start of its path, so the folder and the command stay; any other line loses its end.
pub fn truncate_command(line: &str, max: usize) -> String {
    if width(line) <= max {
        return line.to_string();
    }
    match line.strip_prefix("cd ").and_then(|rest| rest.split_once(" && ")) {
        Some((path, command)) => {
            let tail = format!(" && {command}");
            let room = max.saturating_sub(3 + width(&tail)).max(6);
            truncate(&format!("cd {}{tail}", truncate_start(path, room)), max)
        }
        None => truncate(line, max),
    }
}

/// Plain text split into lines and word-wrapped to `width` columns.
pub fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut out = Vec::new();
    for line in clean(text).split('\n') {
        for wrapped in wrap_line(&Line::from(line.to_string()), width) {
            out.push(wrapped.spans.iter().map(|span| span.content.as_ref()).collect());
        }
    }
    out
}

#[derive(Clone)]
struct Piece {
    text: String,
    style: Style,
    width: usize,
    space: bool,
}

/// Split spans into runs of spaces and non-spaces, keeping each grapheme's style.
fn pieces(spans: &[Span<'_>]) -> Vec<Piece> {
    let mut out: Vec<Piece> = Vec::new();
    for span in spans {
        for grapheme in span.content.graphemes(true) {
            let space = grapheme.chars().all(char::is_whitespace);
            let w = width(grapheme);
            match out.last_mut() {
                Some(last) if last.space == space && last.style == span.style => {
                    last.text.push_str(grapheme);
                    last.width += w;
                }
                _ => out.push(Piece { text: grapheme.to_string(), style: span.style, width: w, space }),
            }
        }
    }
    out
}

/// A styled line word-wrapped to `width` columns. Words longer than a row are split; spaces at
/// a wrap point are dropped, but a line's leading indent is kept. Never returns an empty list.
pub fn wrap_line(line: &Line<'_>, width: usize) -> Vec<Line<'static>> {
    let width = width.max(1);
    let style = line.style;
    let mut rows: Vec<Vec<Span<'static>>> = vec![Vec::new()];
    let mut used = 0usize;
    let all = pieces(&line.spans);
    // Group pieces into words (runs of non-space pieces, possibly in several styles).
    let mut index = 0;
    let mut at_start = true;
    while index < all.len() {
        if all[index].space {
            let piece = &all[index];
            index += 1;
            // No leading spaces on a continuation row; an indent wider than the row goes too.
            if used == 0 && !at_start {
                continue;
            }
            if used + piece.width <= width {
                rows.last_mut().expect("a row").push(Span::styled(piece.text.clone(), piece.style));
                used += piece.width;
            } else if used > 0 {
                rows.push(Vec::new());
                used = 0;
            }
            continue;
        }
        at_start = false;
        let mut end = index;
        let mut word_width = 0;
        while end < all.len() && !all[end].space {
            word_width += all[end].width;
            end += 1;
        }
        if used > 0 && used + word_width > width && word_width <= width {
            // Trailing spaces before the break are dropped; a row that was only an indent is reused.
            let row = rows.last_mut().expect("a row");
            trim_trailing_spaces(row);
            if !row.is_empty() {
                rows.push(Vec::new());
            }
            used = 0;
        }
        for piece in &all[index..end] {
            if used + piece.width <= width {
                rows.last_mut().expect("a row").push(Span::styled(piece.text.clone(), piece.style));
                used += piece.width;
                continue;
            }
            // Split the piece grapheme by grapheme.
            let mut chunk = String::new();
            for grapheme in piece.text.graphemes(true) {
                let w = self::width(grapheme);
                if used + w > width && used > 0 {
                    if !chunk.is_empty() {
                        rows.last_mut().expect("a row").push(Span::styled(std::mem::take(&mut chunk), piece.style));
                    }
                    rows.push(Vec::new());
                    used = 0;
                }
                chunk.push_str(grapheme);
                used += w;
            }
            if !chunk.is_empty() {
                rows.last_mut().expect("a row").push(Span::styled(chunk, piece.style));
            }
        }
        index = end;
    }
    rows.into_iter().map(|spans| Line::from(spans).style(style)).collect()
}

fn trim_trailing_spaces(row: &mut Vec<Span<'static>>) {
    while let Some(last) = row.last_mut() {
        let trimmed = last.content.trim_end().to_string();
        if trimmed.is_empty() {
            row.pop();
        } else {
            if trimmed.len() != last.content.len() {
                last.content = Cow::Owned(trimmed);
            }
            break;
        }
    }
}

/// Rows `lines` take when wrapped to `width`.
pub fn wrapped_height(lines: &[Line<'_>], width: usize) -> usize {
    lines.iter().map(|line| wrap_line(line, width).len()).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(lines: &[Line<'_>]) -> Vec<String> {
        lines.iter().map(|line| line.spans.iter().map(|span| span.content.as_ref()).collect()).collect()
    }

    #[test]
    fn replaces_control_characters_and_bidi_overrides() {
        assert_eq!(clean("plain"), Cow::Borrowed("plain"));
        assert_eq!(clean("a\u{1b}[31mred"), "a\u{FFFD}[31mred");
        assert_eq!(clean("bell\u{7}del\u{7f}c1\u{9b}"), "bell\u{FFFD}del\u{FFFD}c1\u{FFFD}");
        assert_eq!(clean("left\u{202E}right\u{2066}"), "left\u{FFFD}right\u{FFFD}");
        assert_eq!(clean("crlf\r\nline"), "crlf\nline");
        assert_eq!(clean("lone\rreturn"), "lone\u{FFFD}return");
        assert_eq!(clean("a\tb\n\tc"), "a   b\n    c");
    }

    #[test]
    fn cuts_a_command_where_it_tells_least() {
        assert_eq!(truncate_command("cd ~/a/long/path/demo && agentctl status", 40), "cd ~/a/long/path/demo && agentctl status");
        assert_eq!(truncate_command("cd ~/a/long/path/demo && agentctl status", 30), "cd …th/demo && agentctl status");
        assert_eq!(truncate_command("cd ~/a/long/path/demo && agentctl status", 20), truncate("cd …/demo && agentctl status", 20));
        assert_eq!(truncate_command("./bin/agentctl platform preflight --json", 20), truncate("./bin/agentctl platform preflight --json", 20));
    }

    #[test]
    fn wraps_words_and_splits_long_ones() {
        assert_eq!(wrap("the quick brown fox", 9), vec!["the quick", "brown fox"]);
        assert_eq!(wrap("abcdefghij", 4), vec!["abcd", "efgh", "ij"]);
        assert_eq!(wrap("  indented text", 8), vec!["indented", "text"]);
        assert_eq!(wrap("  indent", 10), vec!["  indent"]);
        assert_eq!(wrap("", 10), vec![""]);
        assert_eq!(wrap("one\n\ntwo", 10), vec!["one", "", "two"]);
        // Wide characters count two columns.
        assert_eq!(wrap("漢字漢字", 4), vec!["漢字", "漢字"]);
    }

    #[test]
    fn wraps_across_styles() {
        let line = Line::from(vec![Span::styled("+ ", Style::new().bold()), Span::raw("added a line")]);
        let rows = wrap_line(&line, 8);
        assert_eq!(plain(&rows), vec!["+ added", "a line"]);
        assert_eq!(rows[0].spans[0].style, Style::new().bold());
    }

    #[test]
    fn truncates_with_a_visible_mark() {
        assert_eq!(truncate("short", 10), "short");
        assert_eq!(truncate("a longer label", 8), "a longe…");
        assert_eq!(truncate("abc", 0), "");
        assert_eq!(truncate_start("~/short", 10), "~/short");
        assert_eq!(truncate_start("~/devel/ci/demo-broken", 12), "…demo-broken");
        assert_eq!(truncate_start("漢字漢字", 5), "…漢字");
        assert_eq!(truncate_start("abc", 0), "");
    }
}
