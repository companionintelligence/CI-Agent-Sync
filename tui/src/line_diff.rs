//! A line diff: Myers' O(ND) algorithm over whole lines, ported from `src/line-diff.ts` so the
//! terminal compares an edit with its file exactly as the web console and the server do. Line
//! endings are normalised first, so a CRLF file and its LF copy compare equal, and a final line
//! break ends the last line rather than starting a new one.

use serde::{Deserialize, Serialize};

/// Kept, added or removed; serialised as the server sends it: `" "`, `"+"`, `"-"`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub enum DiffOp {
    #[default]
    #[serde(rename = " ")]
    Same,
    #[serde(rename = "+")]
    Add,
    #[serde(rename = "-")]
    Remove,
}

impl DiffOp {
    /// The visible mark: `+`, `-` or a space.
    pub fn mark(self) -> &'static str {
        match self {
            DiffOp::Same => " ",
            DiffOp::Add => "+",
            DiffOp::Remove => "-",
        }
    }
}

/// One line of a diff. `a` is its 1-based line in the old text, `b` in the new one.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct DiffLine {
    pub op: DiffOp,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub a: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub b: Option<usize>,
}

/// A run of changes with up to `context` unchanged lines on each side.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffHunk {
    pub lines: Vec<DiffLine>,
    /// Unchanged lines left out before this hunk.
    pub skipped_before: usize,
}

/// Past this many edits the exact search stops and the changed middle is shown as removed
/// then added. It bounds time and memory on huge inputs.
pub const MAX_EXACT_EDITS: usize = 1_500;

/// Lines of `text` with CRLF and CR normalised; a final line break does not start a new line.
pub fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let normalised = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = normalised.split('\n').map(str::to_string).collect();
    if lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    lines
}

