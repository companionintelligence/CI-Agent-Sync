//! The command palette (`/`, `:` or Ctrl-K): type to filter, Up and Down to choose, Enter to
//! go, do or copy. Entries open a screen, switch repository, run the same handler as a key (which
//! asks before it writes) or copy a terminal command. Commands are copied, never run: the
//! terminal console starts no program but the console server itself.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};
use ratatui::Frame;

use crate::app::{Command, Route};
use crate::text;
use crate::theme::Theme;
use crate::views::Action;
use crate::widgets::centered;
use crate::widgets::editor::LineInput;

#[derive(Clone, Debug, PartialEq)]
pub enum PaletteAction {
    /// Open a view (with its parameters, as the web console's hash routes).
    Navigate(Route),
    /// Choose a workspace repository by scan id.
    Repo(String),
    /// A console command.
    Command(Command),
    /// Put a terminal command on the clipboard (and show it).
    Copy(String),
    /// Open a screen, then run one of its actions there.
    Act(Route, Action),
}

#[derive(Clone, Debug, PartialEq)]
pub struct PaletteItem {
    /// "Go to", "Do", "Console", "Copy" or a screen's own.
    pub group: String,
    pub title: String,
    pub detail: String,
    pub action: PaletteAction,
}

impl PaletteItem {
    pub fn new(group: impl Into<String>, title: impl Into<String>, detail: impl Into<String>, action: PaletteAction) -> PaletteItem {
        PaletteItem { group: group.into(), title: title.into(), detail: detail.into(), action }
    }
}

#[derive(Debug, PartialEq)]
pub enum PaletteOutcome {
    Open,
    Cancelled,
    Chosen(PaletteItem),
}

/// How well `item` matches `query`: every word must appear; a title that starts with the query,
/// or a query that names the group and then starts the title ("do try it"), ranks first, then a
/// title that contains it. Lower is better.
pub fn score(query: &str, item: &PaletteItem) -> Option<u32> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return Some(10);
    }
    let title = item.title.to_lowercase();
    let group = item.group.to_lowercase();
    let haystack = format!("{} {} {}", title, group, item.detail.to_lowercase());
    if !query.split_whitespace().all(|word| haystack.contains(word)) {
        return None;
    }
    let grouped = query.strip_prefix(&group).and_then(|rest| rest.strip_prefix(' '));
    Some(if title.starts_with(&query) || grouped.is_some_and(|rest| title.starts_with(rest)) { 0 } else if title.contains(&query) { 1 } else { 2 })
}

pub struct Palette {
    input: LineInput,
    items: Vec<PaletteItem>,
    matches: Vec<usize>,
    selected: usize,
    offset: usize,
}

impl Palette {
    pub fn new(items: Vec<PaletteItem>) -> Palette {
        let mut palette = Palette { input: LineInput::default(), items, matches: Vec::new(), selected: 0, offset: 0 };
        palette.filter();
        palette
    }

    fn filter(&mut self) {
        let query = self.input.text().to_string();
        let mut scored: Vec<(u32, usize)> = self.items.iter().enumerate().filter_map(|(index, item)| score(&query, item).map(|score| (score, index))).collect();
        scored.sort_by_key(|(score, index)| (*score, *index));
        self.matches = scored.into_iter().map(|(_, index)| index).collect();
        self.selected = 0;
        self.offset = 0;
    }

    /// The entries that match, best first.
    pub fn matches(&self) -> Vec<&PaletteItem> {
        self.matches.iter().map(|index| &self.items[*index]).collect()
    }

