//! Operate: keep the machine and the fleet honest. Two local writes, each after a confirm that
//! says what it writes where (generate portable config under the store's ignored `local/`
//! folder, create a redacted backup in the Agent Sync user state directory), and four read-only
//! checks (preview backup, doctor, fleet smoke, marketplace audit). Listing and restoring
//! backups are done in the web console or with `agentctl`. Up and Down choose a card; Enter
//! runs it.
//!
//! This section is the worked example of a confirmed write: the confirm dialog hands the action
//! its `Confirmed`, `ctx.track` lists it in Activity, and the result comes back as a message.

use std::any::Any;
use std::collections::{HashMap, HashSet};

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;
use serde_json::Value;

use crate::api::{ActionResult, ApiResult, CheckName, CheckResult};
use crate::store::{JobStatus, Store};
use crate::text;
use crate::theme::Tone;
use crate::views::setup::Section;
use crate::views::{outcome, plural, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::confirm::ConfirmDialog;
use crate::widgets::{self, ScrollView};

/// One card: a local action or a read-only check.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Card {
    Render,
    Backup,
    Check(CheckName),
}

pub const CARDS: [Card; 6] = [Card::Render, Card::Backup, Card::Check(CheckName::BackupPlan), Card::Check(CheckName::Doctor), Card::Check(CheckName::Fleet), Card::Check(CheckName::Marketplace)];

impl Card {
    pub fn title(self) -> &'static str {
        match self {
            Card::Render => "Generate portable config",
            Card::Backup => "Create redacted backup",
            Card::Check(name) => name.title(),
        }
    }

    fn body(self) -> &'static str {
        match self {
            Card::Render => "Renders every harness's portable artifacts under local/rendered/ (the state folder in an installed build). Native app state is not touched.",
            Card::Backup => "Snapshots the agent configs found on this machine in the Agent Sync user state directory, with credential values redacted. List and restore them in the web console or with agentctl.",
            Card::Check(CheckName::BackupPlan) => "Lists the files a backup would include, and skips missing ones.",
            Card::Check(CheckName::Doctor) => "Commands, configs, endpoints and the credential backend on this machine.",
            Card::Check(CheckName::Fleet) => "Tailscale and Hub liveness for the named targets.",
            Card::Check(CheckName::Marketplace) => "Release tags, Hub and Memory wiring, and image pins.",
        }
    }
}

/// A file of a backup plan.
#[derive(Clone, Debug, PartialEq)]
pub struct PlanFile {
    pub path: String,
    /// What a backup would do with it: `copy`, `skip` or `error`.
    pub status: String,
    /// Where it would be read from, when the server says.
    pub from: Option<String>,
}