/// The shortest edit script between two middles, or `None` past `limit` edits.
fn myers(a: &[String], b: &[String], limit: usize) -> Option<Vec<DiffOp>> {
    let n = a.len() as isize;
    let m = b.len() as isize;
    let max = (a.len() + b.len()).min(limit) as isize;
    let offset = max + 1;
    let mut v = vec![0isize; (2 * max + 3) as usize];
    // trace[d] holds v[-d..=d] as it stood before round d, which is all backtracking reads.
    let mut trace: Vec<Vec<isize>> = Vec::new();
    for d in 0..=max {
        trace.push(v[(offset - d) as usize..=(offset + d) as usize].to_vec());
        let mut k = -d;
        while k <= d {
            let down = k == -d || (k != d && v[(offset + k - 1) as usize] < v[(offset + k + 1) as usize]);
            let mut x = if down { v[(offset + k + 1) as usize] } else { v[(offset + k - 1) as usize] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[(offset + k) as usize] = x;
            if x >= n && y >= m {
                return Some(backtrack(&trace, n, m));
            }
            k += 2;
        }
    }
    None
}

fn backtrack(trace: &[Vec<isize>], n: isize, m: isize) -> Vec<DiffOp> {
    let mut ops = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (0..trace.len() as isize).rev() {
        let row = &trace[d as usize];
        let at = |k: isize| row[(k + d) as usize];
        let k = x - y;
        let down = k == -d || (k != d && at(k - 1) < at(k + 1));
        let prev_k = if down { k + 1 } else { k - 1 };
        let prev_x = if d == 0 { 0 } else { at(prev_k) };
        let prev_y = if d == 0 { 0 } else { prev_x - prev_k };
        while x > prev_x && y > prev_y {
            ops.push(DiffOp::Same);
            x -= 1;
            y -= 1;
        }
        if d > 0 {
            ops.push(if down { DiffOp::Add } else { DiffOp::Remove });
        }
        x = prev_x;
        y = prev_y;
    }
    ops.reverse();
    ops
}

/// The lines of `before` and `after` as kept, removed and added.
pub fn line_diff(before: &str, after: &str) -> Vec<DiffLine> {
    line_diff_lines(&split_lines(before), &split_lines(after), MAX_EXACT_EDITS)
}

/// [`line_diff`] over lines already split, with an edit limit.
pub fn line_diff_lines(a: &[String], b: &[String], limit: usize) -> Vec<DiffLine> {
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let (mut end_a, mut end_b) = (a.len(), b.len());
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }
    let middle_a = &a[start..end_a];
    let middle_b = &b[start..end_b];
    let middle = myers(middle_a, middle_b, limit).unwrap_or_else(|| middle_a.iter().map(|_| DiffOp::Remove).chain(middle_b.iter().map(|_| DiffOp::Add)).collect());

    let mut out = Vec::with_capacity(a.len().max(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < start {
        out.push(DiffLine { op: DiffOp::Same, text: a[i].clone(), a: Some(i + 1), b: Some(j + 1) });
        i += 1;
        j += 1;
    }
    for op in middle {
        match op {
            DiffOp::Same => {
                out.push(DiffLine { op, text: a[i].clone(), a: Some(i + 1), b: Some(j + 1) });
                i += 1;
                j += 1;
            }
            DiffOp::Remove => {
                out.push(DiffLine { op, text: a[i].clone(), a: Some(i + 1), b: None });
                i += 1;
            }
            DiffOp::Add => {
                out.push(DiffLine { op, text: b[j].clone(), a: None, b: Some(j + 1) });
                j += 1;
            }
        }
    }
    while i < a.len() {
        out.push(DiffLine { op: DiffOp::Same, text: a[i].clone(), a: Some(i + 1), b: Some(j + 1) });
        i += 1;
        j += 1;
    }
    out
}

/// Lines added and removed.
pub fn diff_stats(lines: &[DiffLine]) -> (usize, usize) {
    let added = lines.iter().filter(|line| line.op == DiffOp::Add).count();
    let removed = lines.iter().filter(|line| line.op == DiffOp::Remove).count();
    (added, removed)
}

/// Group a diff into hunks: each change with up to `context` unchanged lines around it. An
/// unchanged stretch longer than that is left out and counted in the next hunk's
/// `skipped_before`; unchanged lines after the last hunk are not counted.
pub fn diff_hunks(lines: &[DiffLine], context: usize) -> Vec<DiffHunk> {
    let changed: Vec<usize> = lines.iter().enumerate().filter(|(_, line)| line.op != DiffOp::Same).map(|(index, _)| index).collect();
    let Some(&first) = changed.first() else {
        return Vec::new();
    };
    let mut hunks = Vec::new();
    let mut from = first.saturating_sub(context);
    let mut to = (first + context + 1).min(lines.len());
    let mut previous_end = 0;
    for &index in &changed[1..] {
        if index.saturating_sub(context) <= to {
            to = (index + context + 1).min(lines.len());
            continue;
        }
        hunks.push(DiffHunk { lines: lines[from..to].to_vec(), skipped_before: from - previous_end });
        previous_end = to;
        from = index - context;
        to = (index + context + 1).min(lines.len());
    }
    hunks.push(DiffHunk { lines: lines[from..to].to_vec(), skipped_before: from - previous_end });
    hunks
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ops(lines: &[DiffLine]) -> String {
        lines.iter().map(|line| format!("{}{}", line.op.mark(), line.text)).collect::<Vec<_>>().join("|")
    }

    #[test]
    fn splits_lines_like_the_server() {
        assert_eq!(split_lines(""), Vec::<String>::new());
        assert_eq!(split_lines("a\r\nb\n"), vec!["a", "b"]);
        assert_eq!(split_lines("a\rb"), vec!["a", "b"]);
        assert_eq!(split_lines("a\n\n"), vec!["a", ""]);
    }

    #[test]
    fn finds_the_shortest_edit_script() {
        let diff = line_diff("a\nb\nc\nd\n", "a\nc\nd\ne\n");
        assert_eq!(ops(&diff), " a|-b| c| d|+e");
        assert_eq!(diff[1], DiffLine { op: DiffOp::Remove, text: "b".into(), a: Some(2), b: None });
        assert_eq!(diff[4], DiffLine { op: DiffOp::Add, text: "e".into(), a: None, b: Some(4) });
        assert_eq!(diff_stats(&diff), (1, 1));
        // CRLF against LF: nothing differs.
        assert_eq!(diff_stats(&line_diff("x\r\ny\r\n", "x\ny")), (0, 0));
        // The classic example from Myers' paper: ABCABBA to CBABAC takes five edits.
        let a: Vec<String> = "ABCABBA".chars().map(String::from).collect();
        let b: Vec<String> = "CBABAC".chars().map(String::from).collect();
        let diff = line_diff_lines(&a, &b, MAX_EXACT_EDITS);
        let (added, removed) = diff_stats(&diff);
        assert_eq!(added + removed, 5);
    }

    #[test]
    fn falls_back_past_the_edit_limit() {
        let a: Vec<String> = (0..10).map(|i| format!("a{i}")).collect();
        let b: Vec<String> = (0..10).map(|i| format!("b{i}")).collect();
        let diff = line_diff_lines(&a, &b, 3);
        assert_eq!(diff_stats(&diff), (10, 10));
        assert!(diff[..10].iter().all(|line| line.op == DiffOp::Remove));
    }

    #[test]
    fn groups_changes_into_hunks_with_context() {
        let before: String = (1..=20).map(|i| format!("line {i}\n")).collect();
        let after = before.replace("line 2\n", "line two\n").replace("line 18\n", "line eighteen\n");
        let diff = line_diff(&before, &after);
        let hunks = diff_hunks(&diff, 3);
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].skipped_before, 0);
        assert_eq!(hunks[0].lines.first().map(|line| line.text.as_str()), Some("line 1"));
        // 22 diff lines: the first hunk ends at 6, the second starts 3 before the change at 18.
        assert_eq!(hunks[1].skipped_before, 9);
        assert!(diff_hunks(&line_diff("same", "same"), 3).is_empty());
    }

    #[test]
    fn reads_the_server_shape() {
        let line: DiffLine = serde_json::from_str(r#"{"op":"+","text":"new","b":3}"#).expect("line");
        assert_eq!(line, DiffLine { op: DiffOp::Add, text: "new".into(), a: None, b: Some(3) });
        let kept: DiffLine = serde_json::from_str(r#"{"op":" ","text":"","a":1,"b":1}"#).expect("line");
        assert_eq!(kept.op, DiffOp::Same);
    }
}
