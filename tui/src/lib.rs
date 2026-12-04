//! The CI Agent Sync console in a terminal: another front end to the console's loopback HTTP
//! API, beside the web console and the desktop shell.
//!
//! - [`launch`] finds the CI Agent Sync checkout and Node, starts the console on a free
//!   loopback port and stops it on exit (or [`launch::attach`]es to a running one).
//! - [`api`] is a typed client for every route and action; [`http`] is the small HTTP/1.1
//!   client under it, loopback only. Every write needs a [`widgets::confirm::Confirmed`].
//! - [`live`] follows the live check events; [`status`] mirrors the repository status
//!   contract; [`store`] holds what every view reads.
//! - [`handoff`] writes the commands and prompts to copy.
//! - [`app`] is the state machine (keys, routes, overlays, jobs, live events); [`ui`] draws it
//!   with [`theme`] colours; [`views`] are the four screens, [`sidebar`] the left column,
//!   `menu` the command palette's entries and [`widgets`] what they draw with.
//! - [`terminal`] enters and always restores the terminal.
//!
//! The page token stays in memory: it is never printed, logged, written or shown.

pub mod api;
pub mod app;
pub mod args;
pub mod codec;
pub mod handoff;
pub mod http;
pub mod launch;
pub mod line_diff;
pub mod live;
mod menu;
pub mod review;
pub mod sidebar;
pub mod status;
pub mod store;
pub mod terminal;
pub mod text;
pub mod theme;
pub mod ui;
pub mod views;
pub mod widgets;
