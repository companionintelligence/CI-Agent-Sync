//! A line diff as the console shows it, mirroring the web console's `diff-view.ts`: every
//! changed line carries a visible `+` or `-`, so the change reads without colour; a legend
//! names the two sides and counts the change; unchanged stretches fold to `⋯ N unchanged
//! lines`. The output is lines for a [`crate::widgets::ScrollView`], which wraps long ones.

use ratatui::text::{Line, Span};

use crate::line_diff::{diff_hunks, diff_stats, DiffLine, DiffOp};
use crate::text;
use crate::theme::Theme;

/// What the two sides are: "before" and "after" unless the view says otherwise.
#[derive(Clone, Copy, Debug)]
pub struct DiffLabels<'a> {
    pub removed: &'a str,
    pub added: &'a str,
}

impl Default for DiffLabels<'_> {
    fn default() -> Self {
        DiffLabels { removed: "before", added: "after" }
    }
}

/// Options as the web console's `DiffOptions`.
#[derive(Clone, Copy, Debug)]
pub struct DiffOptions<'a> {
    /// Unchanged lines kept around each change.
    pub context: usize,
    /// What to say when no line differs.
    pub empty: &'a str,
    /// What the lines are, for the counts.
    pub unit: &'a str,
}

impl Default for DiffOptions<'_> {
    fn default() -> Self {
        DiffOptions { context: 3, empty: "No line differs: only line endings or the final line break changed.", unit: "line" }
    }
}

fn plural(count: usize, unit: &str) -> String {
    format!("{count} {unit}{}", if count == 1 { "" } else { "s" })
}

fn unchanged(theme: &Theme, count: usize) -> Line<'static> {
    Line::styled(format!("      ⋯ {count} unchanged line{}", if count == 1 { "" } else { "s" }), theme.muted())
}

/// The legend: `- before  + after  N lines removed, M added`.
pub fn legend(theme: &Theme, lines: &[DiffLine], labels: DiffLabels<'_>, unit: &str) -> Line<'static> {
    let (added, removed) = diff_stats(lines);
    Line::from(vec![
        Span::styled("- ", theme.removed()),
        Span::styled(text::owned(labels.removed), theme.text()),
        Span::raw("  "),
        Span::styled("+ ", theme.added()),
        Span::styled(text::owned(labels.added), theme.text()),
        Span::styled(format!("   {} removed, {added} added", plural(removed, unit)), theme.muted()),
    ])
}

/// One diff line: old and new line numbers, the mark, the text.
pub fn diff_row(theme: &Theme, line: &DiffLine, digits: usize) -> Line<'static> {
    let number = |value: Option<usize>| value.map(|n| format!("{n:>digits$}")).unwrap_or_else(|| " ".repeat(digits));
    let style = match line.op {
        DiffOp::Add => theme.added(),
        DiffOp::Remove => theme.removed(),
        DiffOp::Same => theme.text(),
    };
    let body = if line.text.is_empty() { " ".to_string() } else { text::owned(&line.text) };
    Line::from(vec![
        Span::styled(format!("{} {} ", number(line.a), number(line.b)), theme.muted()),
        Span::styled(format!("{} ", line.op.mark()), style),
        Span::styled(body, style),
    ])
}

/// A diff with its legend and change counts; unchanged stretches fold to a count.
pub fn diff_lines(theme: &Theme, lines: &[DiffLine], labels: DiffLabels<'_>, options: DiffOptions<'_>) -> Vec<Line<'static>> {
    let mut out = vec![legend(theme, lines, labels, options.unit)];
    let (added, removed) = diff_stats(lines);
    if added == 0 && removed == 0 {
        out.push(Line::styled(text::owned(options.empty), theme.muted()));
        return out;
    }
    let digits = lines.iter().flat_map(|line| [line.a, line.b]).flatten().max().unwrap_or(1).to_string().len();
    let mut shown = 0;
    for hunk in diff_hunks(lines, options.context) {
        if hunk.skipped_before > 0 {
            out.push(unchanged(theme, hunk.skipped_before));
        }
        for line in &hunk.lines {
            out.push(diff_row(theme, line, digits));
        }
        shown += hunk.skipped_before + hunk.lines.len();
    }
    if lines.len() > shown {
        out.push(unchanged(theme, lines.len() - shown));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::line_diff::line_diff;

    fn plain(lines: &[Line<'_>]) -> Vec<String> {
        lines.iter().map(|line| line.spans.iter().map(|span| span.content.as_ref()).collect()).collect()
    }

    #[test]
    fn marks_every_change_and_folds_the_rest() {
        let before: String = (1..=12).map(|i| format!("line {i}\n")).collect();
        let after = before.replace("line 6\n", "line six\n");
        let rows = plain(&diff_lines(&Theme::plain(), &line_diff(&before, &after), DiffLabels { removed: "in the file", added: "your edit" }, DiffOptions::default()));
        assert_eq!(rows[0], "- in the file  + your edit   1 line removed, 1 added");
        assert_eq!(rows[1], "      ⋯ 2 unchanged lines");
        assert!(rows.contains(&" 6    - line 6".to_string()), "{rows:?}");
        assert!(rows.contains(&"    6 + line six".to_string()), "{rows:?}");
        assert_eq!(rows.last().map(String::as_str), Some("      ⋯ 3 unchanged lines"));
    }

    #[test]
    fn says_when_nothing_differs() {
        let rows = plain(&diff_lines(&Theme::plain(), &line_diff("a\r\n", "a"), DiffLabels::default(), DiffOptions::default()));
        assert_eq!(rows, vec!["- before  + after   0 lines removed, 0 added", "No line differs: only line endings or the final line break changed."]);
    }
}