/// The files of a backup plan, each with what a backup would do with it.
pub fn plan_files(data: Option<&Value>) -> Vec<PlanFile> {
    let sources = data.and_then(|data| data.get("sources")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let text = |source: &Value, key: &str| source.get(key).and_then(Value::as_str).map(str::to_string);
    sources.iter().filter_map(|source| Some(PlanFile { path: text(source, "path")?, status: text(source, "status")?, from: text(source, "from") })).collect()
}

/// How many files of a backup plan could not be read; a backup made now would be partial.
fn unread(files: &[PlanFile]) -> usize {
    files.iter().filter(|file| file.status == "error").count()
}

/// What a check's data adds up to, as the web console's `summarize`.
pub fn summarize(data: Option<&Value>) -> String {
    let files = plan_files(data);
    if !files.is_empty() {
        let copied = files.iter().filter(|file| file.status == "copy").count();
        let failed = unread(&files);
        let failures = if failed > 0 { format!(", {failed} could not be read") } else { String::new() };
        return format!("{} in the plan: {copied} to copy, {} skipped{failures}", plural(files.len(), "file", "files"), files.len() - copied - failed);
    }
    let Some(Value::Object(record)) = data else {
        return String::new();
    };
    if let Some(Value::Object(summary)) = record.get("summary") {
        return summary.iter().map(|(key, value)| format!("{} {key}", crate::api::value_text(value))).collect::<Vec<_>>().join(" · ");
    }
    if let Some(Value::Array(checks)) = record.get("checks") {
        return format!("{} checks", checks.len());
    }
    if let Some(Value::Array(records)) = record.get("records") {
        return format!("{} files in the plan", records.len());
    }
    String::new()
}

/// A finished card, as the server reported it.
#[derive(Clone, Debug, PartialEq)]
struct Outcome {
    status: String,
    message: String,
    /// The files of a backup plan.
    files: Vec<PlanFile>,
}

struct CheckDone(CheckName, ApiResult<CheckResult>);
struct ActionDone(Card, ApiResult<ActionResult>);

#[derive(Default)]
pub struct OperateSection {
    selected: usize,
    results: HashMap<Card, Outcome>,
    busy: HashSet<Card>,
    scroll: ScrollView,
    /// The content row each card starts on, at the last render (to keep the selected card in
    /// view).
    starts: Vec<usize>,
}

impl OperateSection {
    /// Run a card, from Enter or the palette: a check at once, a write after its confirm.
    pub fn run(&mut self, card: Card, ctx: &mut Ctx<'_>) {
        if let Some(index) = CARDS.iter().position(|each| *each == card) {
            self.selected = index;
        }
        if self.busy.contains(&card) {
            ctx.toast(Tone::Info, format!("{} is already running.", card.title()));
            return;
        }
        match card {
            Card::Check(name) => {
                // Read-only: no confirm needed.
                let finished = |done: &CheckDone| {
                    let (status, message) = outcome(&done.1, |result| result.message.clone().filter(|message| !message.is_empty()).unwrap_or_else(|| summarize(result.data.as_ref())));
                    let partial = matches!(&done.1, Ok(result) if unread(&plan_files(result.data.as_ref())) > 0);
                    (if partial { JobStatus::Warn } else { status }, message)
                };
                if ctx.track(card.title(), ViewId::Setup, move |api| CheckDone(name, api.check(name)), finished) {
                    self.busy.insert(card);
                }
            }
            Card::Render | Card::Backup => {
                let (text, place, label) = match card {
                    Card::Render => ("Writes portable artifacts under local/rendered/ in this store, or under the state folder in an installed build. No harness configuration or credential is changed.", "local/rendered/, or the state folder", "Generate"),
                    _ => ("Copies the agent configs on this machine into the Agent Sync user state directory, redacting credential values. Databases are skipped. Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.", "Agent Sync user state directory", "Create backup"),
                };
                ctx.confirm(
                    ConfirmDialog::new(card.title()).text(text).writes(place).confirm_label(label).on_confirm(move |confirmed, ctx| {
                        let started = ctx.track(
                            card.title(),
                            ViewId::Setup,
                            move |api| ActionDone(card, if card == Card::Render { api.render(confirmed) } else { api.backup(confirmed) }),
                            |done| match &done.1 {
                                Ok(result) => (JobStatus::from_status(&result.status), result.message.clone()),
                                Err(error) => (JobStatus::Error, error.message.clone()),
                            },
                        );
                        if !started {
                            ctx.toast(Tone::Error, "The console is not connected.");
                        }
                    }),
                );
            }
        }
    }

    fn lines(&mut self, cx: &RenderCtx<'_>) -> Vec<Line<'static>> {
        let theme = cx.theme;
        let mut lines = vec![
            Line::styled("Operate", theme.heading()),
            Line::styled("Read-only checks report evidence. The two local writes, portable config under local/ and backups in the user state directory, happen only after you confirm.", theme.muted()),
        ];
        self.starts.clear();
        for (index, card) in CARDS.iter().enumerate() {
            lines.push(Line::default());
            self.starts.push(lines.len());
            let selected = index == self.selected;
            let style = if selected && cx.focused { theme.focused() } else if selected { theme.selected() } else { theme.heading() };
            let mut spans = vec![Span::styled(if selected { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled(card.title(), style), Span::raw("  ")];
            if self.busy.contains(card) {
                spans.push(Span::styled(format!("{} running", cx.spinner), theme.tone(Tone::Info)));
            } else if let Some(result) = self.results.get(card) {
                spans.push(widgets::pill(theme, &result.status));
            } else if matches!(card, Card::Check(_)) {
                spans.push(widgets::tone_pill(theme, Tone::Muted, "read-only"));
            } else {
                spans.push(widgets::tone_pill(theme, Tone::Warn, "local write"));
            }
            lines.push(Line::from(spans));
            lines.push(Line::styled(format!("  {}", card.body()), theme.text()));
            if let Some(result) = self.results.get(card) {
                for line in widgets::paragraph(&result.message, theme.code()) {
                    let mut spans = vec![Span::raw("  ")];
                    spans.extend(line.spans);
                    lines.push(Line::from(spans));
                }
                for file in &result.files {
                    let tone = match file.status.as_str() {
                        "copy" => theme.text(),
                        "error" => theme.tone(Tone::Warn),
                        _ => theme.muted(),
                    };
                    let mut spans = vec![Span::styled(format!("    {:<4}  ", text::clean(&file.status)), tone), Span::styled(text::owned(&file.path), tone)];
                    if let Some(from) = file.from.as_deref().filter(|_| file.status != "skip") {
                        spans.push(Span::styled(format!("  from {}", text::clean(from)), theme.muted()));
                    }
                    lines.push(Line::from(spans));
                }
            }
            if let Card::Check(name) = card {
                lines.push(Line::from(vec![Span::raw("  "), Span::styled("$ ", theme.muted()), Span::styled(name.command(), theme.code())]));
            }
        }
        lines.push(Line::default());
        lines.push(Line::from(vec![Span::styled("Not here on purpose. ", theme.heading()), Span::styled("Sync, credential import, fleet changes and deploys stay in the terminal, where each one shows its plan and asks before it writes.", theme.muted())]));
        lines.push(widgets::command(theme, "./bin/agentctl sync"));
        lines
    }
}

impl Section for OperateSection {
    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let lines = self.lines(cx);
        // Keep the selected card's first rows in view.
        if let Some(start) = self.starts.get(self.selected).copied() {
            let width = area.width.saturating_sub(1) as usize;
            let row = text::wrapped_height(&lines[..start], width);
            self.scroll.reveal(row + 2);
            self.scroll.reveal(row);
        }
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            return Handled::from_bool(self.scroll.handle_key(key));
        }
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => self.selected = self.selected.saturating_sub(1),
            KeyCode::Down | KeyCode::Char('j') => self.selected = (self.selected + 1).min(CARDS.len() - 1),
            KeyCode::Home => self.selected = 0,
            KeyCode::End => self.selected = CARDS.len() - 1,
            KeyCode::Enter => self.run(CARDS[self.selected], ctx),
            _ => return Handled::from_bool(self.scroll.handle_key(key)),
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<CheckDone>() {
            Ok(done) => {
                let CheckDone(name, result) = *done;
                let card = Card::Check(name);
                self.busy.remove(&card);
                let outcome = match result {
                    Ok(result) => {
                        let message = result.message.clone().filter(|message| !message.is_empty()).unwrap_or_else(|| { let summary = summarize(result.data.as_ref()); if summary.is_empty() { format!("exit {}", result.exit_code.unwrap_or(0)) } else { summary } });
                        let files = plan_files(result.data.as_ref());
                        // A plan with files it could not read is a warning, though the check ran.
                        let status = if unread(&files) > 0 { "warn".to_string() } else { result.status };
                        Outcome { message, files, status }
                    }
                    Err(error) => Outcome { status: "error".into(), message: error.message, files: Vec::new() },
                };
                self.results.insert(card, outcome);
                return None;
            }
            Err(other) => other,
        };
        match message.downcast::<ActionDone>() {
            Ok(done) => {
                let ActionDone(card, result) = *done;
                self.busy.remove(&card);
                match result {
                    Ok(result) => {
                        let tone = JobStatus::from_status(&result.status).tone();
                        ctx.toast(tone, if result.message.is_empty() { "Done".to_string() } else { result.message.clone() });
                        self.results.insert(card, Outcome { status: result.status, message: result.message, files: Vec::new() });
                        // The setup checklist and the status may read what was written.
                        ctx.changed(ctx.store.repo.clone(), true);
                    }
                    Err(error) => {
                        ctx.toast(Tone::Error, error.message.clone());
                        self.results.insert(card, Outcome { status: "error".into(), message: error.message, files: Vec::new() });
                    }
                }
                None
            }
            Err(other) => Some(other),
        }
    }

    fn copy_command(&self, _store: &Store) -> Option<String> {
        match CARDS[self.selected] {
            Card::Check(name) => Some(name.command().to_string()),
            _ => None,
        }
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "choose"), ("Enter", "run")]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_plan_file_says_where_a_backup_would_read_it() {
        let data = json!({ "sources": [{ "path": "codex/config.toml", "from": "/home/me/.codex/config.toml", "status": "copy" }, { "path": "claude/settings.json", "status": "skip" }] });
        let from: Vec<Option<String>> = plan_files(Some(&data)).into_iter().map(|file| file.from).collect();
        assert_eq!(from, [Some("/home/me/.codex/config.toml".to_string()), None]);
    }
}
