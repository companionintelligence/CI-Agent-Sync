import { commandLine, h, pill, type Child } from "../dom.ts";
import { store } from "../store.ts";

const WRITES: Record<string, [string, "ok" | "warn" | "error"]> = {
  false: ["read-only", "ok"],
  false_until_confirmed: ["writes after confirmation", "warn"],
  true: ["writes, ledger required", "error"],
};

export function workflowsView(): Child {
  const catalog = store.catalog!;
  return h(
    "div",
    { class: "view" },
    h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Workflows"), h("h1", null, `${catalog.workflows.length} workflow packs`), h("p", { class: "lede" }, "A portable task vocabulary. A harness may render a pack as a skill, prompt or command, but it keeps the approval policy."))),
    h(
      "div",
      { class: "workflow-list" },
      catalog.workflows.map((pack) => {
        const [label, tone] = WRITES[pack.writes] ?? [pack.writes, "muted"];
        return h(
          "article",
          { class: "workflow" },
          h("header", null, h("h3", null, pack.name), pill(label, tone)),
          h("ol", { class: "sequence" }, pack.sequence.map((step) => h("li", null, step.replaceAll("-", " ")))),
          h("div", { class: "meta" }, pack.profiles.length ? h("span", null, h("span", { class: "label" }, "Profiles "), pack.profiles.join(", ")) : null, pack.bundles.length ? h("span", null, h("span", { class: "label" }, "Bundles "), pack.bundles.join(", ")) : null, pack.output ? h("span", null, h("span", { class: "label" }, "Output "), pack.output) : null),
          pack.requires.length ? h("div", { class: "chip-row" }, h("span", { class: "label" }, "Requires"), pack.requires.map((item) => h("span", { class: "chip static" }, item.replaceAll("_", " ")))) : null,
          pack.command ? commandLine(pack.command) : null,
        );
      }),
    ),
  );
}
