//! The review findings by section, grouped as `src/review-findings.ts` groups them for the web
//! console: one entry per section however many findings the ledger reports for it, the selected
//! spec's first, then the other specs with changes, then what no spec holds (`//@` contracts and
//! spec files removed since the last sign-off), which a sign-off covers all the same.

use std::collections::HashMap;

use crate::api::{FindingDiff, ReviewFinding};

/// One section of the repository the ledger reports on: a spec file's key, or a contract file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FindingGroup {
    /// The spec file; absent for a `//@` contract or an unproved exception.
    pub spec: Option<String>,
    pub key: String,
    pub kinds: Vec<String>,
    pub details: Vec<String>,
}

impl FindingGroup {
    /// The details without the spec file's own name in front, on one line.
    pub fn detail(&self) -> String {
        let prefix = self.spec.as_ref().map(|spec| format!("{spec}: "));
        let details: Vec<&str> = self.details.iter().map(|detail| prefix.as_deref().and_then(|prefix| detail.strip_prefix(prefix)).unwrap_or(detail)).collect();
        details.join("; ")
    }

    /// Whether any of its kinds is a declassified secret, which reads as an error.
    pub fn is_declassify(&self) -> bool {
        self.kinds.iter().any(|kind| kind == "declassify")
    }
}

/// Findings grouped by section and split by where they belong.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Grouped {
    /// The selected spec's sections, in ledger order.
    pub here: Vec<FindingGroup>,
    /// The other loaded specs with changes, in the order given, with their number of sections.
    pub elsewhere: Vec<(String, usize)>,
    /// Sections no loaded spec holds.
    pub outside: Vec<FindingGroup>,
}

impl Grouped {
    pub fn is_empty(&self) -> bool {
        self.here.is_empty() && self.elsewhere.is_empty() && self.outside.is_empty()
    }
}

/// Group `findings`; `spec_files` are the loaded specs and `selected` the spec on screen.
pub fn group_findings(findings: &[ReviewFinding], spec_files: &[&str], selected: Option<&str>) -> Grouped {
    let mut groups: Vec<FindingGroup> = Vec::new();
    let mut index: HashMap<(Option<&str>, &str), usize> = HashMap::new();
    for finding in findings {
        let id = (finding.spec_file.as_deref(), finding.key.as_str());
        match index.get(&id) {
            None => {
                index.insert(id, groups.len());
                groups.push(FindingGroup { spec: finding.spec_file.clone(), key: finding.key.clone(), kinds: vec![finding.kind.clone()], details: vec![finding.detail.clone()] });
            }
            Some(&at) => {
                let known = &mut groups[at];
                if !known.kinds.contains(&finding.kind) {
                    known.kinds.push(finding.kind.clone());
                }
                if !known.details.contains(&finding.detail) {
                    known.details.push(finding.detail.clone());
                }
            }
        }
    }
    let mut grouped = Grouped::default();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for group in groups {
        match group.spec.as_deref() {
            Some(spec) if Some(spec) == selected => grouped.here.push(group),
            Some(spec) if spec_files.contains(&spec) => *counts.entry(spec.to_string()).or_default() += 1,
            _ => grouped.outside.push(group),
        }
    }
    grouped.elsewhere = spec_files.iter().filter_map(|file| counts.get(*file).map(|&sections| (file.to_string(), sections))).collect();
    grouped
}

/// How a section is named. `loaded` says whether its spec file is still in the list.
pub fn section_title(group: &FindingGroup, loaded: bool) -> String {
    let Some(spec) = group.spec.as_deref() else { return group.key.clone() };
    if group.key == "@document" {
        return if loaded { "Title, introduction and links".to_string() } else { format!("{spec} (the whole file)") };
    }
    let name = group.key.strip_prefix("## ").unwrap_or(&group.key);
    if loaded {
        name.to_string()
    } else {
        format!("{spec}: {name}")
    }
}

