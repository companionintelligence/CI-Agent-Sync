//! Colours from the CI-Common tokens (`web/assets/ci-common/tokens.css`), the same the web
//! console uses, fitted to what the terminal can show.
//!
//! - `NO_COLOR` (set and not empty): no colour at all; focus and selection use reverse video
//!   and bold, which every terminal draws.
//! - `COLORTERM=truecolor` or `24bit`: the exact token colours.
//! - a 256-colour `TERM`: the nearest colour of the xterm cube and grey ramp (never the 16
//!   colours the user's own terminal theme may have changed).
//! - otherwise: the 16 ANSI colours, each token mapped to the one that carries its meaning,
//!   on the terminal's own background.
//!
//! The dark set is used unless `COLORFGBG` says the background is light. Meaning is never
//! carried by colour alone: [`status_marker`] gives every status a glyph and a word as well.

use ratatui::style::{Color, Modifier, Style};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColorMode {
    None,
    Ansi16,
    Ansi256,
    TrueColor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scheme {
    Dark,
    Light,
}

/// What a status or a message means; drawn as a colour and always with a marker or a word.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Ok,
    Warn,
    Error,
    Info,
    Accent,
    Muted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rgb(u8, u8, u8);

/// One CI-Common token set.
#[derive(Clone, Copy, Debug)]
struct Palette {
    background: Rgb,
    foreground: Rgb,
    card: Rgb,
    popover: Rgb,
    primary: Rgb,
    muted: Rgb,
    muted_foreground: Rgb,
    accent: Rgb,
    destructive: Rgb,
    border: Rgb,
    success: Rgb,
    warning: Rgb,
    info: Rgb,
    link: Rgb,
    code_bg: Rgb,
    code_fg: Rgb,
}

const DARK: Palette = Palette {
    background: Rgb(0x04, 0x16, 0x20),
    foreground: Rgb(0xe8, 0xf2, 0xf4),
    card: Rgb(0x0c, 0x32, 0x3c),
    popover: Rgb(0x14, 0x3e, 0x48),
    primary: Rgb(0xc5, 0xe8, 0xdc),
    muted: Rgb(0x07, 0x30, 0x38),
    muted_foreground: Rgb(0xa3, 0xba, 0xbf),
    accent: Rgb(0x0a, 0x2e, 0x38),
    destructive: Rgb(0xef, 0x70, 0x70),
    // --teal-accent: the --border token (#073038) is too faint for box-drawing lines.
    border: Rgb(0x2c, 0x67, 0x6d),
    success: Rgb(0x34, 0xd3, 0x99),
    warning: Rgb(0xfb, 0xbf, 0x24),
    info: Rgb(0x38, 0xbd, 0xf8),
    link: Rgb(0x3a, 0xe7, 0xba),
    code_bg: Rgb(0x02, 0x10, 0x17),
    code_fg: Rgb(0xd3, 0xe9, 0xec),
};

const LIGHT: Palette = Palette {
    background: Rgb(0xf3, 0xfa, 0xf7),
    foreground: Rgb(0x0a, 0x22, 0x2e),
    card: Rgb(0xf0, 0xf9, 0xf5),
    popover: Rgb(0xf4, 0xfd, 0xfa),
    primary: Rgb(0x0a, 0x63, 0x58),
    muted: Rgb(0xe8, 0xf2, 0xec),
    muted_foreground: Rgb(0x3a, 0x52, 0x4b),
    accent: Rgb(0xed, 0xf6, 0xf0),
    destructive: Rgb(0xda, 0x30, 0x2f),
    // --teal-200, for the same reason as the dark set's border.
    border: Rgb(0xab, 0xd4, 0xd8),
    success: Rgb(0x0f, 0x51, 0x32),
    warning: Rgb(0x85, 0x55, 0x00),
    info: Rgb(0x02, 0x72, 0xad),
    link: Rgb(0x06, 0x6c, 0x80),
    code_bg: Rgb(0x04, 0x16, 0x20),
    code_fg: Rgb(0xd3, 0xe9, 0xec),
};

/// The colours and styles the console draws with.
#[derive(Clone, Copy, Debug)]
pub struct Theme {
    pub mode: ColorMode,
    pub scheme: Scheme,
    palette: Palette,
}

impl Theme {
    pub fn new(mode: ColorMode, scheme: Scheme) -> Theme {
        Theme { mode, scheme, palette: if scheme == Scheme::Light { LIGHT } else { DARK } }
    }

    /// From the environment: `NO_COLOR`, `COLORTERM`, `TERM` and `COLORFGBG`.
    pub fn from_env(env: &dyn Fn(&str) -> Option<String>) -> Theme {
        let set = |name: &str| env(name).filter(|value| !value.is_empty());
        let term = set("TERM").unwrap_or_default();
        let mode = if set("NO_COLOR").is_some() || term == "dumb" {
            ColorMode::None
        } else if set("COLORTERM").is_some_and(|value| matches!(value.to_ascii_lowercase().as_str(), "truecolor" | "24bit")) {
            ColorMode::TrueColor
        } else if term.contains("256") {
            ColorMode::Ansi256
        } else {
            ColorMode::Ansi16
        };
        Theme::new(mode, scheme_from_colorfgbg(set("COLORFGBG").as_deref()))
    }

    /// No colour at all: what tests and `NO_COLOR` get.
    pub fn plain() -> Theme {
        Theme::new(ColorMode::None, Scheme::Dark)
    }

    fn color(&self, rgb: Rgb, ansi: Color) -> Option<Color> {
        match self.mode {
            ColorMode::None => None,
            ColorMode::TrueColor => Some(Color::Rgb(rgb.0, rgb.1, rgb.2)),
            ColorMode::Ansi256 => Some(Color::Indexed(nearest_256(rgb))),
            ColorMode::Ansi16 => Some(ansi),
        }
    }

    /// The token's foreground colour as a style, or no style without colour.
    fn fg(&self, rgb: Rgb, ansi: Color) -> Style {
        match self.color(rgb, ansi) {
            Some(color) => Style::new().fg(color),
            None => Style::new(),
        }
    }

    /// A background colour, only where the terminal's own background is replaced.
    fn bg(&self, style: Style, rgb: Rgb) -> Style {
        match self.mode {
            ColorMode::TrueColor | ColorMode::Ansi256 => match self.color(rgb, Color::Reset) {
                Some(color) => style.bg(color),
                None => style,
            },
            _ => style,
        }
    }

    /// The page: text on the background.
    pub fn base(&self) -> Style {
        self.bg(self.fg(self.palette.foreground, Color::Reset), self.palette.background)
    }

    /// Panels and dialogs, a step above the page.
    pub fn popover(&self) -> Style {
        self.bg(self.fg(self.palette.foreground, Color::Reset), self.palette.popover)
    }

    /// The sidebar and the top bar.
    pub fn card(&self) -> Style {
        self.bg(self.fg(self.palette.foreground, Color::Reset), self.palette.card)
    }

    pub fn text(&self) -> Style {
        self.fg(self.palette.foreground, Color::Reset)
    }

    pub fn muted(&self) -> Style {
        match self.mode {
            ColorMode::None => Style::new().add_modifier(Modifier::DIM),
            _ => self.fg(self.palette.muted_foreground, Color::Gray),
        }
    }

    pub fn heading(&self) -> Style {
        self.fg(self.palette.primary, Color::Cyan).add_modifier(Modifier::BOLD)
    }

    /// Small section labels, like the web console's kickers.
    pub fn kicker(&self) -> Style {
        self.fg(self.palette.link, Color::Cyan).add_modifier(Modifier::BOLD)
    }

    pub fn link(&self) -> Style {
        self.fg(self.palette.link, Color::Cyan).add_modifier(Modifier::UNDERLINED)
    }

    pub fn tone(&self, tone: Tone) -> Style {
        let p = &self.palette;
        match tone {
            Tone::Ok => self.fg(p.success, Color::Green),
            Tone::Warn => self.fg(p.warning, Color::Yellow),
            Tone::Error => self.fg(p.destructive, Color::Red),
            Tone::Info => self.fg(p.info, Color::Blue),
            Tone::Accent => self.fg(p.primary, Color::Cyan),
            Tone::Muted => self.muted(),
        }
    }

    /// A status chip: the tone, bold.
    pub fn pill(&self, tone: Tone) -> Style {
        self.tone(tone).add_modifier(Modifier::BOLD)
    }

    /// The selected row of a list or table.
    pub fn selected(&self) -> Style {
        match self.mode {
            ColorMode::None | ColorMode::Ansi16 => Style::new().add_modifier(Modifier::REVERSED),
            _ => self.bg(self.fg(self.palette.foreground, Color::Reset), self.palette.muted).add_modifier(Modifier::BOLD),
        }
    }

    /// The selected row when its list has the focus: stronger than [`Theme::selected`].
    pub fn focused(&self) -> Style {
        match self.mode {
            ColorMode::None | ColorMode::Ansi16 => Style::new().add_modifier(Modifier::REVERSED | Modifier::BOLD),
            _ => self.bg(self.fg(self.palette.background, Color::Reset), self.palette.primary).add_modifier(Modifier::BOLD),
        }
    }

    pub fn border(&self) -> Style {
        self.fg(self.palette.border, Color::DarkGray)
    }

    pub fn border_focused(&self) -> Style {
        match self.mode {
            ColorMode::None => Style::new().add_modifier(Modifier::BOLD),
            _ => self.fg(self.palette.primary, Color::Cyan).add_modifier(Modifier::BOLD),
        }
    }

    /// Code and commands: their own block colours, as the web console draws `<pre>`.
    pub fn code(&self) -> Style {
        self.bg(self.fg(self.palette.code_fg, Color::Reset), self.palette.code_bg)
    }

    /// A key name in the footer and the help.
    pub fn key(&self) -> Style {
        self.fg(self.palette.primary, Color::Cyan).add_modifier(Modifier::BOLD)
    }

    pub fn added(&self) -> Style {
        self.tone(Tone::Ok)
    }

    pub fn removed(&self) -> Style {
        self.tone(Tone::Error)
    }

    /// The accent fill behind a highlighted chip (the top bar's Review count, say).
    pub fn accent_fill(&self) -> Style {
        match self.mode {
            ColorMode::None | ColorMode::Ansi16 => Style::new().add_modifier(Modifier::BOLD),
            _ => self.bg(self.fg(self.palette.primary, Color::Cyan), self.palette.accent).add_modifier(Modifier::BOLD),
        }
    }
}

/// `COLORFGBG` is `fg;bg` (sometimes `fg;default;bg`): a light background is 7 or 9 to 15.
fn scheme_from_colorfgbg(value: Option<&str>) -> Scheme {
    let background = value.and_then(|value| value.rsplit(';').next()).and_then(|bg| bg.trim().parse::<u8>().ok());
    match background {
        Some(7) | Some(9..=15) => Scheme::Light,
        _ => Scheme::Dark,
    }
}

/// The nearest colour among xterm's 6x6x6 cube (16 to 231) and grey ramp (232 to 255).
fn nearest_256(rgb: Rgb) -> u8 {
    const LEVELS: [u8; 6] = [0, 95, 135, 175, 215, 255];
    let level = |value: u8| -> usize {
        let mut best = 0;
        for (index, level) in LEVELS.iter().enumerate() {
            if (i32::from(*level) - i32::from(value)).abs() < (i32::from(LEVELS[best]) - i32::from(value)).abs() {
                best = index;
            }
        }
        best
    };
    let distance = |a: Rgb, b: Rgb| -> i32 {
        let d = |x: u8, y: u8| (i32::from(x) - i32::from(y)).pow(2);
        d(a.0, b.0) + d(a.1, b.1) + d(a.2, b.2)
    };
    let (r, g, b) = (level(rgb.0), level(rgb.1), level(rgb.2));
    let cube = Rgb(LEVELS[r], LEVELS[g], LEVELS[b]);
    let cube_index = 16 + 36 * r + 6 * g + b;
    let average = (u32::from(rgb.0) + u32::from(rgb.1) + u32::from(rgb.2)) / 3;
    let grey_step = (average.saturating_sub(8) / 10).min(23) as u8;
    let grey_value = 8 + 10 * grey_step;
    let grey = Rgb(grey_value, grey_value, grey_value);
    if distance(rgb, grey) < distance(rgb, cube) {
        232 + grey_step
    } else {
        cube_index as u8
    }
}

/// The tone a status word carries, as the web console's `statusTone`.
pub fn status_tone(status: &str) -> Tone {
    match status {
        "ok" | "present" | "checked" | "conformance" | "adopt" => Tone::Ok,
        "warn" | "warning" | "missing" | "draft" | "trial" | "partial" => Tone::Warn,
        "error" | "violation" | "hold" => Tone::Error,
        "info" | "assess" | "planned" | "running" => Tone::Info,
        _ => Tone::Muted,
    }
}

/// The glyph drawn before a status, so it reads without colour: ✓ ok, ! warn, ✗ error, i info.
pub fn tone_glyph(tone: Tone) -> &'static str {
    match tone {
        Tone::Ok => "✓",
        Tone::Warn => "!",
        Tone::Error => "✗",
        Tone::Info => "i",
        Tone::Accent => "›",
        Tone::Muted => "·",
    }
}

