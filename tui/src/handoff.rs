//! What the console hands to a terminal or an agent, as text to copy: shell quoting, the sync
//! prompt, the agent commands and the palette's list of commands. Nothing here is ever run.

use crate::api::{Catalog, Repo};
use crate::status::{RepoStatus, StageStatus};

const CLAUDE_ALLOWED: &str = "Read,Edit,Write,Glob,Grep,Bash(agentctl spec check:*),Bash(./bin/agentctl spec check:*),Bash(npm test:*)";
// Every command line that signs off, as the guardrails `skills link` writes ask about them.
const CLAUDE_DENIED: &str = "Bash(agentctl spec accept:*),Bash(./bin/agentctl spec accept:*),Bash(agentctl accept:*),Bash(./bin/agentctl accept:*),Bash(agent-sync spec accept:*),Bash(./bin/agent-sync spec accept:*),Bash(agent-sync accept:*),Bash(./bin/agent-sync accept:*),Bash(agentctl agentctl:*),Bash(agent-sync agentctl:*),Bash(./bin/agent-sync agentctl:*),Edit(gen/**),Edit(spec/lock.json),Edit(.spec-cache/**)";

/// POSIX single quotes: safe for any text, newlines included.
pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// A repository's display path for a shell: as is when plain, `"$HOME"/'…'` for a home path,
/// quoted otherwise.
pub fn shell_path(display: &str) -> String {
    let plain = display.strip_prefix('~').unwrap_or(display).chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'));
    if plain {
        return display.to_string();
    }
    if let Some(rest) = display.strip_prefix("~/") {
        return format!("\"$HOME\"/{}", shell_quote(rest));
    }
    shell_quote(display)
}

/// `command` run in `repo` from anywhere: as it is in this store, else after `cd`.
pub fn in_repo(repo: Option<&Repo>, command: &str) -> String {
    match repo {
        Some(repo) if !repo.is_self => format!("cd {} && {command}", shell_path(&repo.display)),
        _ => command.to_string(),
    }
}

/// A prompt that asks an agent to bring code and specs back in line, from the repository's
/// status, as the web console's.
pub fn sync_prompt(status: Option<&RepoStatus>) -> String {
    let last = status.and_then(|status| status.check.last.as_ref());
    // A sign-off writes no run record, so once nothing waits the review stage is old news.
    let signed_off = status.is_some_and(|status| status.counts.signoff.waiting == 0);
    let report = match last {
        None => "2. Fix the first failing stage, then run the check again.".to_string(),
        Some(last) => {
            let failing: Vec<String> = last
                .stages
                .iter()
                .filter(|stage| matches!(stage.status, StageStatus::Error | StageStatus::Warn) && !(signed_off && stage.stage == "review"))
                .map(|stage| format!("   - {}: {}, {}", stage.stage, stage.status.word(), stage.reason))
                .collect();
            if failing.is_empty() {
                "2. The last check had no failing stage. This check never runs replay, types, proof or explore; for any other skipped stage, add what its reason says is missing, then run it again.".to_string()
            } else {
                format!("2. The last check reported:\n{}", failing.join("\n"))
            }
        }
    };
    let start = match last.and_then(|last| last.agent_next.as_deref()).filter(|next| !next.is_empty()) {
        Some(next) => format!("3. Start with: {next}"),
        None => "3. Work through the stages in order: model, always, sometimes, replay, types, proof, tests, traces, explore, review.".to_string(),
    };
    [
        "Bring the code and the literate specs of this repository back in line, using CI Agent Sync.".to_string(),
        "1. Run `agentctl spec check --repo .` and read the `next:` line it prints.".to_string(),
        report,
        start,
        "4. When behaviour changes, change spec/**/*.md first. Never edit gen/**, spec/lock.json or .spec-cache/**.".to_string(),
        "5. Repeat until no stage fails, then stop, tell me which stages were skipped or warned, and ask me to review. Never sign off yourself: run no `accept` command, however it is spelled.".to_string(),
    ]
    .join("\n")
}

/// A Claude Code command for the prompt, with least privilege: edits and the check only.
pub fn claude_command(repo: Option<&Repo>, prompt: &str) -> String {
    let path = shell_path(repo.map(|repo| repo.display.as_str()).unwrap_or("."));
    format!("cd {path} && claude -p {} --permission-mode acceptEdits --allowedTools \"{CLAUDE_ALLOWED}\" --disallowedTools \"{CLAUDE_DENIED}\"", shell_quote(prompt))
}

/// A Codex command for the prompt, in a workspace-write sandbox.
pub fn codex_command(repo: Option<&Repo>, prompt: &str) -> String {
    let path = shell_path(repo.map(|repo| repo.display.as_str()).unwrap_or("."));
    format!("codex exec -C {path} -s workspace-write {}", shell_quote(prompt))
}

