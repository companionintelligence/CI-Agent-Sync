import { commandLine, h, pill, prose, statusTone, type Child } from "../dom.ts";
import { api, type ToolchainCheck } from "../api.ts";
import { emit, store, track } from "../store.ts";

let probe: ToolchainCheck[] | undefined;
let probing = false;

const RING_NOTES: Record<string, string> = {
  adopt: "Use by default",
  trial: "Use on real work, with the pins",
  assess: "Read about it, try it aside",
  hold: "Do not start new work with it",
};

export function toolchainsView(): Child {
  const catalog = store.catalog!;
  const byId = new Map((probe ?? []).map((check) => [check.id.replace(/^toolchain\./u, ""), check]));
  const probeButton = h("button", {
    class: "primary-button",
    type: "button",
    disabled: probing,
    onclick: async () => {
      probing = true;
      emit();
      try {
        const result = await track("Probe toolchains", () => api.toolchains(), (value) => `${value.checks.filter((check) => check.status === "ok").length} of ${value.checks.length} installed`);
        probe = result.checks;
      } finally {
        probing = false;
        emit();
      }
    },
  }, probing ? "Probing…" : probe ? "Probe again" : "Probe this machine");
  const rings = ["adopt", "trial", "assess", "hold"];
  return h(
    "div",
    { class: "view" },
    h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Toolchains"), h("h1", null, "Formal tools, pinned exactly"), h("p", { class: "lede" }, "Every check runs a pinned version with telemetry off. The probe runs each tool's version command with a timeout; it installs nothing.")), h("div", { class: "head-actions" }, probeButton)),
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
  );
}
