// Setup's verification tools (step 1): the pinned toolchains, and the probe of what this
// machine has. "Check again" and the table's own probe button ask the same questions, so the
// checklist and the table agree.

import { commandLine, h, pill, prose, statusTone, toast } from "../dom.ts";
import { api, type ToolchainCheck } from "../api.ts";
import { loadSetup } from "../status.ts";
import { emit, store, track } from "../store.ts";
import type { SectionParts } from "./setup.ts";

let probe: ToolchainCheck[] | undefined;
let probing = false;

/** Whether the machine's tools are being checked again. */
export function toolsProbing(): boolean {
  return probing;
}

/** Check the machine's tools again for the checklist and, when it is shown, the table. */
export async function checkToolsAgain(repo: string, probeTable: boolean): Promise<void> {
  if (probing) return;
  probing = true;
  // Asked before the redraw, so the redraw finds the new answer on its way.
  const checklist = loadSetup(repo, true);
  emit();
  const report = (error: unknown) => toast(error instanceof Error ? error.message : String(error), "error");
  try {
    await checklist.catch(report);
    if (probeTable) {
      const result = await track("Probe toolchains", () => api.toolchains(), (value) => `${value.checks.filter((check) => check.status === "ok").length} of ${value.checks.length} installed`);
      probe = result.checks;
    }
  } catch (error) {
    report(error);
  } finally {
    probing = false;
    emit();
  }
}

const RING_NOTES: Record<string, string> = {
  adopt: "Use by default",
  trial: "Use on real work, with the pins",
  assess: "Read about it, try it aside",
  hold: "Do not start new work with it",
};

export function toolsSection(): SectionParts {
  const catalog = store.catalog!;
  const byId = new Map((probe ?? []).map((check) => [check.id.replace(/^toolchain\./u, ""), check]));
  const probeButton = h("button", {
    class: "primary-button",
    type: "button",
    "data-focus": "probe",
    disabled: probing,
    onclick: () => void checkToolsAgain(store.repo, true),
  }, probing ? "Probing…" : probe ? "Probe again" : "Probe this machine");
  const rings = ["adopt", "trial", "assess", "hold"];
  return {
    title: `Toolchains · ${catalog.toolchains.length}`,
    lede: "Every check runs a pinned version with telemetry off. The probe runs each tool's version command with a timeout; it installs nothing.",
    controls: probeButton,
    body: [
      h("div", { class: "ring-legend" }, rings.map((ring) => h("span", null, pill(ring, statusTone(ring)), " ", RING_NOTES[ring]))),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h("thead", null, h("tr", null, ["Tool", "Ring", "Pin", "On this machine", "Purpose"].map((label) => h("th", null, label)))),
          h(
            "tbody",
            null,
            catalog.toolchains.map((tool) => {
              const check = byId.get(tool.id);
              return h(
                "tr",
                null,
                h("td", null, h("strong", null, tool.name), h("small", null, tool.kind)),
                h("td", null, pill(tool.ring, statusTone(tool.ring))),
                h("td", { class: "mono" }, tool.version || "—"),
                h("td", null, check ? [pill(check.status === "ok" ? check.version ?? "ok" : check.status, statusTone(check.status === "not-installed" ? "missing" : check.status)), h("small", null, check.detail)] : h("span", { class: "muted small" }, "not probed")),
                h("td", null, h("p", { class: "small" }, prose(tool.purpose)), tool.traps ? h("small", { class: "muted" }, `${tool.traps} known trap${tool.traps === 1 ? "" : "s"} in toolchains.yaml`) : null),
              );
            }),
          ),
        ),
      ),
      commandLine("./bin/agentctl spec toolchains"),
    ],
  };
}