const BASE_COMMANDS: [(&str, &str); 10] = [
    ("./bin/agentctl doctor --json", "Check the machine"),
    ("./bin/agentctl spec toolchains", "Probe the pinned verification toolchains"),
    ("./bin/agentctl spec check --repo .", "Run the check"),
    ("./bin/agentctl spec studio --repo .", "Open this repository's specs in the console"),
    ("./bin/agentctl skills plan", "Where each default skill is installed"),
    ("./bin/agentctl render --agent all", "Generate portable config"),
    ("./bin/agentctl backup --dry-run", "Preview a redacted backup"),
    ("./bin/agentctl sync", "Plan a sync (no writes)"),
    ("./bin/agentctl platform preflight --json", "Read-only platform preflight"),
    ("./bin/agentctl worktrees list", "Who made each worktree of this repository, and why"),
];

/// The commands the palette can copy, as the web console's palette: the base commands, then
/// each phase's, workflow pack's and blueprint's (a later entry renames an earlier one).
pub fn copy_commands(catalog: Option<&Catalog>) -> Vec<(String, String)> {
    let mut commands: Vec<(String, String)> = BASE_COMMANDS.iter().map(|(command, detail)| (command.to_string(), detail.to_string())).collect();
    let mut set = |command: String, detail: String| match commands.iter_mut().find(|(known, _)| *known == command) {
        Some(entry) => entry.1 = detail,
        None => commands.push((command, detail)),
    };
    if let Some(catalog) = catalog {
        for phase in &catalog.phases {
            set(format!("./bin/{}", phase.command), format!("{}: {}", phase.title, phase.gate));
        }
        for pack in &catalog.workflows {
            if !pack.command.is_empty() {
                set(pack.command.clone(), format!("Workflow · {}", pack.name));
            }
        }
        for blueprint in &catalog.blueprints {
            set(format!("./bin/{}", blueprint.command), format!("Blueprint · {}", blueprint.name));
        }
    }
    commands
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_for_a_posix_shell() {
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
        assert_eq!(shell_path("~/devel/ci/demo"), "~/devel/ci/demo");
        assert_eq!(shell_path("~/My Projects/demo"), "\"$HOME\"/'My Projects/demo'");
        assert_eq!(shell_path("/tmp/a b"), "'/tmp/a b'");
        assert_eq!(shell_path("/tmp/$(x)"), "'/tmp/$(x)'");
    }

    #[test]
    fn writes_the_sync_prompt_like_the_web_console() {
        let none = sync_prompt(None);
        assert!(none.contains("2. Fix the first failing stage"));
        assert!(none.contains("3. Work through the stages in order"));
        let notes: RepoStatus = serde_json::from_str(include_str!("../../src/fixtures/status/status-demo-notes.json")).unwrap();
        assert_eq!(notes.counts.signoff.waiting, 9);
        let waiting = sync_prompt(Some(&notes));
        assert!(waiting.contains("   - review: warn, "), "{waiting}");
        let mut signed = notes.clone();
        signed.counts.signoff.waiting = 0;
        assert!(!sync_prompt(Some(&signed)).contains("- review:"));
        let broken: RepoStatus = serde_json::from_str(include_str!("../../src/fixtures/status/status-demo-broken.json")).unwrap();
        let prompt = sync_prompt(Some(&broken));
        assert!(prompt.contains("2. The last check reported:\n   - "), "{prompt}");
        let agent_next = broken.check.last.as_ref().and_then(|last| last.agent_next.clone()).unwrap();
        assert!(prompt.contains(&format!("3. Start with: {agent_next}")), "{prompt}");
        let green: RepoStatus = serde_json::from_str(include_str!("../../src/fixtures/status/status-all-green.json")).unwrap();
        let prompt = sync_prompt(Some(&green));
        assert!(prompt.contains("2. The last check had no failing stage. This check never runs replay, types, proof or explore;"), "{prompt}");
        assert!(prompt.contains("5. Repeat until no stage fails, then stop, tell me which stages were skipped or warned"), "{prompt}");
        let command = claude_command(None, "it's");
        assert!(command.starts_with("cd . && claude -p 'it'\\''s' --permission-mode acceptEdits"));
        assert_eq!(codex_command(None, "go"), "codex exec -C . -s workspace-write 'go'");
    }

    #[test]
    fn runs_a_command_in_another_repository_after_cd() {
        let other = Repo { display: "~/devel/ci/demo".into(), ..Repo::default() };
        assert_eq!(in_repo(Some(&other), "agentctl review"), "cd ~/devel/ci/demo && agentctl review");
        let own = Repo { is_self: true, display: "~/devel/ci/CI-Agent-Sync".into(), ..Repo::default() };
        assert_eq!(in_repo(Some(&own), "agentctl review"), "agentctl review");
        assert_eq!(in_repo(None, "agentctl review"), "agentctl review");
    }

    #[test]
    fn lists_copy_commands_once() {
        let commands = copy_commands(None);
        assert_eq!(commands.len(), 10);
        assert_eq!(commands[2].0, "./bin/agentctl spec check --repo .");
    }
}