/// A status as text that carries its meaning: `✓ ok`, `✗ error`, `· skipped`.
pub fn status_marker(status: &str) -> String {
    format!("{} {status}", tone_glyph(status_tone(status)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |name| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.to_string())
    }

    #[test]
    fn picks_the_colour_mode_from_the_environment() {
        assert_eq!(Theme::from_env(&env(&[("COLORTERM", "truecolor"), ("TERM", "xterm-256color")])).mode, ColorMode::TrueColor);
        assert_eq!(Theme::from_env(&env(&[("COLORTERM", "24bit")])).mode, ColorMode::TrueColor);
        assert_eq!(Theme::from_env(&env(&[("TERM", "xterm-256color")])).mode, ColorMode::Ansi256);
        assert_eq!(Theme::from_env(&env(&[("TERM", "xterm")])).mode, ColorMode::Ansi16);
        assert_eq!(Theme::from_env(&env(&[("TERM", "xterm-256color"), ("COLORTERM", "truecolor"), ("NO_COLOR", "1")])).mode, ColorMode::None);
        // An empty NO_COLOR does not count.
        assert_eq!(Theme::from_env(&env(&[("TERM", "xterm-256color"), ("NO_COLOR", "")])).mode, ColorMode::Ansi256);
        assert_eq!(Theme::from_env(&env(&[("TERM", "dumb")])).mode, ColorMode::None);
    }

    #[test]
    fn picks_light_only_when_the_terminal_says_so() {
        assert_eq!(Theme::from_env(&env(&[])).scheme, Scheme::Dark);
        assert_eq!(Theme::from_env(&env(&[("COLORFGBG", "15;0")])).scheme, Scheme::Dark);
        assert_eq!(Theme::from_env(&env(&[("COLORFGBG", "0;15")])).scheme, Scheme::Light);
        assert_eq!(Theme::from_env(&env(&[("COLORFGBG", "0;default;15")])).scheme, Scheme::Light);
        assert_eq!(Theme::from_env(&env(&[("COLORFGBG", "nonsense")])).scheme, Scheme::Dark);
    }

    #[test]
    fn maps_tokens_to_the_nearest_256_colour() {
        assert_eq!(nearest_256(Rgb(0, 0, 0)), 16);
        assert_eq!(nearest_256(Rgb(255, 255, 255)), 231);
        assert_eq!(nearest_256(Rgb(128, 128, 128)), 244);
        // The dark background is near black, the success green is a cube green.
        assert_eq!(nearest_256(DARK.background), 233);
        assert_eq!(nearest_256(DARK.success), 78);
    }

    #[test]
    fn no_color_draws_no_colour() {
        let theme = Theme::plain();
        for style in [theme.base(), theme.text(), theme.tone(Tone::Error), theme.code(), theme.heading()] {
            assert_eq!(style.fg, None);
            assert_eq!(style.bg, None);
        }
        assert!(theme.selected().add_modifier.contains(Modifier::REVERSED));
    }

    #[test]
    fn statuses_carry_a_marker() {
        assert_eq!(status_marker("ok"), "✓ ok");
        assert_eq!(status_marker("error"), "✗ error");
        assert_eq!(status_marker("warn"), "! warn");
        assert_eq!(status_marker("skipped"), "· skipped");
        assert_eq!(status_tone("trial"), Tone::Warn);
        assert_eq!(status_tone("hold"), Tone::Error);
    }
}