    pub fn paste(&mut self, text: &str) {
        self.input.insert_str(text);
        self.filter();
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> PaletteOutcome {
        match key.code {
            KeyCode::Esc => return PaletteOutcome::Cancelled,
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => return PaletteOutcome::Cancelled,
            KeyCode::Enter => {
                return match self.matches.get(self.selected) {
                    Some(index) => PaletteOutcome::Chosen(self.items[*index].clone()),
                    None => PaletteOutcome::Open,
                };
            }
            KeyCode::Up => self.selected = self.selected.saturating_sub(1),
            KeyCode::Char('p') if key.modifiers.contains(KeyModifiers::CONTROL) => self.selected = self.selected.saturating_sub(1),
            KeyCode::Down | KeyCode::Tab => self.selected = (self.selected + 1).min(self.matches.len().saturating_sub(1)),
            KeyCode::Char('n') if key.modifiers.contains(KeyModifiers::CONTROL) => self.selected = (self.selected + 1).min(self.matches.len().saturating_sub(1)),
            KeyCode::PageUp => self.selected = self.selected.saturating_sub(8),
            KeyCode::PageDown => self.selected = (self.selected + 8).min(self.matches.len().saturating_sub(1)),
            _ => {
                if self.input.handle_key(key) {
                    self.filter();
                }
            }
        }
        PaletteOutcome::Open
    }

    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme) {
        let width = area.width.saturating_sub(4).clamp(24, 90);
        let height = area.height.saturating_sub(4).clamp(6, 24);
        let rect = centered(area, width, height);
        let rect = Rect { y: area.y + (area.height.saturating_sub(height)) / 4, ..rect };
        frame.render_widget(Clear, rect);
        let count = format!(" {} of {} ", self.matches.len(), self.items.len());
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(theme.border_focused())
            .style(theme.popover())
            .title(Span::styled(" Command palette ", theme.heading()))
            .title(Line::styled(count, theme.muted()).right_aligned());
        let inner = block.inner(rect);
        frame.render_widget(block, rect);
        let footer = Line::from(vec![Span::styled("Enter", theme.key()), Span::styled(" to go, do or copy · ", theme.muted()), Span::styled("Esc", theme.key()), Span::styled(" to close · actions ask before they write", theme.muted())]);
        let footer = text::wrap_line(&footer, usize::from(inner.width));
        let [input, list, keys] = Layout::vertical([Constraint::Length(1), Constraint::Min(1), Constraint::Length(footer.len() as u16)]).areas(inner);
        self.input.render(frame, input, theme, true);
        if self.input.text().is_empty() && input.width > 3 {
            let hint = Rect { x: input.x + 2, width: input.width - 2, ..input };
            frame.render_widget(Paragraph::new("Go to, do or copy…").style(theme.code().patch(theme.muted())), hint);
        }
        let rows = list.height as usize;
        if self.selected < self.offset {
            self.offset = self.selected;
        } else if rows > 0 && self.selected >= self.offset + rows {
            self.offset = self.selected + 1 - rows;
        }
        let mut lines = Vec::new();
        if self.matches.is_empty() {
            lines.push(Line::styled("Nothing matches.", theme.muted()));
        }
        let group_width = 9;
        for (position, index) in self.matches.iter().enumerate().skip(self.offset).take(rows) {
            let item = &self.items[*index];
            let selected = position == self.selected;
            let style = if selected { theme.focused() } else { theme.text() };
            let marker = if selected { "› " } else { "  " };
            let budget = (list.width as usize).saturating_sub(group_width + 4);
            // A command to copy keeps its folder and command when cut, and room for what it does.
            let cut: fn(&str, usize) -> String = if item.group == "Copy" { text::truncate_command } else { text::truncate };
            let said = text::clean(&item.detail);
            let kept = if item.group == "Copy" && text::width(&text::clean(&item.title)) > budget { (text::width(&said) + 2).min(budget / 3) } else { 0 };
            let title = cut(&text::clean(&item.title), budget.saturating_sub(kept));
            let detail_budget = budget.saturating_sub(text::width(&title) + 2);
            let detail = if detail_budget > 6 && !item.detail.is_empty() { format!("  {}", cut(&said, detail_budget)) } else { String::new() };
            lines.push(Line::from(vec![
                Span::styled(marker, style),
                Span::styled(format!("{:<group_width$}", text::truncate(&item.group, group_width - 1)), if selected { style } else { theme.muted() }),
                Span::styled(title, style),
                Span::styled(detail, if selected { style } else { theme.muted() }),
            ]));
        }
        frame.render_widget(Paragraph::new(lines), list);
        frame.render_widget(Paragraph::new(footer), keys);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::ViewId;

    fn items() -> Vec<PaletteItem> {
        vec![
            PaletteItem::new("Go to", "Spec", "Problems, rules and coverage", PaletteAction::Navigate(Route::new(ViewId::Spec))),
            PaletteItem::new("Go to", "Setup", "Get this machine and the repository ready", PaletteAction::Navigate(Route::new(ViewId::Setup))),
            PaletteItem::new("Copy", "./bin/agentctl spec check --repo .", "", PaletteAction::Copy("./bin/agentctl spec check --repo .".into())),
        ]
    }

    #[test]
    fn filters_and_ranks() {
        let mut palette = Palette::new(items());
        assert_eq!(palette.matches().len(), 3);
        palette.paste("spec");
        let titles: Vec<&str> = palette.matches().iter().map(|item| item.title.as_str()).collect();
        assert_eq!(titles, vec!["Spec", "./bin/agentctl spec check --repo ."]);
        palette.handle_key(KeyEvent::from(KeyCode::Down));
        assert!(matches!(palette.handle_key(KeyEvent::from(KeyCode::Enter)), PaletteOutcome::Chosen(item) if item.group == "Copy"));
        assert_eq!(palette.handle_key(KeyEvent::from(KeyCode::Esc)), PaletteOutcome::Cancelled);
    }

    #[test]
    fn matches_every_word() {
        let item = &items()[1];
        assert_eq!(score("ready set", item), Some(2));
        assert_eq!(score("set", item), Some(0));
        assert_eq!(score("nothing", item), None);
    }

    #[test]
    fn a_group_and_title_rank_first() {
        // Every word of "do try it" is also somewhere in this entry, its path included.
        let repo = PaletteItem::new("Go to", "Repository · demo-registry", "/tmp/rd-ckcdOf/demo-registry", PaletteAction::Repo("demo-registry".into()));
        let try_it = PaletteItem::new("Do", "Try it", "Notes", PaletteAction::Command(Command::Help));
        assert_eq!(score("do try it", &repo), Some(2));
        assert_eq!(score("Do Try it", &try_it), Some(0));
        let mut palette = Palette::new(vec![repo, try_it]);
        palette.paste("do try it");
        assert_eq!(palette.matches()[0].title, "Try it");
    }
}