/// What a section's diff compares, with its counts.
pub fn diff_summary(diff: &FindingDiff) -> String {
    if diff.compares.as_deref() == Some("links") {
        return format!("Links since sign-off · {} removed, {} added", diff.removed, diff.added);
    }
    if diff.added == 0 && diff.removed == 0 {
        return "Text since sign-off · no line differs".to_string();
    }
    format!("Changes since sign-off · {} removed, {} added", diff.removed, diff.added)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn finding(kind: &str, spec: Option<&str>, key: &str, detail: &str) -> ReviewFinding {
        ReviewFinding { kind: kind.into(), spec_file: spec.map(str::to_string), key: key.into(), detail: detail.into() }
    }

    /// The same cases as the web console's grouping test (src/spec-review-diff.test.ts).
    #[test]
    fn groups_findings_as_the_web_console_does() {
        let findings = [
            finding("prose-changed", Some("spec/a.md"), "Story: A / Rule", "spec/a.md: Story: A / Rule prose changed"),
            finding("transitive-changed", Some("spec/a.md"), "Story: A / Rule", "spec/a.md: Story: A / Rule model changed through x (Story: A / Other)"),
            finding("new", Some("spec/b.md"), "## Story: B", "spec/b.md: ## Story: B is new"),
            finding("contract-changed", None, "src/math.ts", "contract src/math.ts is new or changed"),
            finding("removed", Some("spec/gone.md"), "@document", "spec/gone.md: removed spec pending acceptance"),
            finding("removed", None, "src/old.ts", "contract src/old.ts removed"),
        ];
        let grouped = group_findings(&findings, &["spec/a.md", "spec/b.md"], Some("spec/a.md"));
        assert_eq!(grouped.here.len(), 1, "two findings on one rule are one section");
        assert_eq!(grouped.here[0].kinds, ["prose-changed", "transitive-changed"]);
        assert_eq!(grouped.here[0].detail(), "Story: A / Rule prose changed; Story: A / Rule model changed through x (Story: A / Other)");
        assert_eq!(grouped.elsewhere, [("spec/b.md".to_string(), 1)]);
        let outside: Vec<(Option<&str>, &str)> = grouped.outside.iter().map(|group| (group.spec.as_deref(), group.key.as_str())).collect();
        assert_eq!(outside, [(None, "src/math.ts"), (Some("spec/gone.md"), "@document"), (None, "src/old.ts")]);

        let none = group_findings(&findings, &[], None);
        assert!(none.here.is_empty() && none.elsewhere.is_empty() && none.outside.len() == 5, "without a spec on screen, no finding is lost");
        assert!(!none.is_empty() && group_findings(&[], &[], None).is_empty());
    }

    #[test]
    fn names_sections() {
        let group = |spec: Option<&str>, key: &str| FindingGroup { spec: spec.map(str::to_string), key: key.into(), kinds: Vec::new(), details: Vec::new() };
        assert_eq!(section_title(&group(Some("spec/gone.md"), "@document"), false), "spec/gone.md (the whole file)");
        assert_eq!(section_title(&group(None, "src/math.ts"), true), "src/math.ts");
        assert_eq!(section_title(&group(Some("spec/b.md"), "## Story: B"), true), "Story: B");
        assert_eq!(section_title(&group(Some("spec/a.md"), "@document"), true), "Title, introduction and links");
        assert_eq!(section_title(&group(Some("spec/gone.md"), "Story: A / Rule"), false), "spec/gone.md: Story: A / Rule");
    }

    #[test]
    fn summarises_a_diff() {
        let diff = |added, removed, compares: Option<&str>| FindingDiff { added, removed, compares: compares.map(str::to_string), ..FindingDiff::default() };
        assert_eq!(diff_summary(&diff(2, 1, None)), "Changes since sign-off · 1 removed, 2 added");
        assert_eq!(diff_summary(&diff(0, 0, None)), "Text since sign-off · no line differs");
        assert_eq!(diff_summary(&diff(1, 0, Some("links"))), "Links since sign-off · 0 removed, 1 added");
    }
}
