import { commandLine, confirmDialog, h, pill, statusTone, toast, type Child } from "../dom.ts";
import { api } from "../api.ts";
import { emit, track } from "../store.ts";

type CheckResult = { kind?: string; status: string; message?: string; exit_code?: number; data?: unknown };
const results = new Map<string, CheckResult>();
const busy = new Set<string>();

function summarize(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const record = data as Record<string, unknown>;
  const summary = record.summary as Record<string, number> | undefined;
  if (summary) return Object.entries(summary).map(([key, value]) => `${value} ${key}`).join(" · ");
  const checks = record.checks as unknown[] | undefined;
  if (Array.isArray(checks)) return `${checks.length} checks`;
  const records = record.records as unknown[] | undefined;
  if (Array.isArray(records)) return `${records.length} files in the plan`;
  return "";
}

function checkCard(kind: string, title: string, body: string, command: string): HTMLElement {
  const result = results.get(kind);
  return h(
    "article",
    { class: "op-card" },
    h("header", null, h("h3", null, title), result ? pill(result.status, statusTone(result.status)) : pill("read-only", "muted")),
    h("p", { class: "small" }, body),
    result ? h("p", { class: "small mono" }, result.message || summarize(result.data) || `exit ${result.exit_code ?? 0}`) : null,
    h("footer", null, h("button", {
      class: "secondary-button",
      type: "button",
      disabled: busy.has(kind),
      onclick: async () => {
        busy.add(kind);
        emit();
        try {
          results.set(kind, await track(title, () => api.check(kind), (value) => value.message || summarize(value.data) || value.status));
        } catch (error) {
          results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
        } finally {
          busy.delete(kind);
          emit();
        }
      },
    }, busy.has(kind) ? "Running…" : "Run"), commandLine(command)),
  );
}

function actionCard(kind: "render" | "backup", title: string, body: string, confirmText: string): HTMLElement {
  const result = results.get(kind);
  return h(
    "article",
    { class: "op-card" },
    h("header", null, h("h3", null, title), result ? pill(result.status, statusTone(result.status)) : pill("local write", "warn")),
    h("p", { class: "small" }, body),
    result?.message ? h("p", { class: "small mono" }, result.message) : null,
    h("footer", null, h("button", {
      class: "primary-button",
      type: "button",
      onclick: async () => {
        if (!(await confirmDialog(title, h("p", null, confirmText), title))) return;
        try {
          const value = await track(title, () => (kind === "render" ? api.render() : api.backup()));
          results.set(kind, value);
          toast(value.message ?? "Done", "ok");
        } catch (error) {
          results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
        }
        emit();
      },
    }, title)),
  );
}

export function operateView(): Child {
  return h(
    "div",
    { class: "view" },
    h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Operate"), h("h1", null, "Keep the machine and the fleet honest"), h("p", { class: "lede" }, "Read-only checks report evidence. The two local actions write only under the ignored local/ folder, and only after you confirm."))),
    h("div", { class: "op-grid" },
      actionCard("render", "Generate portable config", "Renders every harness's portable artifacts under local/rendered/. Native app state is not touched.", "Writes portable artifacts under local/rendered/ in this store. No harness configuration or credential is changed."),
      actionCard("backup", "Create redacted backup", "Snapshots the agent configs found on this machine under local/backups/, with credential values redacted.", "Copies the agent configs on this machine into local/backups/, redacting credential values. Sessions, OAuth stores and databases are skipped."),
      checkCard("backup-plan", "Preview backup", "Lists the files a backup would include, and skips missing ones.", "./bin/agentctl backup --dry-run"),
      checkCard("doctor", "Doctor", "Commands, configs, endpoints and the credential backend on this machine.", "./bin/agentctl doctor --json"),
      checkCard("fleet", "Fleet smoke", "Tailscale and Hub liveness for the named targets.", "./bin/agentctl fleet smoke --json"),
      checkCard("marketplace", "Marketplace audit", "Release tags, Hub and Memory wiring, and image pins.", "./bin/agentctl marketplace audit --strict"),
    ),
    h("div", { class: "quiet-note" }, h("strong", null, "Not here on purpose. "), "Sync, credential import, fleet changes and deploys stay in the terminal, where each one shows its plan and asks before it writes.", commandLine("./bin/agentctl sync")),
  );
}
