import { h, pill, prose, type Child } from "../dom.ts";
import { store } from "../store.ts";

export function agentsView(): Child {
  const catalog = store.catalog!;
  const serverRisk = new Map<string, boolean>();
  for (const bundle of catalog.bundles) for (const server of bundle.servers) if (bundle.high_risk) serverRisk.set(server, true);
  return h(
    "div",
    { class: "view" },
    h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Harnesses & MCP"), h("h1", null, "One policy, every agent"), h("p", { class: "lede" }, "Provider routes, MCP bundles and skills travel between harnesses. Sessions, OAuth state and device identity stay in each app; credential values stay in 1Password."))),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Harnesses"), h("h2", null, `${catalog.harnesses.length} agent harnesses`)),
      h("div", { class: "card-grid" }, catalog.harnesses.map((harness) => h("article", { class: "mini-card" }, h("h3", null, harness.name), harness.command ? h("code", null, harness.command) : null, h("div", { class: "chip-row" }, harness.capabilities.slice(0, 6).map((capability) => h("span", { class: "chip static" }, capability)))))),
    ),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Capability bundles"), h("h2", null, "What a profile can enable")),
      h("div", { class: "card-grid" }, catalog.bundles.map((bundle) => h("article", { class: `mini-card${bundle.high_risk ? " risk" : ""}` }, h("header", null, h("h3", null, bundle.name), bundle.high_risk ? pill("high risk", "error") : pill("reviewed", "ok")), h("p", { class: "small" }, prose(bundle.description ?? "")), h("div", { class: "chip-row" }, bundle.servers.map((server) => h("span", { class: "chip static" }, server)))))),
    ),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "MCP registry"), h("h2", null, `${catalog.mcp_servers.length} reviewed servers, off until enabled`)),
      h("div", { class: "table-wrap" }, h("table", { class: "table" }, h("thead", null, h("tr", null, ["Server", "Transport", "State", "Capability", "Clients"].map((label) => h("th", null, label)))), h("tbody", null, catalog.mcp_servers.map((server) => h("tr", null, h("td", null, h("strong", null, server.name), serverRisk.get(server.id) ? pill("high risk", "error") : null, h("small", null, server.owner)), h("td", { class: "mono" }, server.transport), h("td", null, pill(server.state.replaceAll("_", " "), server.state === "opt_in" ? "info" : "muted")), h("td", null, server.capability || "—"), h("td", { class: "small" }, server.clients.join(", "))))))),
    ),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Providers"), h("h2", null, "Model and companion routes")),
      h("div", { class: "table-wrap" }, h("table", { class: "table" }, h("thead", null, h("tr", null, ["Provider", "Class", "Credential reference", "Primary clients"].map((label) => h("th", null, label)))), h("tbody", null, catalog.providers.map((provider) => h("tr", null, h("td", null, h("strong", null, provider.name)), h("td", null, pill(provider.class, provider.class === "companion" ? "accent" : "muted")), h("td", { class: "mono small" }, provider.env || provider.endpoint_env || "—"), h("td", { class: "small" }, provider.clients.join(", "))))))),
      h("p", { class: "muted small" }, "Only environment variable names are shown; values never reach the browser."),
    ),
  );
}
