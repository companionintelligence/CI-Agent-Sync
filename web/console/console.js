"use strict";
(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // web/console/src/dom.ts
  function h(tag, props = null, ...children2) {
    const element = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === void 0 || value === null || value === false) continue;
        if (key.startsWith("on") && typeof value === "function") {
          element.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === "class") {
          element.className = String(value);
        } else if (key === "dataset" && typeof value === "object") {
          for (const [name, data] of Object.entries(value)) element.dataset[name] = data;
        } else if (value === true) {
          element.setAttribute(key, "");
        } else {
          element.setAttribute(key, String(value));
        }
      }
    }
    append(element, children2);
    return element;
  }
  function append(parent, children2) {
    for (const child of children2) {
      if (child === null || child === void 0 || child === false) continue;
      if (Array.isArray(child)) append(parent, child);
      else parent.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
    }
  }
  var SVG_NS = "http://www.w3.org/2000/svg";
  function s(tag, attrs = {}, ...children2) {
    const element = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) if (value !== void 0) element.setAttribute(key, String(value));
    for (const child of children2) element.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    return element;
  }
  function mount(container, ...children2) {
    container.replaceChildren();
    append(container, children2);
  }
  function focusKey(element) {
    const key = element.getAttribute("data-focus");
    if (key) return `key:${key}`;
    if (element.id) return `id:${element.id}`;
    const label = element.getAttribute("aria-label");
    return [element.tagName, element.getAttribute("href") ?? "", label ?? (element.textContent ?? "").trim()].join("\n");
  }
  function keepFocus(container, redraw) {
    const active = document.activeElement;
    if (!active || active === container || !container.contains(active)) {
      redraw();
      return;
    }
    const key = focusKey(active);
    const peers = () => Array.from(container.querySelectorAll(active.tagName)).filter((item) => focusKey(item) === key);
    const index = peers().indexOf(active);
    redraw();
    if (active.isConnected) return;
    const found = peers();
    const target = found[Math.min(index, found.length - 1)];
    target?.focus({ preventScroll: true });
    if (!target || document.activeElement !== target) container.focus({ preventScroll: true });
  }
  function prose(text2) {
    return text2.split(/(`[^`]+`)/u).filter(Boolean).map((part) => part.startsWith("`") && part.endsWith("`") ? h("code", null, part.slice(1, -1)) : part);
  }
  async function copy(text2, button) {
    try {
      await navigator.clipboard.writeText(text2);
      if (button) flash(button, "Copied");
    } catch {
      if (button) flash(button, "Select and copy");
    }
  }
  function flash(button, label) {
    const before = button.textContent;
    button.textContent = label;
    button.setAttribute("data-flash", "");
    window.setTimeout(() => {
      button.textContent = before;
      button.removeAttribute("data-flash");
    }, 1400);
  }
  function commandBlock(command, label = "Run in Terminal") {
    const button = h("button", { class: "copy", type: "button", "data-focus": `copy:${label}`, onclick: () => copy(command, button) }, "Copy");
    return h("div", { class: "command" }, h("div", { class: "command-head" }, h("span", null, label), button), h("pre", null, h("code", null, command)));
  }
  function commandLine(command) {
    const button = h("button", { class: "copy inline", type: "button", "aria-label": `Copy ${command}`, onclick: () => copy(command, button) }, "Copy");
    return h("div", { class: "command-line" }, h("code", null, command), button);
  }
  function pill(label, tone = "muted", title) {
    return h("span", { class: `pill tone-${tone}`, title }, label);
  }
  function statusTone(status) {
    switch (status) {
      case "ok":
      case "present":
      case "checked":
      case "conformance":
      case "adopt":
        return "ok";
      case "warn":
      case "warning":
      case "missing":
      case "draft":
      case "trial":
        return "warn";
      case "error":
      case "violation":
      case "hold":
        return "error";
      case "info":
      case "assess":
      case "planned":
        return "info";
      default:
        return "muted";
    }
  }
  function emptyState(title, body, action) {
    return h("div", { class: "empty" }, h("strong", null, title), h("p", null, body), action);
  }
  function confirmDialog(title, body, confirmLabel = "Confirm", tone = "primary") {
    return new Promise((resolveChoice) => {
      const finish = (value) => {
        backdrop.remove();
        window.removeEventListener("keydown", onKey);
        resolveChoice(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") finish(false);
      };
      const confirmButton = h("button", { class: tone === "danger" ? "danger-button" : "primary-button", type: "button", onclick: () => finish(true) }, confirmLabel);
      const backdrop = h(
        "div",
        { class: "dialog-backdrop", onclick: (event) => {
          if (event.target === backdrop) finish(false);
        } },
        h(
          "div",
          { class: "dialog", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "dialog-title" },
          h("h2", { id: "dialog-title" }, title),
          h("div", { class: "dialog-body" }, body),
          h("footer", null, h("button", { class: "secondary-button", type: "button", onclick: () => finish(false) }, "Cancel"), confirmButton)
        )
      );
      window.addEventListener("keydown", onKey);
      document.body.appendChild(backdrop);
      confirmButton.focus();
    });
  }
  function toast(message3, tone = "info") {
    let host = document.getElementById("toasts");
    if (!host) {
      host = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
      document.body.appendChild(host);
    }
    const item = h("div", { class: `toast tone-${tone}` }, message3);
    host.appendChild(item);
    window.setTimeout(() => item.remove(), 5200);
  }

  // web/console/src/api.ts
  var TOKEN = document.querySelector('meta[name="agent-atlas-token"]')?.content ?? "";
  var TAB_ID = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  var ApiError = class extends Error {
    constructor(message3, status) {
      super(message3);
      this.status = status;
    }
  };
  async function readJson(response) {
    const text2 = await response.text();
    let body;
    try {
      body = JSON.parse(text2);
    } catch {
      throw new ApiError(text2.slice(0, 200) || response.statusText, response.status);
    }
    const record = body;
    if (!response.ok && record.status === "error") throw new ApiError(record.message || response.statusText, response.status);
    return body;
  }
  async function get(path) {
    const response = await fetch(path, { headers: { accept: "application/json" }, cache: "no-store" });
    return readJson(response);
  }
  async function act(name, body = {}) {
    const response = await fetch(`/api/action/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-atlas-token": TOKEN },
      body: JSON.stringify({ ...body, confirm: true })
    });
    return readJson(response);
  }
  var api = {
    catalog: () => get("/api/console/catalog"),
    repos: () => get("/api/console/repos"),
    specs: (repo) => get(`/api/console/specs?repo=${encodeURIComponent(repo)}`),
    toolchains: () => get("/api/console/toolchains"),
    skillsPlan: () => get("/api/console/skills-plan"),
    runtime: () => get("/api/console/runtime"),
    check: (kind) => get(`/api/check/${kind}`),
    specCheck: (repo) => act("spec-check", { repo, tab: TAB_ID }),
    worktrees: (repo) => get(`/api/console/worktrees?repo=${encodeURIComponent(repo)}`),
    specSource: (repo, file) => get(`/api/console/spec-source?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}`),
    specNew: (repo, name) => act("spec-new", { repo, name }),
    /** `base` is the hash the text was loaded with; the server refuses the save (409) when the file changed since. */
    specSave: (repo, file, content, base) => act("spec-save", { repo, file, content, base }),
    specAccept: (repo, allowUnproved = false) => act("spec-accept", { repo, allowUnproved }),
    linkPlan: (repo, agents, guardrails) => get(`/api/console/link-plan?repo=${encodeURIComponent(repo)}&agents=${encodeURIComponent(agents.join(","))}&guardrails=${guardrails ? "1" : "0"}`),
    link: (repo, agents, guardrails) => act("skills-link", { repo, agents, guardrails }),
    scaffoldPlan: (blueprint, name) => get(`/api/console/scaffold-plan?blueprint=${encodeURIComponent(blueprint)}&name=${encodeURIComponent(name)}`),
    scaffold: (blueprint, name) => act("scaffold", { blueprint, name }),
    render: () => act("render"),
    backup: () => act("backup")
  };

  // web/console/src/store.ts
  var REPO_KEY = "ci-agent-sync.console.repo";
  var RUNS_KEY = "ci-agent-sync.console.runs";
  var RunningRepos = class {
    constructor() {
      __publicField(this, "counts", /* @__PURE__ */ new Map());
    }
    has(id) {
      return (this.counts.get(id) ?? 0) > 0;
    }
    add(id) {
      this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
    }
    delete(id) {
      const left = (this.counts.get(id) ?? 0) - 1;
      if (left > 0) this.counts.set(id, left);
      else this.counts.delete(id);
    }
  };
  var store = {
    jobs: [],
    drawer: false,
    catalog: void 0,
    runtime: void 0,
    repos: [],
    workspaceRoot: "",
    repo: localStorage.getItem(REPO_KEY) || "self",
    specs: /* @__PURE__ */ new Map(),
    runs: readRuns(),
    running: new RunningRepos(),
    error: ""
  };
  var listeners = /* @__PURE__ */ new Set();
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  function emit(scope2 = "view") {
    for (const listener of listeners) listener(scope2);
  }
  function readRuns() {
    try {
      const parsed = JSON.parse(localStorage.getItem(RUNS_KEY) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  async function boot() {
    const [catalog, repos, runtime] = await Promise.all([api.catalog(), api.repos(), api.runtime().catch(() => void 0)]);
    store.catalog = catalog;
    store.runtime = runtime;
    store.repos = repos.repos;
    store.workspaceRoot = repos.root;
    if (!store.repos.some((repo) => repo.id === store.repo)) store.repo = "self";
    emit();
  }
  function currentRepo() {
    return store.repos.find((repo) => repo.id === store.repo);
  }
  function chooseRepo(id) {
    store.repo = id;
    localStorage.setItem(REPO_KEY, id);
    emit();
  }
  async function loadSpecs(force = false) {
    const id = store.repo;
    const cached = store.specs.get(id);
    if (cached && !force) return cached;
    const payload = await api.specs(id);
    store.specs.set(id, payload);
    emit("chrome");
    return payload;
  }
  var jobIds = 0;
  function addJob(kind, repo = store.repo, started2 = (/* @__PURE__ */ new Date()).toISOString()) {
    const job = { id: ++jobIds, kind, repo, status: "running", message: "Running\u2026", started: started2 };
    store.jobs.unshift(job);
    store.jobs.splice(50);
    return job;
  }
  function saveRun(id, run) {
    store.runs[id] = run;
    try {
      localStorage.setItem(RUNS_KEY, JSON.stringify(store.runs));
    } catch {
    }
  }
  async function track(kind, work, describe = (result) => result.message ?? result.status ?? "done") {
    const job = addJob(kind);
    emit("chrome");
    try {
      const result = await work();
      job.status = result.status === "error" ? "error" : result.status === "warn" ? "warn" : "ok";
      job.message = describe(result);
      return result;
    } catch (error) {
      job.status = "error";
      job.message = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      job.finished = (/* @__PURE__ */ new Date()).toISOString();
      emit("chrome");
    }
  }
  function clearJobs() {
    store.jobs = store.jobs.filter((job) => job.status === "running");
    emit("chrome");
  }
  function toggleDrawer(open2 = !store.drawer) {
    store.drawer = open2;
    emit("chrome");
  }
  async function runChecks() {
    const id = store.repo;
    store.running.add(id);
    emit();
    try {
      const run = await track("10-stage check", () => api.specCheck(id), (result) => result.next?.action ?? result.status);
      saveRun(id, { ...run, at: (/* @__PURE__ */ new Date()).toISOString() });
      store.specs.delete(id);
      return run;
    } finally {
      store.running.delete(id);
      emit();
    }
  }

  // web/console/src/palette.ts
  var VIEWS = [
    ["overview", "Overview"],
    ["pipeline", "Pipeline"],
    ["specs", "Specs"],
    ["blueprints", "Blueprints"],
    ["toolchains", "Toolchains"],
    ["skills", "Skills"],
    ["agents", "Harnesses & MCP"],
    ["workflows", "Workflows"],
    ["operate", "Operate"],
    ["worktrees", "Worktrees"]
  ];
  var BASE_COMMANDS = [
    ["./bin/agentctl doctor --json", "Check the machine"],
    ["./bin/agentctl spec toolchains", "Probe the pinned verification toolchains"],
    ["./bin/agentctl spec check --repo .", "Run the 10-stage check"],
    ["./bin/agentctl spec studio --repo .", "Open Spec Studio for side-by-side review"],
    ["./bin/agentctl skills plan", "Where each default skill is installed"],
    ["./bin/agentctl render --agent all", "Generate portable config"],
    ["./bin/agentctl backup --dry-run", "Preview a redacted backup"],
    ["./bin/agentctl sync", "Plan a sync (no writes)"],
    ["./bin/agentctl platform preflight --json", "Read-only platform preflight"],
    ["./bin/agentctl worktrees list", "Who made each worktree of this repository, and why"]
  ];
  function items() {
    const catalog = store.catalog;
    const list = VIEWS.map(([id, label]) => ({ label, detail: "Go to view", kind: "view", run: () => {
      window.location.hash = `/${id}`;
    } }));
    const commands = new Map(BASE_COMMANDS);
    for (const phase of catalog?.phases ?? []) commands.set(`./bin/${phase.command}`, `${phase.title}: ${phase.gate}`);
    for (const pack of catalog?.workflows ?? []) if (pack.command) commands.set(pack.command, `Workflow \xB7 ${pack.name}`);
    for (const blueprint of catalog?.blueprints ?? []) commands.set(`./bin/${blueprint.command}`, `Blueprint \xB7 ${blueprint.name}`);
    for (const [command, detail] of commands) list.push({ label: command, detail, kind: "command", run: (button) => void copy(command, button) });
    return list;
  }
  var open = null;
  function openPalette() {
    if (open) return;
    const all = items();
    const input = h("input", { type: "search", placeholder: "Type a view or a command\u2026", "aria-label": "Search views and commands", autocomplete: "off" });
    const list = h("ul", { class: "palette-list", role: "listbox" });
    let selected = 0;
    let shown = all;
    const draw = () => {
      const query = input.value.trim().toLowerCase();
      shown = all.filter((item) => !query || `${item.label} ${item.detail}`.toLowerCase().includes(query)).slice(0, 40);
      selected = Math.min(selected, Math.max(shown.length - 1, 0));
      list.replaceChildren(
        ...shown.map(
          (item, index) => h(
            "li",
            { role: "option", class: index === selected ? "selected" : "", "aria-selected": index === selected ? "true" : "false", onclick: (event) => choose(index, event.currentTarget) },
            h("span", { class: `palette-kind kind-${item.kind}` }, item.kind === "view" ? "View" : "Copy"),
            h("span", { class: item.kind === "command" ? "palette-label mono" : "palette-label" }, item.label),
            h("small", null, item.detail)
          )
        )
      );
    };
    const close = () => {
      open?.remove();
      open = null;
    };
    const choose = (index, element) => {
      const item = shown[index];
      if (!item) return;
      if (item.kind === "view") {
        item.run();
        close();
      } else {
        item.run(element?.querySelector("small") ?? void 0);
      }
    };
    input.addEventListener("input", () => {
      selected = 0;
      draw();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        selected = Math.min(selected + 1, shown.length - 1);
        draw();
        event.preventDefault();
      }
      if (event.key === "ArrowUp") {
        selected = Math.max(selected - 1, 0);
        draw();
        event.preventDefault();
      }
      if (event.key === "Enter") {
        choose(selected, list.children[selected]);
        event.preventDefault();
      }
      if (event.key === "Escape") close();
    });
    open = h("div", { class: "palette-backdrop", onclick: (event) => {
      if (event.target === open) close();
    } }, h("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" }, input, list, h("footer", null, "Enter to open or copy \xB7 Esc to close \xB7 commands are copied, never run")));
    document.body.appendChild(open);
    draw();
    input.focus();
  }
  function paletteKeys(event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (open) {
        open.remove();
        open = null;
      } else {
        openPalette();
      }
    }
  }

  // web/console/src/views/pipeline.ts
  function phaseStates(specs, run) {
    const repo = currentRepo();
    const stage = (id) => run?.stages.find((item) => item.stage === id)?.status;
    const ofStages = (...ids) => {
      if (!run) return "todo";
      const statuses2 = ids.map(stage);
      if (statuses2.includes("error")) return "error";
      if (statuses2.includes("warn")) return "warn";
      return statuses2.every((status) => status === "ok") ? "done" : "todo";
    };
    const hasStories = (specs?.specs ?? []).some((spec) => spec.stories.length > 0);
    const hasRules = (specs?.specs ?? []).some((spec) => spec.rules.length > 0);
    const findings = specs?.review.findings.length ?? 0;
    return {
      idea: hasStories ? "done" : "todo",
      spec: specs?.issues.length ? "error" : hasRules ? "done" : "todo",
      verify: ofStages("model", "always", "sometimes", "replay"),
      generate: repo?.gen ? "done" : "todo",
      build: ofStages("types", "tests", "traces"),
      review: specs?.review.lockPresent ? findings ? "warn" : "done" : "todo",
      accept: specs?.review.lockPresent && !findings ? "done" : "todo",
      ship: "todo"
    };
  }
  function runButton() {
    const repo = currentRepo();
    const running = store.running.has(store.repo);
    return h(
      "button",
      {
        class: "primary-button",
        type: "button",
        "data-focus": "run",
        disabled: running,
        onclick: async () => {
          const confirmed = await confirmDialog(
            "Run the 10-stage check?",
            h(
              "div",
              null,
              h("p", null, "Runs the model, invariants, witnesses, replay, types, proof, test-citation, trace, explore and review stages in ", h("strong", null, repo?.name ?? "this repository"), "."),
              h("p", { class: "muted" }, "It runs the repository's pinned tools (Quint, tsc, LemmaScript, Dafny, Bombadil) from its own checkout. Nothing is written except the tools' caches.")
            ),
            "Run checks"
          );
          if (!confirmed) return;
          try {
            const run = await runChecks();
            toast(run.status === "ok" ? "Checks finished: no stage failed" : "Checks finished: a stage failed", run.status === "ok" ? "ok" : "error");
          } catch (error) {
            toast(error instanceof Error ? error.message : String(error), "error");
          }
        }
      },
      running ? "Running checks\u2026" : "Run 10-stage check"
    );
  }
  function stageRail(run) {
    const catalog = store.catalog;
    const running = store.running.has(store.repo);
    return h(
      "ol",
      { class: `stage-rail${running ? " running" : ""}` },
      catalog.stages.map((stage, index) => {
        const outcome = run?.stages.find((item) => item.stage === stage.id);
        const tone = outcome ? statusTone(outcome.status) : "muted";
        return h(
          "li",
          { class: `stage tone-${tone}`, title: outcome ? `${outcome.status}: ${outcome.reason}` : stage.detail },
          h("span", { class: "stage-index" }, String(index + 1)),
          h("strong", null, stage.title),
          h("small", null, outcome ? outcome.status : stage.tool)
        );
      })
    );
  }
  async function pipelineView(params) {
    const catalog = store.catalog;
    const focus = params.get("phase");
    let specs;
    try {
      specs = await loadSpecs();
    } catch {
      specs = void 0;
    }
    const run = store.runs[store.repo];
    const states = phaseStates(specs, run);
    const skillName = new Map(catalog.skills.first_party.map((skill) => [skill.id, skill.name]));
    const timeline = h(
      "ol",
      { class: "timeline" },
      catalog.phases.map(
        (phase, index) => h(
          "li",
          // main.ts scrolls the focused step into view when the link is followed, not on a redraw.
          { class: `timeline-step state-${states[phase.id]}${focus === phase.id ? " focused" : ""}`, id: `phase-${phase.id}`, "data-scroll-target": focus === phase.id },
          h("div", { class: "timeline-mark" }, String(index + 1).padStart(2, "0")),
          h(
            "div",
            { class: "timeline-body" },
            h("div", { class: "timeline-title" }, h("h3", null, phase.title), pill(states[phase.id] === "done" ? "Done" : states[phase.id] === "todo" ? "Not yet" : states[phase.id] === "warn" ? "Needs review" : "Failing", states[phase.id] === "done" ? "ok" : states[phase.id] === "todo" ? "muted" : states[phase.id] === "warn" ? "warn" : "error")),
            h("p", null, h("span", { class: "label" }, "Gate "), prose(phase.gate)),
            h("p", { class: "muted" }, h("span", { class: "label" }, "Output "), prose(phase.output)),
            commandLine(`./bin/${phase.command}`),
            h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), phase.skills.map((id) => h("a", { class: "chip", href: `#/skills?skill=${id}` }, skillName.get(id) ?? id)))
          )
        )
      )
    );
    const stageList = h(
      "div",
      { class: "stage-table", role: "table", "aria-label": "Check stages" },
      catalog.stages.map((stage, index) => {
        const outcome = run?.stages.find((item) => item.stage === stage.id);
        return h(
          "div",
          { class: "stage-row", role: "row" },
          h("span", { class: "stage-num", role: "cell" }, String(index + 1)),
          h("div", { role: "cell" }, h("strong", null, stage.title), h("small", null, stage.tool)),
          h("p", { role: "cell" }, prose(stage.detail)),
          h("div", { role: "cell", class: "stage-outcome" }, outcome ? pill(outcome.status, statusTone(outcome.status)) : pill("not run", "muted"), outcome ? h("small", null, outcome.reason) : null)
        );
      })
    );
    return h(
      "div",
      { class: "view" },
      h(
        "header",
        { class: "view-head" },
        h("div", null, h("span", { class: "kicker" }, "Pipeline"), h("h1", null, "Idea to ship"), h("p", { class: "lede" }, "Eight phases, each with a command and a gate. Agents follow the same path through the skills listed on each step. Run the check from the top bar."))
      ),
      h("section", { class: "panel" }, h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Delivery"), h("h2", null, "Phases and gates")), timeline),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Verification"), h("h2", null, run ? `10-stage check \xB7 ${run.status === "ok" ? "no stage failed" : "a stage failed"} \xB7 ${(run.duration_ms / 1e3).toFixed(1)} s` : "10-stage check")),
        stageRail(run),
        stageList,
        h("p", { class: "muted small" }, "A skipped stage never counts as passed. Sign-off (", h("code", null, "spec accept"), ") is refused while any stage fails.")
      )
    );
  }

  // web/console/src/views/overview.ts
  function stat(label, value, href, note) {
    return h("a", { class: "stat", href }, h("span", { class: "stat-value" }, String(value)), h("span", { class: "stat-label" }, label), note ? h("small", null, note) : null);
  }
  async function overviewView() {
    const catalog = store.catalog;
    const repo = currentRepo();
    let specs;
    let specsError = "";
    try {
      specs = await loadSpecs();
    } catch (error) {
      specsError = error instanceof Error ? error.message : String(error);
    }
    const run = store.runs[store.repo];
    const states = phaseStates(specs, run);
    const findings = specs?.review.findings.length ?? 0;
    return h(
      "div",
      { class: "view" },
      h(
        "header",
        { class: "view-head" },
        h("div", null, h("span", { class: "kicker" }, "Overview"), h("h1", null, repo?.name ?? "CI Agent Sync"), h("p", { class: "lede" }, "Spec-first development for privacy-first apps: write the stories, check them against a model, generate the core, prove what matters, and sign off before you ship."))
      ),
      h(
        "div",
        { class: "signal-row" },
        pill(repo?.registry ? "Registry" : "No registry", repo?.registry ? "ok" : "muted", ".agent-configs/specs.toml"),
        pill(specs ? `${specs.specs.length} literate spec${specs.specs.length === 1 ? "" : "s"}` : "Specs unknown", specs?.specs.length ? "ok" : "muted"),
        pill(specs?.review.lockPresent ? findings ? `${findings} awaiting sign-off` : "All signed off" : "No lock file", specs?.review.lockPresent ? findings ? "warn" : "ok" : "muted", "spec/lock.json"),
        pill(`mode: ${specs?.config.mode ?? "typescript"}`, "info", "x.json mode"),
        specsError ? pill("Spec load failed", "error", specsError) : null
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Delivery pipeline"), h("h2", null, "From idea to shipped, with a gate at every step")),
        h(
          "ol",
          { class: "phase-strip" },
          catalog.phases.map(
            (phase, index) => h(
              "li",
              { class: `phase state-${states[phase.id] ?? "todo"}` },
              h("a", { href: `#/pipeline?phase=${phase.id}` }, h("span", { class: "phase-index" }, String(index + 1).padStart(2, "0")), h("strong", null, phase.title), h("small", null, prose(phase.output)))
            )
          )
        )
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "10-stage check"), h("h2", null, run ? `Last run ${new Date(run.at).toLocaleString()}` : "Not run in this console yet")),
        stageRail(run)
      ),
      h(
        "div",
        { class: "stat-grid" },
        stat("Skills", catalog.counts.skills, "#/skills", "first-party, audit-first"),
        stat("Toolchains", catalog.counts.toolchains, "#/toolchains", "pinned exactly"),
        stat("Blueprints", catalog.counts.blueprints, "#/blueprints", "full-stack templates"),
        stat("Harnesses", catalog.counts.harnesses, "#/agents", "one portable policy"),
        stat("MCP servers", catalog.counts.mcp_servers, "#/agents", "reviewed, off by default"),
        stat("Workflow packs", catalog.counts.workflows, "#/workflows", "approval-gated")
      ),
      h(
        "div",
        { class: "quiet-note" },
        h("strong", null, "Privacy boundary. "),
        "This console listens on loopback only. Credential values stay in 1Password, native sessions stay in each app, and every write needs your confirmation and the page token."
      )
    );
  }

  // web/console/src/status.ts
  var statuses = /* @__PURE__ */ new Map();
  var lastStatuses = /* @__PURE__ */ new Map();
  var listeners2 = /* @__PURE__ */ new Set();
  function loadStatus(repo) {
    const kept = statuses.get(repo);
    if (kept?.value) return Promise.resolve(kept.value);
    if (kept?.pending) return kept.pending;
    const entry = {};
    statuses.set(repo, entry);
    entry.pending = get(`/api/console/status?repo=${encodeURIComponent(repo)}`).then(
      (value) => {
        entry.pending = void 0;
        if (statuses.get(repo) !== entry) return value;
        entry.value = value;
        lastStatuses.set(repo, value);
        for (const listener of listeners2) {
          try {
            listener(repo, value);
          } catch (error) {
            console.error(error);
          }
        }
        return value;
      },
      (error) => {
        if (statuses.get(repo) === entry) statuses.delete(repo);
        throw error;
      }
    );
    return entry.pending;
  }
  function peekStatus(repo) {
    return lastStatuses.get(repo);
  }
  function forgetStatus(repo) {
    if (repo === void 0) statuses.clear();
    else statuses.delete(repo);
  }
  function onStatus(listener) {
    listeners2.add(listener);
    return () => {
      listeners2.delete(listener);
    };
  }
  async function fetchReplay(repo, spec, property, seed) {
    const query = new URLSearchParams({ repo, spec, property, seed });
    const response = await fetch(`/api/console/replay?${query.toString()}`, { headers: { accept: "application/json", "x-agent-atlas-token": TOKEN }, cache: "no-store" });
    const text2 = await response.text();
    let body;
    try {
      body = JSON.parse(text2);
    } catch {
      throw new ApiError(text2.slice(0, 200) || response.statusText, response.status);
    }
    if (!response.ok || body.status !== "ok") throw new ApiError(body.message || response.statusText, response.status);
    return body;
  }
  function shellQuote(text2) {
    return `'${text2.replaceAll("'", "'\\''")}'`;
  }
  function shellPath(display) {
    if (/^~?[A-Za-z0-9._/-]*$/u.test(display)) return display;
    if (display.startsWith("~/")) return `"$HOME"/${shellQuote(display.slice(2))}`;
    return shellQuote(display);
  }
  function inRepo(repo, command) {
    return repo.id === "self" ? command : `cd ${shellPath(repo.display)} && ${command}`;
  }
  function ago(iso, now = Date.now()) {
    const seconds2 = Math.max(0, Math.round((now - Date.parse(iso)) / 1e3));
    if (!Number.isFinite(seconds2) || seconds2 < 45) return "just now";
    const minutes = Math.round(seconds2 / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 36) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? "" : "s"} ago`;
  }

  // src/line-diff.ts
  var MAX_EXACT_EDITS = 1500;
  function splitLines(text2) {
    if (text2 === "") return [];
    const lines = text2.replace(/\r\n?/gu, "\n").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines;
  }
  function myers(a, b, limit) {
    const n = a.length;
    const m = b.length;
    const max = Math.min(n + m, limit);
    const offset = max + 1;
    const v = new Int32Array(2 * max + 3);
    const trace = [];
    for (let d = 0; d <= max; d += 1) {
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || k !== d && v[offset + k - 1] < v[offset + k + 1] ? v[offset + k + 1] : v[offset + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) {
          x += 1;
          y += 1;
        }
        v[offset + k] = x;
        if (x >= n && y >= m) return backtrack(trace, n, m);
      }
    }
    return null;
  }
  function backtrack(trace, n, m) {
    const ops = [];
    let x = n;
    let y = m;
    for (let d = trace.length - 1; d >= 0; d -= 1) {
      const row = trace[d];
      const at = (k2) => row[k2 + d];
      const k = x - y;
      const down = k === -d || k !== d && at(k - 1) < at(k + 1);
      const prevK = down ? k + 1 : k - 1;
      const prevX = d === 0 ? 0 : at(prevK);
      const prevY = d === 0 ? 0 : prevX - prevK;
      while (x > prevX && y > prevY) {
        ops.push(" ");
        x -= 1;
        y -= 1;
      }
      if (d > 0) ops.push(down ? "+" : "-");
      x = prevX;
      y = prevY;
    }
    return ops.reverse();
  }
  function lineDiff(before, after, limit = MAX_EXACT_EDITS) {
    const a = typeof before === "string" ? splitLines(before) : before;
    const b = typeof after === "string" ? splitLines(after) : after;
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
      endA -= 1;
      endB -= 1;
    }
    const middleA = a.slice(start, endA);
    const middleB = b.slice(start, endB);
    const middle = myers(middleA, middleB, limit) ?? [...middleA.map(() => "-"), ...middleB.map(() => "+")];
    const out = [];
    let i = 0;
    let j = 0;
    for (; i < start; i += 1, j += 1) out.push({ op: " ", text: a[i], a: i + 1, b: j + 1 });
    for (const op of middle) {
      if (op === " ") {
        out.push({ op, text: a[i], a: i + 1, b: j + 1 });
        i += 1;
        j += 1;
      } else if (op === "-") {
        out.push({ op, text: a[i], a: i + 1 });
        i += 1;
      } else {
        out.push({ op, text: b[j], b: j + 1 });
        j += 1;
      }
    }
    for (; i < a.length; i += 1, j += 1) out.push({ op: " ", text: a[i], a: i + 1, b: j + 1 });
    return out;
  }
  function diffStats(lines) {
    let added = 0;
    let removed = 0;
    for (const line2 of lines) {
      if (line2.op === "+") added += 1;
      else if (line2.op === "-") removed += 1;
    }
    return { added, removed };
  }
  function diffHunks(lines, context = 3) {
    const changed2 = [];
    lines.forEach((line2, index) => {
      if (line2.op !== " ") changed2.push(index);
    });
    if (changed2.length === 0) return [];
    const hunks = [];
    let from = Math.max(0, changed2[0] - context);
    let to = Math.min(lines.length, changed2[0] + context + 1);
    let previousEnd = 0;
    for (const index of changed2.slice(1)) {
      if (index - context <= to) {
        to = Math.min(lines.length, index + context + 1);
        continue;
      }
      hunks.push({ lines: lines.slice(from, to), skippedBefore: from - previousEnd });
      previousEnd = to;
      from = index - context;
      to = Math.min(lines.length, index + context + 1);
    }
    hunks.push({ lines: lines.slice(from, to), skippedBefore: from - previousEnd });
    return hunks;
  }

  // web/console/src/diff-view.ts
  var DEFAULT_LABELS = { removed: "before", added: "after" };
  function unchanged(count) {
    return h("div", { class: "diff-skip" }, `\u22EF ${count} unchanged line${count === 1 ? "" : "s"}`);
  }
  function lineRow(line2) {
    const kind = line2.op === "+" ? "add" : line2.op === "-" ? "del" : "ctx";
    return h(
      "div",
      { class: `diff-line ${kind}` },
      h("span", { class: "diff-num", "aria-hidden": "true" }, line2.a === void 0 ? "" : String(line2.a)),
      h("span", { class: "diff-num", "aria-hidden": "true" }, line2.b === void 0 ? "" : String(line2.b)),
      h("span", { class: "diff-mark", "aria-hidden": "true" }, line2.op === " " ? "" : line2.op),
      h("span", { class: "diff-text" }, line2.op === "+" ? h("span", { class: "sr-only" }, "Added: ") : line2.op === "-" ? h("span", { class: "sr-only" }, "Removed: ") : null, line2.text || " ")
    );
  }
  function diffView(lines, labels = DEFAULT_LABELS, options = {}) {
    const { added, removed } = diffStats(lines);
    const unit = options.unit ?? "line";
    const legend = h(
      "div",
      { class: "diff-legend" },
      h("span", { class: "diff-key del" }, h("span", { class: "diff-mark", "aria-hidden": "true" }, "-"), ` ${labels.removed}`),
      h("span", { class: "diff-key add" }, h("span", { class: "diff-mark", "aria-hidden": "true" }, "+"), ` ${labels.added}`),
      h("span", { class: "diff-count" }, `${removed} ${unit}${removed === 1 ? "" : "s"} removed, ${added} added`)
    );
    if (!added && !removed) return h("div", { class: "diff" }, legend, h("p", { class: "diff-same muted small" }, options.empty ?? "No line differs: only line endings or the final line break changed."));
    const hunks = diffHunks(lines, options.context ?? 3);
    const body = h("div", { class: "diff-body", role: "group", "aria-label": `Changes: ${removed} removed, ${added} added` });
    let shown = 0;
    for (const hunk of hunks) {
      if (hunk.skippedBefore) body.appendChild(unchanged(hunk.skippedBefore));
      for (const line2 of hunk.lines) body.appendChild(lineRow(line2));
      shown += hunk.skippedBefore + hunk.lines.length;
    }
    if (lines.length > shown) body.appendChild(unchanged(lines.length - shown));
    return h("div", { class: "diff" }, legend, body);
  }

  // web/console/src/views/rule-editor.ts
  var drafts = /* @__PURE__ */ new Map();
  function draftKey(repo, file, rule) {
    return `${repo}\0${file}\0${rule}`;
  }
  function dirty(draft) {
    return draft.text !== draft.loaded;
  }
  function message(error) {
    return error instanceof Error ? error.message : String(error);
  }
  function draftCount(repo, file) {
    let count = 0;
    for (const draft of drafts.values()) if (draft.repo === repo && draft.file === file && dirty(draft)) count += 1;
    return count;
  }
  function loadRule(repo, file, rule) {
    return get(`/api/console/spec-rule?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}&rule=${encodeURIComponent(rule)}`);
  }
  function saveKeys() {
    return navigator.platform.includes("Mac") ? "\u2318 Enter" : "Ctrl Enter";
  }
  function editableRule(file, rule, view) {
    const card2 = h("article", { class: view.className, id: view.id });
    const repo = store.repo;
    const key = draftKey(repo, file, rule.key);
    const open2 = async (button) => {
      button.disabled = true;
      button.textContent = "Loading\u2026";
      try {
        const source = await loadRule(repo, file, rule.key);
        drafts.set(key, { repo, file, rule: rule.key, heading: rule.heading, line: source.line, eol: source.eol, loaded: source.content, base: source.base, text: source.content });
        render2(true);
      } catch (error) {
        toast(`Could not open the rule: ${message(error)}`, "error");
        button.disabled = false;
        button.textContent = "Edit";
      }
    };
    const close = async () => {
      const draft = drafts.get(key);
      if (draft && dirty(draft)) {
        const ok = await confirmDialog("Discard this draft?", h("p", null, "Your changes to ", h("strong", null, rule.heading), " are not saved. Closing the editor drops them."), "Discard draft", "danger");
        if (!ok) return;
      }
      drafts.delete(key);
      render2(false);
      card2.querySelector(".rule-edit")?.focus();
    };
    const reload = async (keepText) => {
      const draft = drafts.get(key);
      if (!draft) return;
      if (!keepText && dirty(draft)) {
        const ok = await confirmDialog("Use the file's version?", h("p", null, "Your text is replaced by the rule as it is in ", h("code", null, file), " now."), "Use the file's version", "danger");
        if (!ok) return;
      }
      try {
        const source = await loadRule(repo, file, rule.key);
        draft.loaded = source.content;
        draft.base = source.base;
        draft.line = source.line;
        draft.eol = source.eol;
        if (!keepText) draft.text = source.content;
        draft.notice = keepText ? { tone: "info", message: "Your text now applies to the rule as it is in the file. Save shows what it changes there." } : void 0;
      } catch (error) {
        draft.notice = { tone: "error", message: `${message(error)}. Copy your text before you close the editor.` };
      }
      render2(true);
    };
    const save = async () => {
      const draft = drafts.get(key);
      if (!draft) return;
      if (!dirty(draft)) {
        toast("No changes to save", "muted");
        return;
      }
      const ok = await confirmDialog(
        "Save this rule?",
        h(
          "div",
          null,
          h("p", null, "Writes only this rule's section of ", h("code", null, file), " in ", h("strong", null, currentRepo()?.name ?? "the repository"), ". The rest of the file keeps its bytes, and the changed rule shows up in Review until someone signs off."),
          diffView(lineDiff(draft.loaded, draft.text), { removed: "in the file", added: "your edit" })
        ),
        "Save rule"
      );
      if (!ok) return;
      try {
        const result = await track("Save rule", () => act("spec-rule-save", { repo, file, rule: draft.rule, base: draft.base, content: draft.text }));
        drafts.delete(key);
        store.specs.delete(repo);
        forgetStatus(repo);
        toast(result.message ?? `Saved ${draft.heading}`, "ok");
        if (result.rule !== draft.rule) {
          const [path, query = ""] = window.location.hash.replace(/^#/u, "").split("?");
          const params = new URLSearchParams(query);
          params.set("rule", result.rule);
          params.delete("replay");
          window.location.hash = `${path}?${params.toString()}`;
        }
        emit();
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        draft.notice = status === 409 ? { tone: "warn", conflict: true, message: message(error) } : { tone: "error", message: message(error) };
        if (status !== 409 && status !== 400) toast(message(error), "error");
        render2(true);
      }
    };
    const noticeView = (draft) => {
      const notice = draft.notice;
      if (!notice) return null;
      const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(draft.text, copyButton) }, "Copy my text");
      return h(
        "div",
        { class: `rule-notice tone-${notice.tone}`, role: notice.tone === "info" ? "status" : "alert" },
        h("p", null, notice.message),
        notice.conflict ? h(
          "div",
          { class: "row wrap" },
          h("button", { class: "secondary-button", type: "button", onclick: () => void reload(true) }, "Keep my text"),
          h("button", { class: "secondary-button", type: "button", onclick: () => void reload(false) }, "Use the file's version"),
          copyButton
        ) : notice.tone === "error" ? h("div", { class: "row wrap" }, copyButton) : null
      );
    };
    const editor = (draft, marker) => {
      const status = h("span", { class: "muted small" });
      const describe = () => {
        status.textContent = `${file} \xB7 line ${draft.line} \xB7 ${draft.eol === "crlf" ? "CRLF" : "LF"} line endings kept \xB7 ${dirty(draft) ? "unsaved changes" : "no changes"} \xB7 ${saveKeys()} saves`;
        mount(marker, dirty(draft) ? pill("unsaved draft", "warn", "This rule has edits that are not saved") : null);
      };
      const lines = draft.text.split("\n").length;
      const area = h("textarea", {
        class: "rule-source",
        spellcheck: "false",
        rows: String(Math.min(30, Math.max(6, lines + 1))),
        "aria-label": `Markdown of the rule ${draft.heading}, from its ### heading to the next heading`,
        oninput: () => {
          draft.text = area.value;
          describe();
        },
        onkeydown: (event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
        }
      }, draft.text);
      describe();
      return h(
        "div",
        { class: "rule-editor" },
        noticeView(draft),
        area,
        h("div", { class: "rule-editor-bar" }, status, h(
          "div",
          { class: "row" },
          h("button", { class: "secondary-button", type: "button", onclick: () => void close() }, "Cancel"),
          h("button", { class: "primary-button", type: "button", onclick: () => void save() }, "Save rule")
        ))
      );
    };
    function render2(focus) {
      const draft = drafts.get(key);
      const marker = h("span", { class: "draft-marker" });
      const edit = h("button", { class: "ghost-button rule-edit", type: "button", "aria-label": `Edit rule ${rule.heading}`, onclick: () => void open2(edit) }, "Edit");
      card2.classList.toggle("editing", Boolean(draft));
      mount(
        card2,
        h("header", null, ...view.header, h("span", { class: "rule-tools" }, marker, draft ? null : edit, view.tools)),
        draft ? editor(draft, marker) : view.body()
      );
      if (focus) card2.querySelector(".rule-source")?.focus({ preventScroll: true });
    }
    render2(false);
    return card2;
  }
  function strayDrafts(file, rules) {
    const keys = new Set(rules.map((rule) => rule.key));
    const stray = [...drafts.entries()].filter(([, draft]) => draft.repo === store.repo && draft.file === file && !keys.has(draft.rule));
    if (!stray.length) return null;
    const list = h("ul", { class: "plain" });
    for (const [key, draft] of stray) {
      const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(draft.text, copyButton) }, "Copy text");
      const discard = h("button", { class: "ghost-button", type: "button", onclick: () => {
        drafts.delete(key);
        item.remove();
        if (!list.children.length) notice.remove();
      } }, "Discard");
      const item = h("li", { class: "row wrap" }, h("strong", null, draft.heading), dirty(draft) ? pill("unsaved draft", "warn") : null, copyButton, discard);
      list.appendChild(item);
    }
    const notice = h("div", { class: "rule-notice tone-warn", role: "status" }, h("p", null, "These rules are no longer in the file under the same heading, so their editors closed. Copy your text and paste it into the rule where it belongs."), list);
    return notice;
  }

  // src/review-findings.ts
  function groupFindings(findings, specFiles, selected) {
    const groups = /* @__PURE__ */ new Map();
    for (const finding of findings) {
      const id = `${finding.specFile ?? ""}\0${finding.key}`;
      const known = groups.get(id);
      if (!known) {
        groups.set(id, { ...finding.specFile !== void 0 ? { spec: finding.specFile } : {}, key: finding.key, kinds: [finding.kind], details: [finding.detail] });
        continue;
      }
      if (!known.kinds.includes(finding.kind)) known.kinds.push(finding.kind);
      if (!known.details.includes(finding.detail)) known.details.push(finding.detail);
    }
    const loaded = new Set(specFiles);
    const here = [];
    const outside = [];
    const counts = /* @__PURE__ */ new Map();
    for (const group of groups.values()) {
      if (group.spec !== void 0 && group.spec === selected) here.push(group);
      else if (group.spec !== void 0 && loaded.has(group.spec)) counts.set(group.spec, (counts.get(group.spec) ?? 0) + 1);
      else outside.push(group);
    }
    const elsewhere = specFiles.filter((file) => counts.has(file)).map((file) => ({ file, sections: counts.get(file) ?? 0 }));
    return { here, elsewhere, outside };
  }
  function sectionTitle(group, loaded) {
    if (group.spec === void 0) return group.key;
    if (group.key === "@document") return loaded ? "Title, introduction and links" : `${group.spec} (the whole file)`;
    const name = group.key.startsWith("## ") ? group.key.slice(3) : group.key;
    return loaded ? name : `${group.spec}: ${name}`;
  }

  // web/console/src/views/spec-common.ts
  var TABS = ["problems", "rules", "coverage"];
  var ORDER = ["spec", "view", "tab", "proto", "rule", "replay", "try", "do"];
  function specHref(query) {
    const params = new URLSearchParams();
    for (const key of ORDER) {
      const value = query[key];
      if (value) params.set(key, value);
    }
    const text2 = params.toString();
    return text2 ? `#/spec?${text2}` : "#/spec";
  }
  function addressOf(repo, href) {
    return `${repo}
${href}`;
  }
  var visit = {};
  function followAgain(href, event) {
    if (window.location.hash !== href) return;
    event.preventDefault();
    visit.landed = void 0;
    visit.replayed = void 0;
    visit.acted = void 0;
    emit();
  }
  function specStatusOf(status, file) {
    return status?.specs.find((spec) => spec.file === file);
  }
  function ruleStatusOf(status, file, key) {
    return specStatusOf(status, file)?.rule_status.find((rule) => rule.key === key);
  }
  function plural(count, one, many = `${one}s`) {
    return `${count} ${count === 1 ? one : many}`;
  }
  function storyName(title) {
    return title.replace(/^Story:\s*/iu, "");
  }
  function byData(root, name, value) {
    const attribute = `data-${name}`;
    return [...root?.querySelectorAll(`[${attribute}]`) ?? []].find((item) => item.getAttribute(attribute) === value);
  }
  function disclosure(options, summary2, ...body) {
    const details = h("details", { class: options.class, open: options.open }, h("summary", { "data-focus": options.focus }, summary2), body);
    details.addEventListener("toggle", () => options.toggled(details.hasAttribute("open")));
    return details;
  }
  function loadFailure(heading, error, retry, ...more) {
    return h(
      "div",
      { class: "empty error load-failure", role: "alert" },
      h("strong", null, heading),
      h("p", null, error instanceof Error ? error.message : String(error)),
      more,
      h("button", { class: "secondary-button", type: "button", "data-focus": "load-again", onclick: retry }, "Try again")
    );
  }

  // web/console/src/views/review-diff.ts
  var cache = /* @__PURE__ */ new WeakMap();
  function reviewDiffs(payload) {
    let pending3 = cache.get(payload);
    if (!pending3) {
      pending3 = get(`/api/console/review-diff?repo=${encodeURIComponent(payload.repo.id)}`);
      cache.set(payload, pending3);
      pending3.catch(() => cache.delete(payload));
    }
    return pending3;
  }
  function sourceLine(diffs) {
    if (diffs.reason || !diffs.lock.commit) return h("span", null, diffs.reason ?? "The signed-off text is not available.");
    const date = diffs.lock.date ? new Date(diffs.lock.date) : void 0;
    return h(
      "span",
      null,
      "Each change is shown against ",
      h("code", null, diffs.lock.file),
      " as committed in ",
      h("code", null, diffs.lock.commit),
      date && !Number.isNaN(date.getTime()) ? ` on ${date.toLocaleDateString()}` : "",
      diffs.lock.subject ? ` (\u201C${diffs.lock.subject}\u201D)` : "",
      "."
    );
  }
  function reviewHref(file, key) {
    return specHref({ spec: file, view: "review", rule: key });
  }
  function summaryText(diff) {
    if (diff.compares === "links") return `Links since sign-off \xB7 ${diff.removed} removed, ${diff.added} added`;
    if (!diff.added && !diff.removed) return "Text since sign-off \xB7 no line differs";
    return `Changes since sign-off \xB7 ${diff.removed} removed, ${diff.added} added`;
  }
  function groupDiff(diffs, group, open2, loaded) {
    const diff = diffs.diffs.find((item) => item.key === group.key && item.spec === group.spec);
    if (!diff) return group.kinds.every((kind) => kind === "obsolete-exception") ? null : h("p", { class: "muted small" }, "There is no text to compare for this change.");
    const dependency = diff.dependency;
    const dependencyLink = dependency && diffs.diffs.some((item) => item.spec === dependency.spec && item.key === dependency.key) && loaded.has(dependency.spec) ? h("p", { class: "small" }, "Its model changed through ", h("code", null, dependency.symbol), ": ", h("a", { href: reviewHref(dependency.spec, dependency.key) }, `see the diff of \u201C${dependency.key}\u201D`), ".") : null;
    return h(
      "details",
      { class: "finding-diff", open: open2 },
      h("summary", null, summaryText(diff)),
      diff.reason ? h("p", { class: "muted small" }, diff.reason) : null,
      dependencyLink,
      diffView(diff.lines, { removed: "signed off", added: "now" }, { empty: "No line of this section differs from the signed-off text.", unit: diff.compares === "links" ? "link" : "line" }),
      diff.truncated ? h("p", { class: "muted small" }, "Each side shows its first 1,000 lines.") : null
    );
  }
  function findingItem(group, slot, loaded, here, highlight) {
    const details = group.details.map((detail) => group.spec !== void 0 && detail.startsWith(`${group.spec}: `) ? detail.slice(group.spec.length + 2) : detail);
    return h(
      "li",
      { class: `finding${here && highlight === group.key ? " highlight" : ""}`, ...here ? { id: `rule-${encodeURIComponent(group.key)}` } : {} },
      group.kinds.map((kind) => pill(kind, kind === "declassify" ? "error" : "warn")),
      h("strong", null, sectionTitle(group, loaded)),
      h("span", { class: "finding-details muted small" }, details.join("; ")),
      slot
    );
  }
  function reviewFindings(payload, selected, highlight) {
    const files = payload.specs.map((spec) => spec.file);
    const loaded = new Set(files);
    const { here, elsewhere, outside } = groupFindings(payload.review.findings, files, selected);
    const source = h("p", { class: "review-source muted small", "aria-live": "polite" });
    const slots = [];
    const list = (groups, mine) => h(
      "ul",
      { class: "finding-list" },
      groups.map((group) => {
        const slot = h("div", { class: "finding-diff-slot" });
        slots.push([group, slot]);
        return findingItem(group, slot, group.spec === void 0 || loaded.has(group.spec), mine, highlight);
      })
    );
    const parts = [];
    const total = here.length + outside.length + elsewhere.length;
    if (!total) {
      parts.push(emptyState("Nothing to review", "Every story, rule and contract in this repository matches its signed-off fingerprint."));
    } else {
      parts.push(source);
      if (selected !== void 0) {
        parts.push(here.length ? list(here, true) : h("p", { class: "muted" }, "Nothing to review in this spec: every story and rule matches its signed-off fingerprint. The changes below are elsewhere in the repository."));
      }
      if (elsewhere.length) {
        parts.push(h(
          "p",
          { class: "review-elsewhere small" },
          selected === void 0 ? "Specs with changes: " : "Other specs with changes: ",
          elsewhere.map((item, index) => [index ? ", " : "", h("a", { href: reviewHref(item.file) }, item.file), ` (${item.sections} section${item.sections === 1 ? "" : "s"})`])
        ));
      }
      if (outside.length) {
        parts.push(h(
          "section",
          { class: "review-outside", "aria-label": "Changes outside the specs" },
          h("h3", null, selected === void 0 ? "Changes in this repository" : "Outside this spec"),
          h("p", { class: "muted small" }, "These belong to no spec in the list: ", h("code", null, "//@"), " contracts in the source, spec files removed since the last sign-off and unproved exceptions that no longer apply. A sign-off covers them as well."),
          list(outside, false)
        ));
      }
    }
    if (slots.length) {
      source.textContent = "Reading the signed-off text from git\u2026";
      const openAll = slots.length <= 3;
      reviewDiffs(payload).then(
        (diffs) => {
          mount(source, sourceLine(diffs));
          for (const [group, slot] of slots) mount(slot, groupDiff(diffs, group, openAll || group.spec === selected && group.key === highlight, loaded));
        },
        (error) => {
          source.textContent = `The diffs could not load: ${error instanceof Error ? error.message : String(error)}`;
        }
      );
    }
    return h("div", { class: "review-findings" }, parts);
  }

  // web/console/src/views/source-editor.ts
  var drafts2 = /* @__PURE__ */ new Map();
  function draftKey2(repo, file) {
    return `${repo}\0${file}`;
  }
  function message2(error) {
    return error instanceof Error ? error.message : String(error);
  }
  function hasSourceDraft(repo, file) {
    return drafts2.has(draftKey2(repo, file));
  }
  async function sourceLens(repo, spec) {
    const source = await api.specSource(repo, spec.file);
    const loaded = source.content.replace(/\r\n?/gu, "\n");
    const key = draftKey2(repo, spec.file);
    const held = drafts2.get(key);
    if (held && held.text === held.loaded) drafts2.delete(key);
    const stale = () => {
      const draft = drafts2.get(key);
      return draft !== void 0 && draft.base !== source.base;
    };
    const status = h("span", { class: "muted small" });
    const notice = h("div", { class: "source-notice-slot" });
    const area = h("textarea", {
      class: "source-editor",
      spellcheck: "false",
      "aria-label": `Markdown of ${spec.file}`,
      oninput: () => {
        const draft = drafts2.get(key);
        if (draft) draft.text = area.value;
        else if (area.value !== loaded) drafts2.set(key, { text: area.value, loaded, base: source.base });
        if (drafts2.get(key)?.text === loaded && !stale()) drafts2.delete(key);
        describe();
      }
    }, drafts2.get(key)?.text ?? loaded);
    const save = h("button", { class: "primary-button", type: "button", onclick: () => void saveDraft() }, "Save spec");
    const discard = h("button", {
      class: "secondary-button",
      type: "button",
      onclick: async () => {
        if (drafts2.has(key) && !await confirmDialog("Discard your changes?", h("p", null, "The editor goes back to ", h("code", null, spec.file), " as it is in the file now."), "Discard", "danger")) return;
        area.value = loaded;
        drafts2.delete(key);
        describe();
      }
    }, "Discard");
    function describe() {
      status.textContent = `${spec.file} \xB7 ${area.value.split("\n").length} lines${drafts2.has(key) ? " \xB7 unsaved changes" : ""}`;
      save.disabled = stale();
      drawNotice();
    }
    function drawNotice() {
      const draft = drafts2.get(key);
      if (!draft || !stale()) {
        mount(notice);
        return;
      }
      const changes2 = h("div", { class: "source-file-changes", hidden: true }, diffView(lineDiff(draft.loaded, loaded), { removed: "when you started", added: "in the file now" }, { empty: "Only line endings or the final line break changed in the file." }));
      const toggle = h("button", { class: "secondary-button", type: "button", "aria-expanded": "false" }, "Show the file's changes");
      toggle.addEventListener("click", () => {
        changes2.hidden = !changes2.hidden;
        toggle.setAttribute("aria-expanded", changes2.hidden ? "false" : "true");
        toggle.textContent = changes2.hidden ? "Show the file's changes" : "Hide the file's changes";
      });
      const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(area.value, copyButton) }, "Copy my text");
      mount(
        notice,
        h(
          "div",
          { class: "rule-notice tone-warn", role: "alert" },
          h("p", null, h("code", null, spec.file), " changed since you started editing it, for example by a rule saved on the Rules tab or by an agent. Saving your text as it is would undo those changes, so Save waits until you choose."),
          h(
            "div",
            { class: "row wrap" },
            toggle,
            h("button", { class: "secondary-button", type: "button", onclick: () => {
              draft.loaded = loaded;
              draft.base = source.base;
              describe();
            } }, "Keep my text"),
            h("button", { class: "secondary-button", type: "button", onclick: async () => {
              if (!await confirmDialog("Take the file's version?", h("p", null, "Your text is replaced by ", h("code", null, spec.file), " as it is now."), "Take the file's version", "danger")) return;
              area.value = loaded;
              drafts2.delete(key);
              describe();
            } }, "Take the file's version"),
            copyButton
          ),
          changes2
        )
      );
    }
    async function saveDraft() {
      const draft = drafts2.get(key);
      if (!draft || area.value === loaded) {
        toast("No changes to save", "muted");
        return;
      }
      if (stale()) return;
      const ok = await confirmDialog(
        "Save this spec?",
        h(
          "div",
          null,
          h("p", null, "Writes ", h("code", null, spec.file), " in ", h("strong", null, store.repos.find((item) => item.id === repo)?.name ?? "the repository"), ". Changed rules show up in Review until someone signs off."),
          diffView(lineDiff(loaded, area.value), { removed: "in the file", added: "your edit" })
        ),
        "Save spec"
      );
      if (!ok) return;
      try {
        await track("Save spec", () => api.specSave(repo, spec.file, area.value, draft.base));
        drafts2.delete(key);
        store.specs.delete(repo);
        forgetStatus(repo);
        toast(`Saved ${spec.file}`, "ok");
        emit();
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          toast(message2(error), "warn");
          store.specs.delete(repo);
          forgetStatus(repo);
          emit();
        } else {
          toast(message2(error), "error");
        }
      }
    }
    describe();
    return h("div", { class: "source" }, notice, h("div", { class: "source-bar" }, status, h("div", { class: "row" }, discard, save)), area);
  }

  // web/console/src/views/spec-problems.ts
  var KINDS = { issue: "Spec", rule: "Rule", goal: "Goal", stage: "Check", test: "Test" };
  var openFixes = /* @__PURE__ */ new Set();
  function problemsOf(screen) {
    const file = screen.entry?.file;
    const status = screen.status();
    if (status) {
      return { mine: status.problems.filter((problem) => file !== void 0 && problem.spec === file), shared: status.problems.filter((problem) => problem.spec === void 0) };
    }
    const specs = new Set(screen.payload.specs.map((spec) => spec.file));
    const issues = screen.payload.issues.map((issue, index) => ({
      id: `issue:${issue.file}:${issue.line ?? index}`,
      kind: "issue",
      ...specs.has(issue.file) ? { spec: issue.file } : {},
      title: issue.message,
      detail: [specs.has(issue.file) ? issue.path : `${issue.file}${issue.path ? ` ${issue.path}` : ""}`, issue.line ? `Line ${issue.line}.` : ""].filter(Boolean).join(" \xB7 "),
      fix: "",
      route: "",
      stale: false
    }));
    return { mine: issues.filter((problem) => file !== void 0 && problem.spec === file), shared: issues.filter((problem) => problem.spec === void 0) };
  }
  function problemTotal(screen) {
    const { mine, shared } = problemsOf(screen);
    return mine.length + shared.length;
  }
  function actions(problem) {
    const link2 = (label, href, focus) => h("a", { class: "secondary-button", href, "data-focus": `${focus}:${problem.id}`, onclick: (event) => followAgain(href, event) }, label);
    const { spec, rule, seed } = problem;
    if ((problem.kind === "rule" || problem.kind === "goal") && spec && rule) {
      const open2 = link2("Open rule", specHref({ spec, tab: "rules", rule }), "open");
      if (problem.kind === "goal") return [link2("Try it", specHref({ spec, tab: "rules", rule, try: "1" }), "try"), open2];
      return [seed ? link2("Replay", specHref({ spec, tab: "rules", rule, replay: seed }), "replay") : null, open2];
    }
    if (problem.kind === "issue" && spec) return [link2("Edit source", specHref({ spec, view: "source" }), "edit")];
    if (problem.kind === "stage" || problem.kind === "test") return [link2("Check details", "#/home?details=check", "details")];
    return [];
  }
  function problemCard(screen, problem) {
    const goal = problem.kind === "goal";
    const key = `${screen.repo}
${problem.id}`;
    const buttons = actions(problem).filter(Boolean);
    const fix2 = problem.fix ? disclosure({ class: "how-to-fix", focus: `fix:${problem.id}`, open: openFixes.has(key), toggled: (open2) => void (open2 ? openFixes.add(key) : openFixes.delete(key)) }, "How to fix", h("p", null, prose(problem.fix))) : null;
    return h(
      "article",
      { class: `problem tone-${goal ? "warn" : "error"}`, "data-problem": problem.id },
      h("header", null, h("span", { class: "problem-glyph", "aria-hidden": "true" }, goal ? "!" : "\u2717"), h("h3", null, problem.title), h("span", { class: "problem-kind" }, KINDS[problem.kind])),
      problem.detail ? h("p", null, prose(problem.detail)) : null,
      problem.stale ? h("p", { class: "muted small" }, "From a check before the specs changed.") : null,
      buttons.length || fix2 ? h("div", { class: "problem-actions" }, buttons, fix2) : null,
      problem.command ? commandLine(inRepo(screen.payload.repo, problem.command)) : null
    );
  }
  function lastCheck(screen, status) {
    const check = status.check;
    if (check.state === "running") return h("p", { class: "muted" }, "Checking\u2026");
    if (!check.last) return h("div", { class: "row wrap" }, h("span", { class: "muted" }, "Not checked yet."), h("a", { class: "secondary-button", href: "#/home?do=run-check", "data-focus": "run-check" }, "Run check"));
    const rules = screen.entry ? specStatusOf(status, screen.entry.file)?.rules : void 0;
    const held = rules?.total ? `: ${rules.hold} of ${rules.total} ${rules.total === 1 ? "rule holds" : "rules hold"}` : "";
    return h("p", { class: "muted" }, `Checked ${ago(check.last.at)}${held}.`, check.stale ? " From a check before the specs changed." : "");
  }
  function waiting(screen) {
    const files = screen.payload.specs.map((spec) => spec.file);
    const loaded = new Set(files);
    const selected = screen.entry?.file;
    const findings = screen.payload.review.findings;
    const { here, outside } = groupFindings(findings, files, selected);
    const groups = [...here, ...outside];
    if (!groups.length) return null;
    const changes2 = findings.filter((finding) => finding.specFile === void 0 || finding.specFile === selected || !loaded.has(finding.specFile)).length;
    return h(
      "section",
      { class: "waiting", "aria-labelledby": "waiting-title" },
      h("header", null, h("h2", { id: "waiting-title" }, "Waiting for sign-off"), h("span", { class: "muted small" }, plural(changes2, "change"))),
      h(
        "ul",
        { class: "waiting-list" },
        groups.map((group) => {
          const href = specHref({ spec: selected, view: "review", rule: group.key });
          return h(
            "li",
            null,
            h("span", { class: "waiting-kinds" }, group.kinds.map((kind) => pill(kind, kind === "declassify" ? "error" : "warn"))),
            h("a", { href, "data-focus": `waiting:${group.spec ?? ""}#${group.key}` }, sectionTitle(group, group.spec === void 0 || loaded.has(group.spec)))
          );
        })
      )
    );
  }
  function problemsTab(screen) {
    const { mine, shared } = problemsOf(screen);
    const status = screen.status();
    const parts = [];
    if (screen.entry ? !mine.length : !shared.length) parts.push(h("p", { class: "problems-none" }, screen.entry ? "Nothing to fix in this spec." : "Nothing to fix in this repository."));
    if (!mine.length && !shared.length && status) parts.push(lastCheck(screen, status));
    parts.push(mine.map((problem) => problemCard(screen, problem)));
    if (shared.length) {
      const cards = shared.map((problem) => problemCard(screen, problem));
      parts.push(screen.entry ? h("section", { class: "problems-shared" }, h("h2", null, "For the whole repository"), cards) : cards);
    }
    parts.push(waiting(screen));
    return h("div", { class: "problems" }, parts);
  }

  // web/console/src/graph.ts
  var ROW = 30;
  function text(x, y, value, cls, anchor = "start") {
    return s("text", { x, y, class: cls, "text-anchor": anchor }, value);
  }
  function clip(value, max) {
    return value.length > max ? `${value.slice(0, max - 1)}\u2026` : value;
  }
  function stateGraphSvg(graph, onPick) {
    const modes = graph.nodes.filter((node) => node.kind === "mode" && node.id.startsWith("mode:"));
    const goals = graph.nodes.filter((node) => node.kind === "goal");
    const loops = graph.edges.filter((edge) => edge.from === edge.to);
    const links = graph.edges.filter((edge) => edge.from !== edge.to && edge.from !== "initial");
    const stateLabel = graph.stateType || graph.moduleName;
    const stateX = 180;
    const stateW = 210;
    const stateH = Math.max(96, 54 + modes.length * 24);
    const loopsH = loops.length * ROW;
    const height = Math.max(stateH + 80, loopsH + 70, goals.length * 46 + 60, 180);
    const stateY = Math.round(height / 2 - stateH / 2);
    const loopX = stateX + stateW;
    const goalX = loopX + 300;
    const width = goals.length ? goalX + 220 : loopX + 300;
    const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, class: "state-graph", role: "img", "aria-label": `State machine for ${graph.moduleName}` });
    svg.appendChild(s("defs", {}, s("marker", { id: `arrow-${graph.moduleName}`, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" }, s("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "arrow-head" }))));
    const arrow = `url(#arrow-${graph.moduleName})`;
    const initY = height / 2;
    svg.appendChild(s("circle", { cx: 28, cy: initY, r: 9, class: "node-initial" }));
    svg.appendChild(text(28, initY + 28, "initial", "graph-caption", "middle"));
    const init = graph.edges.find((edge) => edge.from === "initial");
    const initPath = s("path", { d: `M 40 ${initY} L ${stateX - 6} ${initY}`, class: "edge", "marker-end": arrow });
    if (init) initPath.addEventListener("click", () => onPick(init.ruleKey));
    svg.appendChild(initPath);
    const state = s("g", { class: "node-state" });
    state.appendChild(s("rect", { x: stateX, y: stateY, width: stateW, height: stateH, rx: 8 }));
    state.appendChild(text(stateX + 16, stateY + 26, clip(stateLabel, 24), "node-title"));
    modes.forEach((mode, index) => {
      const y = stateY + 46 + index * 24;
      state.appendChild(s("g", { class: "mode", "data-mode": mode.label }, s("rect", { x: stateX + 14, y: y - 14, width: stateW - 28, height: 20, rx: 4, class: "mode-chip" }), text(stateX + 24, y, clip(mode.label, 26), "mode-label")));
    });
    if (!modes.length) state.appendChild(text(stateX + 16, stateY + 50, "record state", "graph-caption"));
    svg.appendChild(state);
    const firstLoopY = height / 2 - (loops.length - 1) * ROW / 2;
    loops.forEach((edge, index) => {
      const y = firstLoopY + index * ROW;
      const exitY = Math.min(Math.max(y - 6, stateY + 10), stateY + stateH - 16);
      const backY = exitY + 8;
      const reach = 46;
      const group = s("g", { class: `edge-loop${edge.hasEffects ? " effects" : ""}`, tabindex: "0", role: "button", "aria-label": `${edge.label}${edge.guard ? ` guarded by ${edge.guard}` : ""}`, "data-event": edge.label });
      group.appendChild(s("path", { d: `M ${loopX} ${exitY} C ${loopX + reach} ${exitY}, ${loopX + reach} ${y}, ${loopX + reach + 14} ${y} C ${loopX + reach + 2} ${y + 10}, ${loopX + 24} ${backY + 4}, ${loopX + 4} ${backY}`, class: "edge", "marker-end": arrow }));
      group.appendChild(text(loopX + reach + 22, y + 4, clip(edge.label, 22), "edge-label"));
      if (edge.guard) group.appendChild(text(loopX + reach + 22 + Math.min(edge.label.length, 22) * 7.4 + 8, y + 4, `[${clip(edge.guard, 22)}]`, "edge-guard"));
      if (edge.hasSender) group.appendChild(text(loopX + reach + 6, y - 7, "by", "edge-by"));
      group.addEventListener("click", () => onPick(edge.ruleKey));
      group.addEventListener("keydown", (event) => {
        if (event.key === "Enter") onPick(edge.ruleKey);
      });
      svg.appendChild(group);
    });
    if (!loops.length) svg.appendChild(text(loopX + 24, height / 2 + 4, "no events declared", "graph-caption"));
    links.forEach((edge, index) => {
      const y = stateY + stateH + 18 + index * 18;
      const caption = text(stateX, y, `${edge.from} \u2192 ${edge.to}: ${edge.label}`, "graph-caption");
      caption.setAttribute("data-event", edge.label);
      svg.appendChild(caption);
    });
    const firstGoalY = height / 2 - (goals.length - 1) * 23;
    goals.forEach((goal, index) => {
      const y = firstGoalY + index * 46;
      const group = s("g", { class: "node-goal", tabindex: "0", role: "button", "aria-label": goal.label, "data-goal": goal.id.replace(/^goal:/u, "") });
      group.appendChild(s("path", { d: `M ${loopX + 4} ${height / 2} C ${goalX - 120} ${height / 2}, ${goalX - 110} ${y}, ${goalX - 4} ${y}`, class: "edge goal-edge" }));
      group.appendChild(s("rect", { x: goalX, y: y - 15, width: 200, height: 30, rx: 15 }));
      const glyph = goal.label.startsWith("leadsTo") ? "\u219D" : "\u2691";
      group.appendChild(text(goalX + 14, y + 4, `${glyph} ${clip(goal.label.replace(/^(sometimes|leadsTo):\s*/u, ""), 24)}`, "goal-label"));
      group.addEventListener("click", () => goal.ruleKey && onPick(goal.ruleKey));
      svg.appendChild(group);
    });
    return svg;
  }

  // web/console/src/views/simulator.ts
  var simulations = /* @__PURE__ */ new Map();
  var dockIds = 0;
  var MEMBERS = 100;
  var OPEN_DEPTH = 2;
  function base64url(text2) {
    let binary = "";
    for (const byte of new TextEncoder().encode(text2)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  }
  async function fetchSimulation(repo, spec, history) {
    const query = new URLSearchParams({ repo, spec });
    if (history.length) query.set("history", base64url(JSON.stringify(history)));
    const response = await fetch(`/api/console/simulate?${query.toString()}`, { headers: { accept: "application/json", "x-agent-atlas-token": TOKEN }, cache: "no-store" });
    const text2 = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text2) };
    } catch {
      return { status: response.status, body: { status: "error", message: text2.slice(0, 200) || response.statusText } };
    }
  }
  var sameHistory = (a, b) => a !== void 0 && b !== void 0 && JSON.stringify(a) === JSON.stringify(b);
  function scalar(node) {
    if (node.kind === "bool") return String(node.value);
    if (node.kind === "int") return node.value;
    if (node.kind === "str") return JSON.stringify(node.value);
    if (node.kind === "variant" && node.value === void 0) return node.tag;
    return void 0;
  }
  function inline(node, budget = 64) {
    const plain = scalar(node);
    if (plain !== void 0) return plain.length <= budget ? plain : void 0;
    const join = (parts, open2, close) => {
      if (parts.some((part) => part === void 0)) return void 0;
      const text2 = `${open2}${parts.join(", ")}${close}`;
      return text2.length <= budget ? text2 : void 0;
    };
    switch (node.kind) {
      case "list":
        return node.items.length > 8 ? void 0 : join(node.items.map((item) => inline(item, budget)), "[", "]");
      case "set":
        return node.items.length > 8 ? void 0 : join(node.items.map((item) => inline(item, budget)), "Set(", ")");
      case "tuple":
        return join(node.items.map((item) => inline(item, budget)), "(", ")");
      case "map":
        return node.entries.length > 6 ? void 0 : join(node.entries.map(([key, value]) => {
          const k = inline(key, budget);
          const v = inline(value, budget);
          return k === void 0 || v === void 0 ? void 0 : `${k} -> ${v}`;
        }), "Map(", ")");
      case "record":
        return node.fields.length > 6 ? void 0 : join(node.fields.map(([name, value]) => {
          const v = inline(value, budget);
          return v === void 0 ? void 0 : `${name}: ${v}`;
        }), "{ ", " }");
      case "variant":
        return node.value === void 0 ? node.tag : join([inline(node.value, budget)], `${node.tag}(`, ")");
      default:
        return void 0;
    }
  }
  function summary(node) {
    switch (node.kind) {
      case "list":
        return `List \xB7 ${node.items.length} item${node.items.length === 1 ? "" : "s"}`;
      case "set":
        return `Set \xB7 ${node.items.length} member${node.items.length === 1 ? "" : "s"}`;
      case "tuple":
        return `Tuple \xB7 ${node.items.length}`;
      case "map":
        return `Map \xB7 ${node.entries.length} entr${node.entries.length === 1 ? "y" : "ies"}`;
      case "record":
        return `Record \xB7 ${node.fields.length} field${node.fields.length === 1 ? "" : "s"}`;
      case "variant":
        return node.tag;
      default:
        return node.kind;
    }
  }
  function children(node, path) {
    switch (node.kind) {
      case "record":
        return node.fields.map(([name, value]) => ({ label: name, node: value, path: `${path}.${name}` }));
      case "list":
      case "tuple":
        return node.items.map((item, index) => ({ label: `[${index}]`, node: item, path: `${path}[${index}]` }));
      case "set":
        return node.items.map((item) => ({ label: "\u2022", node: item, path: `${path}{${JSON.stringify(item)}}` }));
      case "map":
        return node.entries.map(([key, value]) => ({ label: `${inline(key, 40) ?? summary(key)} ->`, node: value, path: `${path}<${JSON.stringify(key)}>` }));
      case "variant":
        return node.value === void 0 ? [] : [{ label: node.tag, node: node.value, path: `${path}(${node.tag})` }];
      default:
        return [];
    }
  }
  function signatures(node, path = "", out = /* @__PURE__ */ new Map()) {
    out.set(path, JSON.stringify(node));
    for (const child of children(node, path)) signatures(child.node, child.path, out);
    return out;
  }
  function changed(ctx, path, node) {
    return ctx.before !== void 0 && ctx.before.get(path) !== JSON.stringify(node);
  }
  function changeMark() {
    return h("span", { class: "sim-sr" }, " (changed by the last step)");
  }
  function treeNode(label, node, path, depth, ctx) {
    ctx.budget.left -= 1;
    const isChanged = changed(ctx, path, node);
    const text2 = inline(node);
    if (text2 !== void 0) {
      return h("div", { class: `sim-leaf${isChanged ? " sim-changed" : ""}` }, h("span", { class: "sim-key" }, label), " ", h("code", { class: `sim-value kind-${node.kind}` }, text2), isChanged ? changeMark() : null);
    }
    const open2 = depth < OPEN_DEPTH !== ctx.sim.toggled.has(path);
    const kids = children(node, path);
    const shown = kids.slice(0, MEMBERS);
    const details = h(
      "details",
      { class: "sim-branch", open: open2 },
      h("summary", { class: isChanged ? "sim-changed" : "", "data-focus": `branch:${path}` }, h("span", { class: "sim-key" }, label), " ", h("span", { class: "sim-type" }, summary(node)), isChanged ? changeMark() : null),
      h(
        "div",
        { class: "sim-children" },
        shown.map((child) => ctx.budget.left > 0 ? treeNode(child.label, child.node, child.path, depth + 1, ctx) : null),
        kids.length > shown.length || ctx.budget.left <= 0 ? h("p", { class: "muted small" }, `Not all of it is shown: ${kids.length} in all.`) : null
      )
    );
    details.addEventListener("toggle", () => {
      const wanted = depth < OPEN_DEPTH;
      if (details.open === wanted) ctx.sim.toggled.delete(path);
      else ctx.sim.toggled.add(path);
    });
    return details;
  }
  function stateTree(state, sim) {
    const ctx = { sim, budget: { left: 600 }, ...sim.previous ? { before: signatures(sim.previous) } : {} };
    const top = state.kind === "record" ? state.fields.map(([name, value]) => treeNode(name, value, `.${name}`, 0, ctx)) : [treeNode("state", state, "", 0, ctx)];
    return h("div", { class: "sim-tree" }, top);
  }
  function tags(node, out = /* @__PURE__ */ new Set()) {
    if (node.kind === "variant") out.add(node.tag);
    for (const child of children(node, "")) tags(child.node, out);
    return out;
  }
  function markGraph(frame, sim) {
    const graph = frame?.querySelector(".state-graph");
    if (!graph) return;
    const result = sim.result?.status === "ok" ? sim.result : void 0;
    const last = result?.steps?.at(-1)?.event;
    const modes = result?.state ? tags(result.state) : /* @__PURE__ */ new Set();
    const reached = new Set((result?.goals ?? []).filter((goal) => goal.holds === true).map((goal) => goal.name));
    for (const item of graph.querySelectorAll("[data-event]")) {
      const on = item.dataset.event === last;
      item.classList.toggle("sim-last", on);
      if (on) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    }
    for (const item of graph.querySelectorAll("[data-mode]")) item.classList.toggle("sim-current", modes.has(item.dataset.mode ?? ""));
    for (const item of graph.querySelectorAll("[data-goal]")) item.classList.toggle("sim-reached", reached.has(item.dataset.goal ?? ""));
  }
  function seconds(ms) {
    return ms === void 0 ? "" : ` in ${(ms / 1e3).toFixed(ms < 1e4 ? 1 : 0)} s`;
  }
  function headline(sim) {
    if (sim.result?.status !== "ok") return "Step through the spec";
    const steps = sim.result.steps ?? [];
    return steps.length ? `Step ${steps.length} \xB7 ${steps[steps.length - 1].label}` : "Initial state";
  }
  var spinner = () => h("span", { class: "sim-spinner", "aria-hidden": "true" });
  function statusLine(sim) {
    if (sim.waiting !== void 0) return [spinner(), sim.waiting];
    const note = sim.note && sameHistory(sim.inflight ?? sim.history, sim.note.history) ? `${sim.note.text} ` : "";
    if (sim.inflight) {
      const pending3 = sim.inflight.length;
      return [note, spinner(), pending3 ? `Replaying ${pending3} step${pending3 === 1 ? "" : "s"} with Quint\u2026` : "Evaluating the initial state with Quint\u2026"];
    }
    const result = sim.result;
    if (sim.error) return [note, h("strong", null, sim.error.message), result?.status === "ok" ? " The state below is the one before that request." : ""];
    if (!result) return [note];
    if (result.status === "unavailable" || result.machine === false) return [note, result.message ?? ""];
    const failing = (result.invariants ?? []).filter((item) => item.holds === false);
    const steps = result.steps?.length ?? 0;
    const ran = steps ? `Quint replayed ${steps} step${steps === 1 ? "" : "s"}${seconds(result.duration_ms)}.` : `Quint evaluated the initial state${seconds(result.duration_ms)}.`;
    if (failing.length) return [note, ran, " ", h("strong", null, `${failing.length} invariant${failing.length === 1 ? " fails" : "s fail"}: ${failing.map((item) => item.name).join(", ")}.`)];
    return [note, `${ran} ${(result.invariants ?? []).some((item) => item.holds === true) ? "Every invariant checked holds." : ""}`];
  }
  function propertyList(items2, goals, onPick) {
    if (!items2.length) return h("p", { class: "muted small" }, "None declared.");
    return h(
      "ul",
      { class: "sim-checks" },
      items2.map((item) => {
        const tone = item.holds === null ? "muted" : item.holds ? "ok" : goals ? "muted" : "error";
        const label = item.holds === null ? item.kind === "leadsTo" ? "whole runs" : "not checked" : goals ? item.holds ? "reached" : "not yet" : item.holds ? "holds" : "fails";
        const glyph = goals ? item.kind === "leadsTo" ? "\u219D" : "\u2691" : item.holds === false ? "\u2717" : item.holds ? "\u2713" : "\u2200";
        return h(
          "li",
          { class: `sim-check tone-${tone}` },
          h("span", { class: "sim-glyph", "aria-hidden": "true" }, glyph),
          item.ruleKey ? h("button", { class: "link-button", type: "button", title: "Open the rule", "data-focus": `rule:${item.name}`, onclick: () => onPick(item.ruleKey) }, item.name) : h("span", null, item.name),
          pill(label, tone, item.note),
          item.note && item.holds === null ? h("small", null, item.note) : null
        );
      })
    );
  }
  function actionButton(props, ...content) {
    return h("button", { type: "button", "data-sim-action": "", ...props }, ...content);
  }
  function eventList(sim, events, apply) {
    const full = sim.result?.max_steps !== void 0 && sim.history.length >= sim.result.max_steps;
    if (!events.length) return h("p", { class: "muted small" }, "No events declared.");
    return h(
      "div",
      { class: "sim-events" },
      full ? h("p", { class: "muted small" }, `The simulator replays at most ${sim.result.max_steps} steps; go back or reset to continue.`) : null,
      events.map((event) => {
        const signature = event.params.length ? `(${event.params.map((param) => `${param.name}: ${param.type}`).join(", ")})` : "";
        if (event.unsupported) return h("div", { class: "sim-event off" }, h("code", null, event.name, signature), h("small", null, `Not simulated: ${event.unsupported}.`));
        const enabled = event.enabled ?? [];
        const buttons = enabled.map(
          (candidate) => actionButton({ class: "sim-fire", "data-focus": `fire:${candidate.label}`, disabled: full, onclick: () => apply([event.name, ...candidate.args]) }, candidate.label)
        );
        const why = event.guard ? `${event.guard} is false${event.params.length ? ` for every candidate (${event.candidates ?? 0} tried)` : ""}` : "no candidate";
        return h(
          "div",
          { class: `sim-event${enabled.length ? "" : " off"}` },
          event.params.length || !enabled.length ? h("code", null, event.name, signature) : null,
          enabled.length ? h("div", { class: "sim-fires" }, buttons) : h("small", null, `Not enabled: ${why}.`),
          event.more ? h("small", null, `and ${event.more} more enabled`) : null
        );
      })
    );
  }
  function historyList(sim, goTo) {
    const steps = sim.result?.steps ?? [];
    const rows = [h("li", steps.length ? null : { "aria-current": "step" }, steps.length ? actionButton({ class: "link-button", "data-focus": "history:0", onclick: () => goTo(0) }, "initial") : h("strong", null, "initial"))];
    steps.forEach((step, index) => {
      const current = index === steps.length - 1;
      rows.push(h("li", current ? { "aria-current": "step" } : null, current ? h("strong", null, step.label) : actionButton({ class: "link-button", title: `Go back to step ${index + 1}`, "data-focus": `history:${index + 1}`, onclick: () => goTo(index + 1) }, step.label)));
    });
    return h("ol", { class: "sim-history", start: "0" }, rows);
  }
  function errorBox(sim, retry) {
    const error = sim.error;
    if (!error || !error.detail && !error.retry) return null;
    return h(
      "div",
      { class: "sim-error" },
      error.detail ? h("details", null, h("summary", { "data-focus": "detail" }, "Quint's output"), h("pre", null, error.detail)) : null,
      error.retry ? actionButton({ class: "secondary-button", "data-focus": "retry", onclick: retry }, "Try again") : null
    );
  }
  function focusKey2(host) {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !host.contains(active)) return void 0;
    return active.closest("[data-focus]")?.dataset.focus ?? "status";
  }
  function restoreFocus(host, key, status) {
    const marked = [...host.querySelectorAll("[data-focus]")].find((item) => item.dataset.focus === key);
    const target = marked?.matches("button, summary, [tabindex]") ? marked : marked?.querySelector("button, summary, [tabindex]");
    target?.focus({ preventScroll: true });
    if (!target || document.activeElement !== target) status.focus({ preventScroll: true });
  }
  function render(sim, full) {
    sim.views = sim.views.filter((view, index) => view.host.isConnected || index === sim.views.length - 1);
    for (const view of sim.views) (full ? view.draw : view.busy)();
  }
  async function load(sim, repo, history) {
    const before = sim.result?.status === "ok" ? sim.result.state : void 0;
    const forward = history.length === sim.history.length + 1;
    const same2 = sameHistory(history, sim.history);
    const turn = sim.turn;
    sim.asked = turn;
    sim.inflight = history;
    sim.stale = false;
    render(sim, false);
    const replayFailed = () => same2 && sim.error?.again !== void 0;
    try {
      const { status, body } = await fetchSimulation(repo, sim.module, history);
      if (sim.turn !== turn) return;
      if (status === 200 && (body.status === "ok" || body.status === "unavailable")) {
        if (!replayFailed() && (!same2 || sameHistory(sim.error?.attempt, history))) sim.error = void 0;
        if (sim.note && !sameHistory(sim.note.history, history)) sim.note = void 0;
        sim.history = history;
        sim.result = body;
        sim.previous = forward ? before : same2 ? sim.previous : void 0;
      } else if (!replayFailed()) {
        sim.error = { message: body.message ?? "The simulator did not answer.", ...body.detail ? { detail: body.detail } : {}, attempt: history, retry: status === 429 || status >= 500 };
      }
    } catch (error) {
      if (sim.turn !== turn) return;
      if (!replayFailed()) sim.error = { message: error instanceof Error ? error.message : String(error), attempt: history, retry: true };
    }
    sim.inflight = void 0;
    render(sim, true);
    if (sim.stale) void load(sim, repo, sim.history);
  }
  function whenShown(host, then, frames2 = 30) {
    if (host.isConnected) then();
    else if (frames2 > 0) requestAnimationFrame(() => whenShown(host, then, frames2 - 1));
  }
  function simulationFor(repo, spec) {
    const key = `${repo}
${spec.file}`;
    let sim = simulations.get(key);
    if (!sim) {
      sim = { module: spec.moduleName, history: [], stale: false, toggled: /* @__PURE__ */ new Set(), views: [], turn: 0 };
      simulations.set(key, sim);
    }
    sim.module = spec.moduleName;
    return sim;
  }
  function startAnew(sim) {
    sim.turn += 1;
    sim.inflight = void 0;
    sim.waiting = void 0;
    sim.stale = false;
    sim.result = void 0;
    sim.previous = void 0;
    sim.error = void 0;
    sim.note = void 0;
  }
  function loadWhenShown(sim, repo) {
    const turn = sim.turn;
    queueMicrotask(() => {
      const newest = sim.views.at(-1);
      if (newest) whenShown(newest.host, () => {
        if (sim.turn === turn && sim.asked !== turn) void load(sim, repo, sim.history);
      });
    });
  }
  function startSimulation(repo, spec, history, note) {
    const sim = simulationFor(repo, spec);
    startAnew(sim);
    sim.history = history;
    sim.note = { text: note, history };
    render(sim, true);
    loadWhenShown(sim, repo);
  }
  function awaitSimulation(repo, spec, line2) {
    const sim = simulationFor(repo, spec);
    startAnew(sim);
    sim.waiting = line2;
    const turn = sim.turn;
    render(sim, true);
    return {
      start(history, note) {
        if (sim.turn === turn) startSimulation(repo, spec, history, note);
      },
      fail(message3, again) {
        if (sim.turn !== turn) return;
        sim.waiting = void 0;
        sim.error = { message: message3, attempt: sim.history, retry: true, again };
        render(sim, true);
        loadWhenShown(sim, repo);
      }
    };
  }
  function simulatorDock(repo, spec, frame, onPick) {
    const sim = simulationFor(repo, spec);
    const carried = sim.views.map((view) => focusKey2(view.host)).find((item) => item !== void 0);
    const busyNow = () => sim.inflight !== void 0 || sim.waiting !== void 0;
    const run = (history) => {
      if (!busyNow()) void load(sim, repo, history);
    };
    const apply = (move) => run([...sim.history, move]);
    const goTo = (length) => run(sim.history.slice(0, length));
    const retry = () => {
      const error = sim.error;
      if (!error?.retry || busyNow()) return;
      if (error.again) error.again();
      else run(error.attempt);
    };
    const titleId = `sim-title-${++dockIds}`;
    const title = h("h3", { id: titleId });
    const back = actionButton({ class: "secondary-button", title: "Undo the last step", "data-focus": "back", onclick: () => goTo(sim.history.length - 1) }, "Back");
    const reset = actionButton({ class: "secondary-button", title: "Return to the initial state", "data-focus": "reset", onclick: () => goTo(0) }, "Reset");
    const status = h("p", { class: "sim-status", role: "status", tabindex: "-1", "data-focus": "status" });
    const body = h("div", { class: "sim-body" });
    const host = h(
      "aside",
      { class: "sim-dock", "aria-labelledby": titleId },
      h("header", { class: "sim-head" }, h("div", null, h("span", { class: "kicker" }, "Simulator"), title), h("div", { class: "row" }, back, reset)),
      status,
      body
    );
    const busy2 = () => {
      const running = busyNow();
      host.classList.toggle("is-busy", running);
      body.setAttribute("aria-busy", running ? "true" : "false");
      for (const control of host.querySelectorAll("[data-sim-action]")) {
        if (running) control.setAttribute("aria-disabled", "true");
        else control.removeAttribute("aria-disabled");
      }
      status.classList.toggle("is-error", !running && sim.error !== void 0);
      const line2 = h("span", null, statusLine(sim));
      if (line2.textContent !== status.textContent || !status.firstChild) mount(status, [...line2.childNodes]);
    };
    const draw = () => {
      const keep = focusKey2(host);
      const result = sim.result;
      title.textContent = headline(sim);
      back.disabled = sim.history.length === 0;
      reset.disabled = sim.history.length === 0;
      const sections = [errorBox(sim, retry)];
      if (result?.status === "unavailable" && result.quint?.install) sections.push(h("div", { class: "sim-install", "data-focus": "install" }, h("p", { class: "small" }, "Install Quint in the CI Agent Sync folder, then reload:"), commandLine(result.quint.install)));
      const invariants = result?.invariants ?? spec.graph.invariants.map((item) => ({ name: item.name, kind: "always", ruleKey: item.ruleKey, holds: null }));
      const goals = result?.goals ?? spec.graph.goals.map((item) => ({ name: item.name, kind: item.kind, ruleKey: item.ruleKey, holds: null }));
      const checks = [
        h("section", { class: "sim-section", "aria-label": "Invariants" }, h("h4", null, "Invariants"), propertyList(invariants, false, onPick)),
        h("section", { class: "sim-section", "aria-label": "Goals" }, h("h4", null, "Goals"), propertyList(goals, true, onPick))
      ];
      if (result?.status === "ok" && result.machine !== false) {
        sections.push(
          h(
            "div",
            { class: "sim-grid" },
            h(
              "div",
              { class: "sim-col" },
              h("section", { class: "sim-section", "aria-label": "Enabled events" }, h("h4", null, "Enabled events"), eventList(sim, result.events ?? [], apply)),
              result.state ? h("section", { class: "sim-section", "aria-label": "Current state" }, h("h4", null, "State", result.stateType ? h("span", { class: "sim-type" }, ` : ${result.stateType}`) : null), stateTree(result.state, sim)) : null
            ),
            h("div", { class: "sim-col" }, checks, h("section", { class: "sim-section", "aria-label": "History" }, h("h4", null, "History"), historyList(sim, goTo)))
          )
        );
      } else {
        sections.push(h("div", { class: "sim-grid" }, checks));
      }
      mount(body, sections);
      busy2();
      markGraph(frame, sim);
      if (keep) restoreFocus(host, keep, status);
    };
    host.addEventListener("click", (event) => {
      if (busyNow() && event.target?.closest("[data-sim-action]")) event.stopImmediatePropagation();
    }, true);
    sim.views.push({ host, draw, busy: busy2 });
    draw();
    if (sim.inflight) sim.stale = true;
    else if (sim.waiting === void 0) void load(sim, repo, sim.history);
    if (carried) {
      whenShown(host, () => {
        if (document.activeElement === null || document.activeElement === document.body) restoreFocus(host, carried, status);
      });
    }
    return host;
  }

  // web/console/src/views/spec-rules.ts
  var ROLE_GLYPHS = [
    ["transition", "\u2192", "transition"],
    ["guard", "?", "guard"],
    ["always", "\u2200", "invariant"],
    ["step", "\u22A2", "step rule"],
    ["sometimes", "\u2691", "witness"],
    ["leadsTo", "\u219D", "liveness"],
    ["law", "\u2261", "law"],
    ["refines", "\u2291", "refinement"],
    ["declassify", "\u21E5", "declassifies a secret"],
    ["helper", "\u25C7", "helper"]
  ];
  var OUTCOMES = {
    holds: { glyph: "\u2713", tone: "ok", label: "Holds" },
    broken: { glyph: "\u2717", tone: "error", label: "Broken" },
    unreached: { glyph: "!", tone: "warn", label: "Not reached" },
    unchecked: { glyph: "\u25CB", tone: "muted", label: "Not checked" }
  };
  var QUINT_KEY = "ci-agent-sync.console.quint";
  function showsQuint() {
    return localStorage.getItem(QUINT_KEY) === "1";
  }
  var opened = /* @__PURE__ */ new Set();
  var closed = /* @__PURE__ */ new Set();
  function quintToggle() {
    return h("label", { class: "toggle" }, h("input", {
      type: "checkbox",
      "data-focus": "quint",
      checked: showsQuint(),
      onchange: (event) => {
        const on = event.target.checked;
        localStorage.setItem(QUINT_KEY, on ? "1" : "0");
        if (on) closed.clear();
        emit();
      }
    }), "Show Quint");
  }
  function glyphs(rule) {
    const roles = new Set(rule.declarations.map((decl) => decl.role));
    const marks = ROLE_GLYPHS.filter(([role]) => roles.has(role));
    if (!rule.quintBlocks.length) return h("span", { class: "glyphs" }, h("span", { class: "glyph empty", title: "No Quint yet" }, "\u2205"));
    return h("span", { class: "glyphs" }, marks.map(([, glyph, label]) => h("span", { class: "glyph", title: label }, glyph)));
  }
  function paintOutcome(mark, status, file, key) {
    const outcome = ruleStatusOf(status, file, key)?.outcome ?? "unchecked";
    if (mark.dataset.outcome === outcome) return;
    const shown = OUTCOMES[outcome];
    mark.dataset.outcome = outcome;
    mark.className = `rule-outcome tone-${shown.tone}`;
    mark.setAttribute("title", shown.label);
    mount(mark, h("span", { "aria-hidden": "true" }, shown.glyph), h("span", { class: "sr-only" }, shown.label));
  }
  function paintWhy(line2, status, file, key) {
    const rule = ruleStatusOf(status, file, key);
    const drawn = rule ? `${rule.why}
${rule.seed ?? ""}` : "";
    line2.hidden = !rule?.why;
    if (line2.dataset.drawn === drawn) return;
    line2.dataset.drawn = drawn;
    const href = rule?.seed ? specHref({ spec: file, tab: "rules", rule: key, replay: rule.seed }) : "";
    mount(line2, rule ? [h("span", null, prose(rule.why)), href ? h("a", { class: "link-button", href, "data-focus": `replay:${key}`, onclick: (event) => followAgain(href, event) }, "Replay") : null] : null);
  }
  function paintCited(line2, status, file, key) {
    const rule = ruleStatusOf(status, file, key);
    line2.hidden = !rule;
    if (!rule) return;
    line2.className = `rule-cited${rule.cited_by.length ? "" : " muted"}`;
    line2.textContent = rule.cited_by.length ? `Tested in ${rule.cited_by.join(", ")}` : "No test cites this rule.";
  }
  function paintStory(mark, status, file, line2) {
    const story = specStatusOf(status, file)?.story_status.find((item) => String(item.line) === line2);
    mark.hidden = !story;
    if (!story) return;
    mark.className = `story-tested${story.tested ? " tone-ok" : " tone-muted"}`;
    mark.textContent = story.tested ? "Tested" : "Not tested yet";
  }
  function paintRules(root, status, file) {
    keepFocus(root, () => {
      for (const mark of root.querySelectorAll("[data-outcome-for]")) paintOutcome(mark, status, file, mark.getAttribute("data-outcome-for") ?? "");
      for (const line2 of root.querySelectorAll("[data-why-for]")) paintWhy(line2, status, file, line2.getAttribute("data-why-for") ?? "");
      for (const line2 of root.querySelectorAll("[data-cited-for]")) paintCited(line2, status, file, line2.getAttribute("data-cited-for") ?? "");
      for (const mark of root.querySelectorAll("[data-story-tested]")) paintStory(mark, status, file, mark.getAttribute("data-story-tested") ?? "");
    });
  }
  function ruleBody(screen, file, rule) {
    const why = h("p", { class: "rule-why", "data-why-for": rule.key });
    paintWhy(why, screen.status(), file, rule.key);
    const cited = h("p", { class: "rule-cited", "data-cited-for": rule.key });
    paintCited(cited, screen.status(), file, rule.key);
    const quint = showsQuint() ? rule.quintBlocks : [];
    const declarations = rule.declarations.filter((decl) => decl.role !== "type");
    const key = `${screen.repo}
${file}
${rule.key}`;
    const details = rule.prose || declarations.length || quint.length ? disclosure(
      {
        class: "rule-details",
        focus: `details:${rule.key}`,
        open: showsQuint() ? !closed.has(key) : opened.has(key),
        toggled: (open2) => {
          if (showsQuint()) void (open2 ? closed.delete(key) : closed.add(key));
          else void (open2 ? opened.add(key) : opened.delete(key));
        }
      },
      "Details",
      rule.prose ? h("p", null, prose(rule.prose)) : null,
      declarations.length ? h("div", { class: "decls" }, declarations.map((decl) => h("code", { title: decl.signature }, decl.name))) : null,
      quint.map((block) => h("pre", { class: "quint" }, h("code", null, block.code)))
    ) : null;
    return [why, cited, rule.prose ? h("p", { class: "rule-line" }, prose(rule.prose)) : null, details];
  }
  function ruleCard(screen, spec, rule, marked, land) {
    const href = specHref({ spec: spec.file, tab: "rules", rule: rule.key, try: "1" });
    const outcome = h("span", { class: "rule-outcome", "data-outcome-for": rule.key });
    paintOutcome(outcome, screen.status(), spec.file, rule.key);
    const card2 = editableRule(spec.file, rule, {
      className: `rule${marked === rule.key ? " highlight" : ""}`,
      id: `rule-${encodeURIComponent(rule.key)}`,
      header: [outcome, glyphs(rule), h("h4", null, rule.heading)],
      tools: [h("a", { class: "ghost-button rule-try", href, "aria-label": `Try it: ${rule.heading}`, "data-focus": `try:${rule.key}`, onclick: (event) => followAgain(href, event) }, "Try it")],
      body: () => ruleBody(screen, spec.file, rule)
    });
    card2.setAttribute("data-rule", rule.key);
    if (land && marked === rule.key) card2.setAttribute("data-scroll-target", "");
    return card2;
  }
  function storyList(screen, spec, marked, land) {
    const stray = strayDrafts(spec.file, spec.rules);
    if (!spec.stories.length) return h("div", { class: "stories" }, stray, emptyState("No stories yet", 'Add a `## Story:` heading with an "As a \u2026" line, then a `###` rule under it.'));
    return h(
      "div",
      { class: "stories" },
      stray,
      spec.stories.map((story) => {
        const tested = h("span", { class: "story-tested", "data-story-tested": String(story.line) });
        paintStory(tested, screen.status(), spec.file, String(story.line));
        return h(
          "section",
          { class: "story" },
          h("header", null, h("h3", null, storyName(story.title)), tested),
          story.text ? h("blockquote", null, prose(story.text.replace(/^>\s?/gmu, "").trim())) : null,
          story.rules.map((rule) => ruleCard(screen, spec, rule, marked, land))
        );
      })
    );
  }
  function graphWithLists(spec, onPick) {
    const graph = spec.graph;
    const list = (title, items2) => h(
      "div",
      null,
      h("span", { class: "kicker" }, title),
      items2.length ? h("ul", null, items2.map((item) => h("li", null, h("button", { class: "link-button", type: "button", "data-focus": item.focus, onclick: () => onPick(item.ruleKey) }, `${item.glyph} `, item.name)))) : h("p", { class: "muted" }, "None declared")
    );
    return h(
      "div",
      { class: "states" },
      h("div", { class: "graph-frame" }, stateGraphSvg(graph, onPick)),
      h(
        "div",
        { class: "graph-legend" },
        list("Invariants", graph.invariants.map((item) => ({ glyph: "\u2200", name: item.name, ruleKey: item.ruleKey, focus: `invariant:${item.name}` }))),
        list("Goals", graph.goals.map((item) => ({ glyph: item.kind === "sometimes" ? "\u2691" : "\u219D", name: item.name, ruleKey: item.ruleKey, focus: `goal:${item.name}` })))
      )
    );
  }
  function pickRule(screen, href, within, key) {
    if (window.location.hash === href) {
      byData(within(), "rule", key)?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    visit.picked = addressOf(screen.repo, href);
    window.location.hash = href;
  }
  var NOT_BROKEN = "This rule is not broken on the last check, so there is nothing to replay.";
  var needsNewerConsole = (seed) => `Replay needs a newer console: restart it from an up-to-date checkout. Seed ${seed}.`;
  function replayRun(screen, spec, key, seed) {
    const status = screen.status();
    if (!status || visit.replayed === screen.address) return;
    visit.replayed = screen.address;
    const rule = ruleStatusOf(status, spec.file, key);
    if (rule?.outcome !== "broken") {
      startSimulation(screen.repo, spec, [], NOT_BROKEN);
      return;
    }
    const property = rule.property ?? spec.rules.find((item) => item.key === key)?.declarations.find((decl) => decl.role === "always")?.name ?? "";
    const ask = () => {
      const wait = awaitSimulation(screen.repo, spec, "Replaying the run with Quint\u2026");
      fetchReplay(screen.repo, spec.moduleName, property, seed).then(
        (replay) => wait.start([...replay.history], `${replay.message} Seed ${replay.seed}.`),
        (error) => {
          if (error instanceof ApiError && error.status === 404) wait.start([], needsNewerConsole(seed));
          else wait.fail(error instanceof Error ? error.message : String(error), ask);
        }
      );
    };
    ask();
  }
  function tryPanel(screen, spec, rule, replay) {
    let panel = null;
    const pick = (key) => pickRule(screen, specHref({ spec: spec.file, tab: "rules", rule: key, try: "1" }), () => panel?.parentElement ?? null, key);
    const graph = graphWithLists(spec, pick);
    if (replay && rule) replayRun(screen, spec, rule, replay);
    panel = h("section", { class: "try-panel", "aria-labelledby": "try-title" }, h("h2", { id: "try-title" }, "Try it"), graph, simulatorDock(screen.repo, spec, graph, pick));
    return panel;
  }
  function rulesTab(screen) {
    const entry = screen.entry;
    if (!entry) return emptyState("No literate specs yet", "A spec holds the stories and rules the check tests.", h("a", { class: "secondary-button", href: "#/home?do=new-spec", "data-focus": "new-spec" }, "New spec"));
    const spec = entry.spec;
    if (!spec) return emptyState("This spec did not load", "Its problems say why.", h("a", { class: "secondary-button", href: specHref({ spec: entry.file, tab: "problems" }) }, "Open problems"));
    const rule = screen.params.get("rule") ?? void 0;
    const replay = screen.params.get("replay") ?? void 0;
    const trying = screen.params.get("try") === "1" || replay !== void 0 && rule !== void 0;
    const picked = visit.picked === screen.address;
    const panel = trying ? tryPanel(screen, spec, rule, replay) : null;
    if (panel && screen.arriving && !picked) panel.setAttribute("data-scroll-start", "");
    return h("div", { class: "rules" }, panel, storyList(screen, spec, rule, screen.arriving && (!trying || picked)));
  }

  // src/prototype-notes.ts
  var PROTOTYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
  var NOTES_FILE = "prototype/notes.json";
  var NOTE_LIMITS = { notes: 500, selector: 300, text: 120, comment: 2e3, fileBytes: 128 * 1024 };
  var COMMENT_MESSAGE = "agent-atlas:comment";
  var COMMENT_MODE_MESSAGE = "agent-atlas:comment-mode";
  var NOTE_FIELDS = ["id", "prototype", "selector", "text", "x", "y", "comment", "status", "created_at"];
  var NOTE_ID = /^[A-Za-z0-9_-]{1,64}$/u;
  var ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
  var CONTROL = /[\u0000-\u001f\u007f]/u;
  var COMMENT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/u;
  function fraction(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  }
  function line(value, max, empty) {
    return typeof value === "string" && value.length <= max && (empty || value.length > 0) && !CONTROL.test(value);
  }
  function isCommentPoint(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const record = data;
    return Object.keys(record).length === 5 && record.type === COMMENT_MESSAGE && line(record.selector, NOTE_LIMITS.selector, false) && line(record.text, NOTE_LIMITS.text, true) && fraction(record.x) && fraction(record.y);
  }
  function checkNote(item, at) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, message: `${at} is not an object` };
    const note = item;
    const unknown = Object.keys(note).find((key) => !NOTE_FIELDS.includes(key));
    if (unknown !== void 0) return { ok: false, message: `${at} has an unknown field "${unknown.slice(0, 40)}"` };
    if (typeof note.id !== "string" || !NOTE_ID.test(note.id)) return { ok: false, message: `${at}: id must be 1 to 64 letters, digits, - or _` };
    if (typeof note.prototype !== "string" || !PROTOTYPE_NAME.test(note.prototype)) return { ok: false, message: `${at}: prototype must name a prototype/<name>.html file` };
    if (!line(note.selector, NOTE_LIMITS.selector, false)) return { ok: false, message: `${at}: selector must be one line of 1 to ${NOTE_LIMITS.selector} characters` };
    if (!line(note.text, NOTE_LIMITS.text, true)) return { ok: false, message: `${at}: text must be one line of at most ${NOTE_LIMITS.text} characters` };
    if (!fraction(note.x) || !fraction(note.y)) return { ok: false, message: `${at}: x and y must be numbers from 0 to 1` };
    if (typeof note.comment !== "string" || note.comment.trim() === "" || note.comment.length > NOTE_LIMITS.comment || COMMENT_CONTROL.test(note.comment)) {
      return { ok: false, message: `${at}: comment must be 1 to ${NOTE_LIMITS.comment} characters of text` };
    }
    if (note.status !== "open" && note.status !== "done") return { ok: false, message: `${at}: status must be "open" or "done"` };
    if (typeof note.created_at !== "string" || !ISO_TIME.test(note.created_at) || Number.isNaN(Date.parse(note.created_at))) {
      return { ok: false, message: `${at}: created_at must be an ISO 8601 UTC time` };
    }
    return { ok: true, value: { id: note.id, prototype: note.prototype, selector: note.selector, text: note.text, x: note.x, y: note.y, comment: note.comment, status: note.status, created_at: note.created_at } };
  }
  function serializeNotes(notes) {
    return `${JSON.stringify({ schema_version: 1, notes }, null, 2)}
`;
  }
  function validateNotes(value) {
    if (!Array.isArray(value)) return { ok: false, message: "notes must be a list" };
    if (value.length > NOTE_LIMITS.notes) return { ok: false, message: `at most ${NOTE_LIMITS.notes} notes fit in one file` };
    const notes = [];
    const ids = /* @__PURE__ */ new Set();
    for (const [index, item] of value.entries()) {
      const checked = checkNote(item, `note ${index + 1}`);
      if (!checked.ok) return checked;
      if (ids.has(checked.value.id)) return { ok: false, message: `note ${index + 1}: id ${checked.value.id} is used twice` };
      ids.add(checked.value.id);
      notes.push(checked.value);
    }
    const bytes = new TextEncoder().encode(serializeNotes(notes)).length;
    if (bytes > NOTE_LIMITS.fileBytes) return { ok: false, message: `notes.json would be ${Math.ceil(bytes / 1024)} KB; the limit is ${NOTE_LIMITS.fileBytes / 1024} KB` };
    return { ok: true, notes };
  }
  function sameNote(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  function mergeNotes(loaded, mine, theirs) {
    const base = new Map(loaded.map((note) => [note.id, note]));
    const local = new Map(mine.map((note) => [note.id, note]));
    const remote2 = new Set(theirs.map((note) => note.id));
    const merged = [];
    for (const note of theirs) {
      const before = base.get(note.id);
      const here = local.get(note.id);
      if (before && !here) continue;
      if (!before || !here || sameNote(before, here)) {
        merged.push(note);
        continue;
      }
      const fields = { ...note };
      const ours = here;
      const old = before;
      for (const field of NOTE_FIELDS) if (JSON.stringify(ours[field]) !== JSON.stringify(old[field])) fields[field] = ours[field];
      merged.push(fields);
    }
    for (const note of mine) {
      const before = base.get(note.id);
      if (!remote2.has(note.id) && (!before || !sameNote(before, note))) merged.push(note);
    }
    return merged;
  }

  // web/console/src/views/prototypes.ts
  var working = /* @__PURE__ */ new Map();
  var commentMode = false;
  var pending = null;
  var edits = /* @__PURE__ */ new Map();
  var editorOf = /* @__PURE__ */ new WeakMap();
  function editKey(repo, id) {
    return `${repo}\0${id}`;
  }
  var frames = /* @__PURE__ */ new Set();
  var listening = false;
  function onMessage(event) {
    let target;
    for (const item of frames) {
      if (!item.frame.isConnected) frames.delete(item);
      else if (event.source !== null && event.source === item.frame.contentWindow) target = item;
    }
    if (!target || event.origin !== "null" || !commentMode || !isCommentPoint(event.data)) return;
    const { selector, text: text2, x, y } = event.data;
    target.onPoint({ selector, text: text2, x, y });
  }
  function register(target) {
    for (const item of frames) if (!item.frame.isConnected) frames.delete(item);
    frames.add(target);
  }
  function focusWhenShown(area, caret) {
    const focus = () => {
      if (!area.isConnected) return false;
      area.focus({ preventScroll: true });
      if (caret) area.setSelectionRange(caret[0], caret[1]);
      return true;
    };
    queueMicrotask(() => {
      if (!focus()) window.setTimeout(focus, 0);
    });
  }
  function clone(notes) {
    return notes.map((note) => ({ ...note }));
  }
  function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  function workingFor(repo, payload) {
    const held = working.get(repo);
    if (held && !same(held.notes, held.loaded)) {
      held.issue = payload.issue;
      return held;
    }
    const fresh = { loaded: clone(payload.notes), notes: clone(payload.notes), base: payload.base, issue: payload.issue };
    working.set(repo, fresh);
    return fresh;
  }
  function changes(state) {
    const before = new Map(state.loaded.map((note) => [note.id, note]));
    const now = new Set(state.notes.map((note) => note.id));
    let added = 0;
    let changed2 = 0;
    for (const note of state.notes) {
      const old = before.get(note.id);
      if (!old) added += 1;
      else if (!same(old, note)) changed2 += 1;
    }
    const removed = state.loaded.filter((note) => !now.has(note.id)).length;
    return { added, changed: changed2, removed };
  }
  function noteId() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return `n${Date.now().toString(36)}${[...bytes].map((byte) => byte.toString(36).padStart(2, "0")).join("").slice(0, 8)}`;
  }
  function size(bytes) {
    return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  function notesPrompt(name, open2) {
    return [
      `Apply the open review notes to the prototype prototype/${name}.html.`,
      `1. Read ${NOTES_FILE}. Each note names its prototype, the clicked element (a CSS selector and up to 120 characters of its text), where the click was (x and y as fractions of the frame's width and height) and a comment saying what to change.`,
      `2. For each note with "prototype": "${name}" and "status": "open" (${open2} now), make the change in prototype/${name}.html.`,
      `3. After each change, set that note's "status" to "done" in ${NOTES_FILE}. Keep its other fields and every other note as they are, and keep the file valid JSON with "schema_version": 1.`,
      "4. Change nothing outside prototype/. The prototype stays one self-contained HTML file that loads nothing from the network.",
      "5. When you are done, list each note id with what you changed, then stop for my review."
    ].join("\n");
  }
  function frameUrl(repo, name) {
    return `/api/console/prototype?repo=${encodeURIComponent(repo)}&name=${encodeURIComponent(name)}`;
  }
  async function prototypesLens(repo, params) {
    const payload = await get(`/api/console/prototypes?repo=${encodeURIComponent(repo)}`);
    if (!listening) {
      window.addEventListener("message", onMessage);
      listening = true;
    }
    if (!payload.folder || !payload.prototypes.length) {
      return h(
        "div",
        { class: "prototypes" },
        emptyState(
          payload.folder ? "No prototypes yet" : "No prototype/ folder",
          h("span", null, "The prototype skill writes one self-contained ", h("code", null, "prototype/<flow>.html"), " per question; Prototype notes shows them and collects notes on them.")
        ),
        payload.skipped ? h("p", { class: "muted small" }, `${payload.skipped} file${payload.skipped === 1 ? " is" : "s are"} not shown: names use letters, digits, - and _, links must stay in prototype/ and files over 5 MB are skipped.`) : null
      );
    }
    const state = workingFor(repo, payload);
    const selected = payload.prototypes.find((item) => item.name === params.get("proto")) ?? payload.prototypes[0];
    const name = selected.name;
    const link2 = (target) => specHref({ spec: params.get("spec") ?? void 0, tab: "coverage", proto: target });
    const frame = h("iframe", { sandbox: "allow-scripts", referrerpolicy: "no-referrer", class: "proto-frame", title: `Prototype ${selected.title ?? name}` });
    const stage = h("div", { class: "proto-stage" }, frame);
    const markers = h("div", { class: "proto-markers" });
    stage.appendChild(markers);
    const composer = h("div", { class: "proto-composer-slot" });
    const notesList = h("div", { class: "proto-notes" });
    const footer = h("div", { class: "proto-save" });
    const picker = h("nav", { class: "proto-picker", "aria-label": "Prototypes" });
    let focusedAtDraw = null;
    const postMode = () => frame.contentWindow?.postMessage({ type: COMMENT_MODE_MESSAGE, on: commentMode }, "*");
    frame.addEventListener("load", postMode);
    frame.src = frameUrl(repo, name);
    const modeState = h("span", { class: "mode-state", "aria-hidden": "true" });
    const modeButton = h("button", { class: "secondary-button", type: "button" }, "Comment mode", modeState);
    const hint = h("p", { class: "muted small" });
    const showMode = () => {
      modeButton.setAttribute("aria-pressed", commentMode ? "true" : "false");
      modeState.textContent = commentMode ? "on" : "off";
      stage.classList.toggle("commenting", commentMode);
      hint.textContent = commentMode ? "Click any element in the prototype, or focus it and press Enter, to note what should change there. Clicks do not reach the prototype while comment mode is on." : "The prototype runs in a sandbox with its own scripts and no access to this console. It cannot fetch, embed or open pages from the network, though browser features no header controls, such as WebRTC, could still let its script reach a host it names. Turn on comment mode to note changes.";
    };
    modeButton.addEventListener("click", () => {
      commentMode = !commentMode;
      if (!commentMode && pending) pending = null;
      showMode();
      postMode();
      draw();
    });
    showMode();
    const visible = () => state.notes.filter((note) => note.prototype === name);
    const focusNote = (id) => {
      const item = notesList.querySelector(`[data-note="${CSS.escape(id)}"]`);
      item?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      item?.focus({ preventScroll: true });
    };
    const drawMarkers = () => {
      const items2 = visible().map(
        (note, index) => h("button", {
          class: `proto-marker${note.status === "done" ? " done" : ""}`,
          type: "button",
          style: `left: ${(note.x * 100).toFixed(2)}%; top: ${(note.y * 100).toFixed(2)}%`,
          "aria-label": `Note ${index + 1}${note.status === "done" ? " (done)" : ""}: ${note.comment.slice(0, 80)}`,
          title: note.comment.slice(0, 200),
          onclick: () => focusNote(note.id)
        }, String(index + 1))
      );
      if (pending && pending.repo === repo && pending.prototype === name) {
        items2.push(h("span", { class: "proto-marker new", style: `left: ${(pending.point.x * 100).toFixed(2)}%; top: ${(pending.point.y * 100).toFixed(2)}%`, "aria-hidden": "true" }, "+"));
      }
      mount(markers, items2);
    };
    const drawComposer = () => {
      if (!pending || pending.repo !== repo || pending.prototype !== name) {
        mount(composer);
        return;
      }
      const waiting2 = pending;
      const point = waiting2.point;
      const area = h("textarea", { class: "proto-comment", rows: "3", maxlength: String(NOTE_LIMITS.comment), placeholder: "What should change here?", "aria-label": "What should change here?", oninput: () => {
        waiting2.draft = area.value;
      } }, waiting2.draft);
      const add = () => {
        const comment = area.value.trim();
        if (!comment) {
          area.focus();
          return toast("Write what should change first", "muted");
        }
        state.notes.push({ id: noteId(), prototype: name, selector: point.selector, text: point.text, x: point.x, y: point.y, comment, status: "open", created_at: (/* @__PURE__ */ new Date()).toISOString() });
        pending = null;
        draw();
      };
      area.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          add();
        }
      });
      mount(
        composer,
        h(
          "div",
          { class: "proto-composer", role: "group", "aria-label": "New note" },
          h("p", { class: "small" }, "New note on ", h("code", null, point.selector), point.text ? h("span", { class: "muted" }, ` \u201C${point.text}\u201D`) : null),
          area,
          h(
            "div",
            { class: "row" },
            h("button", { class: "secondary-button", type: "button", onclick: () => {
              pending = null;
              draw();
            } }, "Cancel"),
            h("button", { class: "primary-button", type: "button", onclick: add }, "Add note")
          )
        )
      );
      area.focus({ preventScroll: true });
    };
    const noteItem = (note, index) => {
      const update = (next) => {
        const at = state.notes.findIndex((item) => item.id === note.id);
        if (at >= 0) state.notes[at] = { ...state.notes[at], ...next };
        draw();
      };
      const remove = () => {
        state.notes = state.notes.filter((item) => item.id !== note.id);
        draw();
      };
      const key = editKey(repo, note.id);
      const edit = edits.get(key);
      if (edit) {
        const before = focusedAtDraw;
        const had = before !== null && editorOf.get(before) === key;
        const area = h("textarea", { class: "proto-comment", rows: "3", maxlength: String(NOTE_LIMITS.comment), "aria-label": `Comment of note ${index + 1}`, oninput: () => {
          edit.draft = area.value;
        } }, edit.draft);
        editorOf.set(area, key);
        if (had && before) focusWhenShown(area, [before.selectionStart, before.selectionEnd]);
        else if (edit.focus) focusWhenShown(area);
        edit.focus = false;
        return h(
          "li",
          { class: "proto-note editing", "data-note": note.id, tabindex: "-1" },
          h("span", { class: "proto-num", "aria-hidden": "true" }, String(index + 1)),
          h(
            "div",
            { class: "proto-note-body" },
            area,
            h(
              "div",
              { class: "row" },
              h("button", { class: "secondary-button", type: "button", onclick: () => {
                edits.delete(key);
                draw();
              } }, "Cancel"),
              h("button", { class: "primary-button", type: "button", onclick: () => {
                const comment = area.value.trim();
                if (!comment) return toast("A note needs a comment; delete it instead", "muted");
                edits.delete(key);
                update({ comment });
              } }, "Done")
            )
          )
        );
      }
      return h(
        "li",
        { class: `proto-note${note.status === "done" ? " done" : ""}`, "data-note": note.id, tabindex: "-1" },
        h("span", { class: "proto-num", "aria-hidden": "true" }, String(index + 1)),
        h(
          "div",
          { class: "proto-note-body" },
          h("div", { class: "row wrap" }, h("strong", { class: "sr-only" }, `Note ${index + 1}`), pill(note.status === "done" ? "done" : "open", note.status === "done" ? "ok" : "info"), h("small", { class: "mono" }, note.selector)),
          h("p", null, note.comment),
          note.text ? h("small", null, `Clicked text: \u201C${note.text}\u201D`) : null,
          h(
            "div",
            { class: "row wrap" },
            h("button", { class: "link-button", type: "button", onclick: () => {
              edits.set(key, { repo, id: note.id, draft: note.comment, focus: true });
              draw();
            } }, "Edit"),
            h("button", { class: "link-button", type: "button", onclick: () => update({ status: note.status === "done" ? "open" : "done" }) }, note.status === "done" ? "Reopen" : "Mark done"),
            h("button", { class: "link-button", type: "button", onclick: remove }, "Delete")
          )
        )
      );
    };
    const save = async () => {
      const checked = validateNotes(state.notes);
      if (!checked.ok) return toast(`These notes cannot be saved: ${checked.message}`, "error");
      const counts = changes(state);
      const ok = await confirmDialog(
        "Save the notes?",
        h("p", null, "Writes ", h("code", null, NOTES_FILE), " in ", h("strong", null, store.repos.find((item) => item.id === repo)?.name ?? "the repository"), `: ${counts.added} added, ${counts.changed} changed, ${counts.removed} removed. An agent applies the open ones from there.`),
        "Save notes"
      );
      if (!ok) return;
      let saved = false;
      try {
        const result = await track("Save prototype notes", () => act("prototype-notes", { repo, notes: state.notes, base: state.base }));
        state.loaded = clone(state.notes);
        state.base = result.base;
        saved = true;
        toast(result.message ?? "Saved the notes", "ok");
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          try {
            const fresh = await get(`/api/console/prototypes?repo=${encodeURIComponent(repo)}`);
            state.issue = fresh.issue;
            if (!fresh.issue) {
              state.notes = mergeNotes(state.loaded, state.notes, fresh.notes);
              state.loaded = clone(fresh.notes);
              state.base = fresh.base;
              toast(`${NOTES_FILE} changed on disk. Your edits are merged into it; check them and save again.`, "warn");
            } else {
              toast(fresh.issue, "error");
            }
          } catch (reload) {
            toast(reload instanceof Error ? reload.message : String(reload), "error");
          }
        } else {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
      }
      draw();
      if (saved) {
        forgetStatus(repo);
        emit();
      }
    };
    const drawFooter = () => {
      const counts = changes(state);
      const unsaved = counts.added + counts.changed + counts.removed;
      const open2 = state.loaded.filter((note) => note.prototype === name && note.status === "open").length;
      const prompt = notesPrompt(name, open2);
      const copyButton = h("button", {
        class: "secondary-button",
        type: "button",
        disabled: unsaved > 0 || open2 === 0,
        title: unsaved ? "Save the notes first: an agent reads the file" : open2 ? void 0 : "No open notes on this prototype in the file",
        onclick: () => copy(prompt, copyButton)
      }, "Copy prompt");
      const discard = h("button", { class: "secondary-button", type: "button", disabled: !unsaved, onclick: async () => {
        if (!await confirmDialog("Discard unsaved notes?", h("p", null, `${unsaved} unsaved change${unsaved === 1 ? "" : "s"} to the notes are dropped.`), "Discard", "danger")) return;
        state.notes = clone(state.loaded);
        for (const [key, edit] of edits) if (edit.repo === repo) edits.delete(key);
        draw();
      } }, "Discard");
      mount(
        footer,
        state.issue ? h("p", { class: "rule-notice tone-warn", role: "alert" }, state.issue) : null,
        h(
          "div",
          { class: "proto-save-bar" },
          h("span", { class: "muted small", "aria-live": "polite" }, unsaved ? `${unsaved} unsaved change${unsaved === 1 ? "" : "s"} \xB7 ${counts.added} added, ${counts.changed} changed, ${counts.removed} removed` : `Saved in ${NOTES_FILE}`),
          h("div", { class: "row wrap" }, discard, h("button", { class: "primary-button", type: "button", disabled: !unsaved || Boolean(state.issue), onclick: () => void save() }, "Save notes"), copyButton)
        )
      );
    };
    const drawNotes = () => {
      const notes = visible();
      const open2 = notes.filter((note) => note.status === "open").length;
      mount(
        notesList,
        h("header", { class: "row wrap" }, h("h3", null, `Notes on ${name}`), h("span", { class: "muted small" }, `${notes.length} note${notes.length === 1 ? "" : "s"}, ${open2} open`)),
        notes.length ? h("ol", { class: "proto-note-list" }, notes.map(noteItem)) : h("p", { class: "muted small" }, "Turn on comment mode and click the prototype where something should change.")
      );
    };
    const drawPicker = () => {
      mount(
        picker,
        payload.prototypes.map((item) => {
          const open2 = state.notes.filter((note) => note.prototype === item.name && note.status === "open").length;
          return h("a", { class: `chip${item.name === name ? " active" : ""}`, href: link2(item.name), "aria-current": item.name === name ? "page" : void 0 }, item.name, open2 ? h("span", { class: "count", "aria-label": `${open2} open notes` }, String(open2)) : null);
        })
      );
    };
    function draw() {
      focusedAtDraw = document.activeElement;
      const ids = new Set(state.notes.map((note) => note.id));
      for (const [key, edit] of edits) if (edit.repo === repo && !ids.has(edit.id)) edits.delete(key);
      drawPicker();
      drawMarkers();
      drawComposer();
      drawNotes();
      drawFooter();
    }
    register({
      frame,
      onPoint: (point) => {
        pending = { repo, prototype: name, point, draft: pending?.repo === repo && pending.prototype === name ? pending.draft : "" };
        draw();
      }
    });
    draw();
    return h(
      "div",
      { class: "prototypes" },
      picker,
      h(
        "header",
        { class: "proto-head" },
        h("div", null, h("h3", null, selected.title ?? name), selected.question ? h("p", { class: "muted" }, selected.question) : null, h("small", { class: "mono" }, `${selected.file} \xB7 ${size(selected.bytes)} \xB7 changed ${new Date(selected.modified).toLocaleString()}`)),
        h(
          "div",
          { class: "row wrap" },
          modeButton,
          // No "open in a tab": a prototype on a page of its own could navigate that page anywhere.
          h("button", { class: "secondary-button", type: "button", onclick: () => {
            frame.src = frameUrl(repo, name);
          } }, "Reload")
        )
      ),
      hint,
      stage,
      composer,
      notesList,
      footer,
      payload.skipped ? h("p", { class: "muted small" }, `${payload.skipped} file${payload.skipped === 1 ? " is" : "s are"} not shown: names use letters, digits, - and _, links must stay in prototype/ and files over 5 MB are skipped.`) : null
    );
  }

  // web/console/src/views/spec-coverage.ts
  function paintStories(section, status, spec) {
    const listed = specStatusOf(status, spec.file);
    const count = section.querySelector("[data-tested-count]");
    if (count) count.textContent = listed ? `${listed.stories.tested} of ${listed.stories.total} tested` : "";
    const rows = section.querySelector(".story-rows");
    if (rows) {
      mount(rows, spec.stories.map((story) => {
        const tested = listed?.story_status.find((item) => item.line === story.line)?.tested === true;
        const files = [...new Set(story.rules.flatMap((rule) => ruleStatusOf(status, spec.file, rule.key)?.cited_by ?? []))];
        return h(
          "li",
          { class: `story-row tone-${tested ? "ok" : "muted"}`, "data-story-line": String(story.line) },
          h("span", { class: "story-mark", "aria-hidden": "true" }, tested ? "\u2713" : "\u25CB"),
          h("span", { class: "story-name" }, storyName(story.title), listed ? h("span", { class: "sr-only" }, tested ? " (tested)" : " (not tested yet)") : null),
          h("span", { class: "muted" }, plural(story.rules.length, "rule")),
          h("span", { class: "story-tests" }, listed ? files.length ? `cited by ${files.join(", ")}` : "no test yet" : "")
        );
      }));
    }
    const cite = section.querySelector("[data-cite]");
    const uncited = listed ? spec.rules.find((rule) => ruleStatusOf(status, spec.file, rule.key)?.cited_by.length === 0) : void 0;
    if (cite && cite.dataset.drawn !== (uncited?.heading ?? "")) {
      cite.dataset.drawn = uncited?.heading ?? "";
      cite.hidden = !uncited;
      mount(cite, uncited ? [h("p", { class: "muted small" }, "To cite a rule, put this comment in the test that checks it:"), commandLine(`// ${spec.file}, "${uncited.heading}"`)] : null);
    }
  }
  function stories(screen, spec) {
    const section = h(
      "section",
      { class: "panel coverage-stories" },
      h("header", { class: "coverage-head" }, h("h2", null, "Stories and tests"), h("span", { class: "muted small", "data-tested-count": "" })),
      spec.stories.length ? h("ul", { class: "story-rows" }) : h("p", { class: "muted" }, "No stories yet."),
      h("div", { class: "cite", "data-cite": "", "data-drawn": "none yet" })
    );
    paintStories(section, screen.status(), spec);
    return section;
  }
  function paintResults(section, status) {
    const lines = status?.check.tests?.lines ?? [];
    for (const cell of section.querySelectorAll("[data-result-for]")) {
      const line2 = lines.find((item) => item.id === cell.getAttribute("data-result-for"));
      mount(cell, line2 ? [pill(line2.status, statusTone(line2.status)), line2.detail ? h("small", null, line2.detail) : null] : h("span", { class: "muted" }, "No result"));
    }
    const stale = section.querySelector("[data-results-stale]");
    if (stale) stale.hidden = !(lines.length && status?.check.tests?.stale);
  }
  function registry(screen) {
    const { registry: registry2, config, repo } = screen.payload;
    const entries = registry2.present && registry2.entries.length ? h("div", { class: "table-wrap" }, h(
      "table",
      { class: "table" },
      h("thead", null, h("tr", null, ["Id", "Kind", "Tool", "Status", "Gate", "Last result"].map((label) => h("th", null, label)))),
      h("tbody", null, registry2.entries.map((entry) => h(
        "tr",
        null,
        h("td", null, h("strong", null, entry.id), h("small", null, entry.title)),
        h("td", null, entry.kind),
        h("td", null, entry.tool),
        h("td", null, pill(entry.status, entry.status === "checked" || entry.status === "conformance" ? "ok" : entry.status === "draft" ? "warn" : "info")),
        h("td", null, entry.gate),
        h("td", { "data-result-for": `spec.${entry.id}` })
      )))
    )) : h("div", { class: "registry-empty" }, h("p", { class: "muted" }, "A registry lists what the repository checks and which gate each entry holds."), commandLine(inRepo(repo, "agentctl spec init --apply")));
    const section = h(
      "section",
      { class: "panel coverage-registry" },
      h("header", { class: "coverage-head" }, h("h2", null, "Checks in the registry"), h("span", { class: "muted small" }, registry2.present ? `.agent-configs/specs.toml \xB7 ${plural(registry2.entries.length, "entry", "entries")}` : "No spec registry")),
      h("p", { class: "muted small" }, `Specs in ${config.specDir}/ \xB7 mode ${config.mode} (${config.source})`),
      registry2.issues.length ? h("ul", { class: "issue-list" }, registry2.issues.map((issue) => h("li", null, pill("error", "error"), ` ${issue}`))) : null,
      entries,
      h("p", { class: "muted small", "data-results-stale": "" }, "The last results are from a run before the specs changed.")
    );
    paintResults(section, screen.status());
    return section;
  }
  function paintNotes(count, status) {
    const notes = status?.counts.notes;
    count.textContent = notes ? `${notes.open} open \xB7 ${notes.done} done` : "";
  }
  function paintCoverage(root, status, spec) {
    const section = root.querySelector(".coverage-stories");
    keepFocus(root, () => {
      if (section && spec) paintStories(section, status, spec);
      const results2 = root.querySelector(".coverage-registry");
      if (results2) paintResults(results2, status);
      const notes = root.querySelector("[data-notes-count]");
      if (notes) paintNotes(notes, status);
    });
  }
  async function coverageTab(screen) {
    const spec = screen.entry?.spec;
    const count = h("span", { class: "muted small", "data-notes-count": "" });
    paintNotes(count, screen.status());
    const notes = h("section", { class: "panel coverage-notes", "aria-labelledby": "notes-title" }, h("header", { class: "coverage-head" }, h("h2", { id: "notes-title" }, "Prototype notes"), count));
    const tab = h("div", { class: "coverage" }, spec ? stories(screen, spec) : null, registry(screen), notes);
    if (screen.arriving && screen.params.get("proto")) notes.setAttribute("data-scroll-target", "");
    notes.appendChild(await prototypesLens(screen.repo, screen.params).catch((error) => loadFailure("The prototypes did not load.", error, () => emit())));
    return tab;
  }

  // web/console/src/views/spec-screen.ts
  var STATES = {
    ok: { glyph: "\u2713", tone: "ok" },
    failing: { glyph: "\u2717", tone: "error" },
    attention: { glyph: "!", tone: "warn" },
    unchecked: { glyph: "\u25CB", tone: "muted" }
  };
  var openIntros = /* @__PURE__ */ new Set();
  var watching = false;
  function watchAddress() {
    if (watching) return;
    watching = true;
    window.addEventListener("hashchange", () => {
      visit.landed = void 0;
      visit.replayed = void 0;
      visit.acted = void 0;
    }, true);
  }
  function fromLegacy(params) {
    const next = new URLSearchParams(params);
    const lens = next.get("lens");
    if (lens === null) return next;
    next.delete("lens");
    const set = (key, value) => {
      if (!next.has(key)) next.set(key, value);
    };
    if (lens === "stories") set("tab", "rules");
    else if (lens === "states") {
      set("tab", "rules");
      set("try", "1");
    } else if (lens === "split" || lens === "source" || lens === "review") set("view", lens);
    else if (lens === "prototypes") set("tab", "coverage");
    return next;
  }
  function entriesOf(payload, status) {
    const loaded = new Map(payload.specs.map((spec) => [spec.file, spec]));
    const listed = (status?.specs ?? []).map((item) => ({ file: item.file, title: item.title || item.module, spec: loaded.get(item.file) }));
    const known = new Set(listed.map((item) => item.file));
    return [...listed, ...payload.specs.filter((spec) => !known.has(spec.file)).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, spec }))];
  }
  function layoutOf(params, entry) {
    const view = params.get("view");
    if (view === "review" || params.get("do") === "signoff") return "review";
    return entry && (view === "source" || view === "split") ? view : void 0;
  }
  function tabOf(params, entry, payload, status) {
    const wanted = params.get("tab");
    if (wanted && TABS.includes(wanted)) return wanted;
    if (params.has("rule") || params.has("try") || params.has("replay") || params.get("do") === "edit") return "rules";
    if (params.has("proto")) return "coverage";
    const problems = status ? entry ? specStatusOf(status, entry.file)?.problems ?? 0 : status.problems.filter((problem) => problem.spec === void 0).length : payload.issues.filter((issue) => !entry || issue.file === entry.file).length;
    return problems ? "problems" : "rules";
  }
  function rewriteAddress(change) {
    const [path, query = ""] = window.location.hash.replace(/^#/u, "").split("?");
    if (!path.startsWith("/spec")) return;
    const params = new URLSearchParams(query);
    change(params);
    const text2 = params.toString();
    window.history.replaceState(null, "", `#${path}${text2 ? `?${text2}` : ""}`);
  }
  function waitingCount(screen) {
    const file = screen.entry?.file;
    const status = screen.status();
    if (status) return (file ? specStatusOf(status, file)?.waiting : 0) || status.counts.signoff.waiting;
    const findings = screen.payload.review.findings;
    return (file ? findings.filter((finding) => finding.specFile === file).length : 0) || findings.length;
  }
  function sentenceEnd(text2) {
    for (const match of text2.matchAll(/[.!?](?=\s+\S)/gu)) {
      const end = (match.index ?? 0) + 1;
      if (text2.slice(0, end).split("`").length % 2 === 1) return end;
    }
    return -1;
  }
  function intro(key, text2) {
    const end = sentenceEnd(text2);
    if (end < 0) return h("p", { class: "intro" }, prose(text2));
    return disclosure(
      { class: "intro spec-intro", focus: "intro", open: openIntros.has(key), toggled: (open2) => void (open2 ? openIntros.add(key) : openIntros.delete(key)) },
      [h("span", null, prose(text2.slice(0, end))), " ", h("span", { class: "more" }, "More")],
      h("p", null, prose(text2.slice(end).trim()))
    );
  }
  function header(screen) {
    const { entry, payload, repo } = screen;
    const spec = entry?.spec;
    const state = h("p", { class: "spec-state", "data-spec-state": "" });
    const review = h("a", { class: "secondary-button", href: specHref({ spec: entry?.file, view: "review" }), "data-focus": "review", "data-review-count": "" });
    const edit = entry ? h("a", { class: "secondary-button", href: specHref({ spec: entry.file, view: "source" }), "data-focus": "edit-source" }, hasSourceDraft(repo, entry.file) ? "Edit source \xB7 unsaved" : "Edit source") : null;
    const meta = entry ? [entry.file, spec ? plural(spec.lines, "line") : "", spec?.owner ? `owner ${spec.owner}` : ""].filter(Boolean).join(" \xB7 ") : "No literate specs yet";
    const root = h(
      "header",
      { class: "spec-head" },
      h("h1", null, entry?.title ?? payload.repo.name),
      h("div", { class: "head-actions" }, edit, review),
      h("div", { class: "spec-summary" }, h("p", { class: entry ? "spec-meta muted" : "muted" }, meta), state, spec?.intro ? intro(`${repo}
${spec.file}`, spec.intro) : null)
    );
    const paint = () => {
      const listed = entry ? specStatusOf(screen.status(), entry.file) : void 0;
      state.hidden = !listed;
      if (listed) {
        const shown = STATES[listed.state];
        state.className = `spec-state tone-${shown.tone}`;
        mount(state, h("span", { class: "state-glyph", "aria-hidden": "true" }, shown.glyph), h("span", null, listed.label));
      }
      const waiting2 = waitingCount(screen);
      review.hidden = !waiting2;
      review.textContent = waiting2 ? `Review ${plural(waiting2, "change")}` : "Review";
    };
    paint();
    return { root, paint };
  }
  function tabRow(screen, selected) {
    const links = TABS.map((tab) => h("a", {
      id: `spec-tab-${tab}`,
      role: "tab",
      href: specHref({ spec: screen.entry?.file, tab }),
      "aria-selected": tab === selected ? "true" : "false",
      "aria-controls": "spec-panel",
      tabindex: tab === selected ? "0" : "-1",
      "data-focus": `tab:${tab}`
    }));
    const list = h("div", { class: "spec-tablist", role: "tablist", "aria-label": "Spec" }, links);
    list.addEventListener("keydown", (event) => {
      const key = event.key;
      const at = links.findIndex((link2) => link2 === document.activeElement);
      if (at < 0 || key !== "ArrowLeft" && key !== "ArrowRight") return;
      event.preventDefault();
      const next = links[(at + (key === "ArrowRight" ? 1 : links.length - 1)) % links.length];
      for (const link2 of links) link2.setAttribute("tabindex", link2 === next ? "0" : "-1");
      next.focus();
    });
    const [problems, rules, coverage] = links;
    coverage.textContent = "Coverage";
    const paint = () => {
      const count = problemTotal(screen);
      mount(problems, "Problems", count ? [" ", h("span", { class: "tab-count" }, String(count))] : null);
      const drafted = screen.entry ? draftCount(screen.repo, screen.entry.file) : 0;
      rules.textContent = drafted ? `Rules \xB7 ${drafted} unsaved` : "Rules";
    };
    paint();
    return { root: h("div", { class: "spec-tabs" }, list, screen.entry ? quintToggle() : null), paint };
  }
  function backLink(screen) {
    return h("a", { class: "back-link", href: specHref({ spec: screen.entry?.file }), "data-focus": "back" }, h("span", { "aria-hidden": "true" }, "\u2190 "), screen.entry?.title ?? screen.payload.repo.name);
  }
  function sideBySide(screen, rule) {
    const spec = screen.entry?.spec;
    if (!spec) return emptyState("This spec did not load", "Edit its source to fix what stops it loading.");
    const split = h("div", { class: "split" });
    const pick = (key) => pickRule(screen, specHref({ spec: spec.file, view: "split", rule: key }), () => split, key);
    mount(split, storyList(screen, spec, rule, screen.arriving), graphWithLists(spec, pick));
    return split;
  }
  async function editView(screen, entry, layout) {
    const rule = screen.params.get("rule") ?? void 0;
    const choose = (view, label) => h("button", {
      type: "button",
      "aria-pressed": layout === view ? "true" : "false",
      "data-focus": `layout:${view}`,
      onclick: () => {
        if (view !== layout) window.location.hash = specHref({ spec: entry.file, view, rule });
      }
    }, label);
    const bar = h("div", { class: "edit-bar" }, h("div", { class: "spec-switch", role: "group", "aria-label": "Editor layout" }, choose("source", "Source"), choose("split", "Side by side")), layout === "split" ? quintToggle() : null);
    const body = layout === "source" ? await sourceLens(screen.repo, { file: entry.file }).catch((error) => loadFailure("The spec did not load.", error, () => emit())) : sideBySide(screen, rule);
    return [backLink(screen), h("h2", { class: "sr-only" }, `Edit source: ${entry.title}`), bar, body];
  }
  async function signOff(payload) {
    const repo = payload.repo.id;
    const all = payload.review.findings;
    const ok = await confirmDialog(
      "Sign off every pending change?",
      h(
        "div",
        null,
        h("p", null, "Reruns all ten stages and, if none fails, records the current specs in ", h("code", null, "spec/lock.json"), ". This is a person's sign-off; agents must not do it for you."),
        h("ul", { class: "finding-list compact" }, all.slice(0, 12).map((finding) => h("li", null, pill(finding.kind, "warn"), " ", finding.detail))),
        all.length > 12 ? h("p", { class: "muted" }, `and ${all.length - 12} more`) : null
      ),
      "Sign off"
    );
    if (!ok) return;
    try {
      const result = await track("Sign off", () => api.specAccept(repo));
      toast(result.message ?? "Signed off", result.status === "ok" ? "ok" : "error");
      store.specs.delete(repo);
      forgetStatus(repo);
      emit();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  }
  function reviewView(screen) {
    const { payload, entry, params } = screen;
    const all = payload.review.findings;
    const mine = entry ? all.filter((finding) => finding.specFile === entry.file).length : 0;
    const findings = reviewFindings(payload, entry?.file, params.get("rule"));
    if (screen.arriving) findings.querySelector(".finding.highlight")?.setAttribute("data-scroll-target", "");
    const sign = h("button", { class: "primary-button", type: "button", "data-focus": "sign-off", disabled: !all.length && payload.review.lockPresent, onclick: () => void signOff(payload) }, "Sign off");
    return [
      backLink(screen),
      h("div", { class: "review-title" }, h("h2", null, all.length ? `Review ${plural(all.length, "change")}` : "Review"), sign),
      h(
        "div",
        { class: "review" },
        h("p", { class: "review-count" }, payload.review.lockPresent ? `${plural(all.length, "change")} in this repository ${all.length === 1 ? "awaits" : "await"} sign-off${entry ? `; ${mine} in this spec` : ""}.` : "No spec/lock.json yet: the first sign-off creates it."),
        findings,
        h("div", { class: "review-terminal" }, h("p", { class: "muted small" }, "In a terminal:"), commandLine(inRepo(payload.repo, "agentctl review")))
      )
    ];
  }
  function carryOut(root, screen, action) {
    if (action === "signoff") {
      const sign = root.querySelector('[data-focus="sign-off"]');
      if (!sign || sign.disabled) return;
      sign.click();
      const cancels = document.body.querySelectorAll(".dialog footer .secondary-button");
      cancels[cancels.length - 1]?.focus();
    } else if (action === "edit") {
      const rule = screen.params.get("rule");
      if (rule) byData(root, "rule", rule)?.querySelector(".rule-edit")?.click();
    }
  }
  function afterMount(root, screen) {
    window.setTimeout(() => {
      if (!root.isConnected) return;
      visit.landed = screen.address;
      if (visit.picked === screen.address) visit.picked = void 0;
      root.querySelector("[data-scroll-start]")?.scrollIntoView({ block: "start" });
      const action = screen.params.get("do");
      if ((action === "edit" || action === "signoff") && visit.acted !== screen.address) {
        visit.acted = screen.address;
        rewriteAddress((query) => query.delete("do"));
        carryOut(root, screen, action);
      }
    }, 0);
  }
  function listen(root, repo, repaint) {
    let mounting = true;
    window.setTimeout(() => {
      mounting = false;
    }, 0);
    const stop = onStatus((id, status) => {
      if (id !== repo) return;
      if (root.isConnected || mounting) repaint(status);
      else stop();
    });
  }
  var loading = () => h("div", { class: "loading" }, "Loading\u2026");
  async function specView(params) {
    watchAddress();
    const repo = store.repo;
    const written = window.location.hash;
    const [specs, asked] = await Promise.allSettled([loadSpecs(), loadStatus(repo)]);
    if (store.repo !== repo || specs.status === "fulfilled" && specs.value.repo.id !== repo) return loading();
    if (specs.status === "rejected") return h("div", { class: "view spec-screen" }, loadFailure("The specs of this repository did not load.", specs.reason, () => emit()));
    const payload = specs.value;
    let current = asked.status === "fulfilled" ? asked.value : void 0;
    const entries = entriesOf(payload, current);
    const named = entries.find((item) => item.file === params.get("spec")) ?? entries[0];
    const layout = layoutOf(params, named);
    const entry = layout === "review" && !params.has("spec") ? entries.find((item) => payload.review.findings.some((finding) => finding.specFile === item.file)) : named;
    const tab = layout ? void 0 : tabOf(params, entry, payload, current);
    if (window.location.hash === written) {
      if (tab && params.get("tab") !== tab) rewriteAddress((query) => query.set("tab", tab));
      if (layout === "review" && params.get("view") !== "review") rewriteAddress((query) => query.set("view", "review"));
    }
    const text2 = (name) => params.get(name) ?? void 0;
    const address = addressOf(repo, specHref({
      spec: entry?.file,
      view: layout,
      tab,
      proto: tab === "coverage" ? text2("proto") : void 0,
      rule: tab === "problems" || tab === "coverage" ? void 0 : text2("rule"),
      replay: tab === "rules" ? text2("replay") : void 0,
      try: tab === "rules" ? text2("try") : void 0
    }));
    const screen = { repo, payload, entry, params, status: () => current, address, arriving: visit.landed !== address };
    const failed = asked.status === "rejected" ? loadFailure(
      "The status of this repository did not load.",
      asked.reason,
      () => {
        forgetStatus(repo);
        emit();
      },
      asked.reason instanceof ApiError && asked.reason.status === 404 ? h("p", null, "Restart the console: ", h("code", null, "./bin/agent-atlas --open"), ".") : null
    ) : null;
    const root = h("div", { class: "view spec-screen" });
    const painted = [];
    if (layout) {
      mount(root, failed, layout === "review" || !entry ? reviewView(screen) : await editView(screen, entry, layout));
    } else {
      const panel = tab === "coverage" ? await coverageTab(screen) : tab === "problems" ? problemsTab(screen) : rulesTab(screen);
      const head = header(screen);
      const tabs = tabRow(screen, tab ?? "rules");
      painted.push(head, tabs);
      mount(root, failed, head.root, tabs.root, h("div", { id: "spec-panel", class: "spec-panel", role: "tabpanel", "aria-labelledby": `spec-tab-${tab}` }, panel));
    }
    if (store.repo !== repo) return loading();
    const repaint = (status) => {
      current = status;
      failed?.remove();
      for (const part of painted) part.paint();
      if (entry?.spec) paintRules(root, status, entry.file);
      paintCoverage(root, status, entry?.spec);
    };
    listen(root, repo, repaint);
    const latest = current && peekStatus(repo);
    if (latest && latest !== current) repaint(latest);
    afterMount(root, screen);
    return root;
  }

  // web/console/src/views/specs.ts
  var specsView = (params) => specView(fromLegacy(params));

  // web/console/src/views/blueprints.ts
  function agentPrompt(blueprint) {
    return [
      `Create a new ${blueprint.name.toLowerCase()} with CI Agent Sync.`,
      `1. Run \`agentctl new ${blueprint.id} <dir> --apply\`, then \`npm install\` and \`npm test\` in <dir>.`,
      "2. Run `agentctl skills link --repo <dir> --apply` and read AGENTS.md there.",
      "3. Follow the loop: change spec/**/*.md first, run `agentctl spec check --repo .`, do what its `next:` line says.",
      "4. Stop before sign-off and ask me to review: never run `agentctl spec accept` yourself.",
      `Load these skills: ${blueprint.skills.join(", ")}.`
    ].join("\n");
  }
  async function scaffoldFlow(blueprint) {
    const input = h("input", { type: "text", placeholder: "my-notes", "aria-label": "New folder name", autocomplete: "off" });
    const preview = h("div", { class: "muted small" }, `New folder under ${store.workspaceRoot || "the workspace"}`);
    input.addEventListener("input", async () => {
      const name = input.value.trim();
      if (!name) return;
      try {
        const plan2 = await api.scaffoldPlan(blueprint.id, name);
        preview.textContent = `${plan2.target}: ${plan2.files.length} files`;
      } catch (error) {
        preview.textContent = error instanceof Error ? error.message : String(error);
      }
    });
    const ok = await confirmDialog(`New ${blueprint.name}`, h("div", null, h("p", null, "Copies the blueprint into a new, empty folder in your workspace and replaces its name. Nothing is installed or run."), input, preview), "Create project");
    if (!ok || !input.value.trim()) return;
    try {
      const result = await track(`Scaffold ${blueprint.id}`, () => api.scaffold(blueprint.id, input.value.trim()));
      toast(result.message, "ok");
      const steps = result.next_steps.join("\n");
      await confirmDialog("Project created", h("div", null, h("p", null, `${result.files.length} files in `, h("code", null, result.target), ". Next, in a terminal:"), commandBlock(steps, "Next steps")), "Done");
      const repos = await api.repos();
      store.repos = repos.repos;
      emit();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  }
  function card(blueprint) {
    const promptButton = h("button", { class: "secondary-button", type: "button", onclick: () => copy(agentPrompt(blueprint), promptButton) }, "Copy agent prompt");
    return h(
      "article",
      { class: "blueprint" },
      h("header", null, h("h2", null, blueprint.name), pill("privacy-first", "ok")),
      h("p", null, prose(blueprint.summary)),
      h("p", { class: "privacy" }, h("strong", null, "Privacy. "), prose(blueprint.privacy)),
      h("dl", { class: "stack" }, Object.entries(blueprint.stack).map(([key, value]) => [h("dt", null, key), h("dd", null, value)])),
      h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), blueprint.skills.map((id) => h("a", { class: "chip", href: `#/skills?skill=${id}` }, id))),
      h("div", { class: "chip-row" }, h("span", { class: "label" }, "Pipeline"), blueprint.pipeline.map((phase) => h("a", { class: "chip", href: `#/pipeline?phase=${phase}` }, phase))),
      commandLine(`./bin/${blueprint.command.replace("<dir>", "../my-app")}`),
      h("footer", null, h("button", { class: "primary-button", type: "button", onclick: () => void scaffoldFlow(blueprint) }, "Create project"), promptButton)
    );
  }
  function blueprintsView() {
    const blueprints = store.catalog.blueprints;
    return h(
      "div",
      { class: "view" },
      h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Blueprints"), h("h1", null, "Start a privacy-first app"), h("p", { class: "lede" }, "Reviewed starting points with the spec, the core, a loopback-only shell, tests that cite each rule, and the skills an agent needs. Scaffolding writes a new folder and nothing else."))),
      blueprints.length ? h("div", { class: "blueprint-grid" }, blueprints.map(card)) : emptyState("No blueprints", "Add one to integrations/blueprints.yaml."),
      h("div", { class: "quiet-note" }, h("strong", null, "From a terminal: "), h("code", null, "./bin/agentctl new list"), " shows every blueprint; without ", h("code", null, "--apply"), " it only lists the files it would write.")
    );
  }

  // web/console/src/views/skills.ts
  var HARNESS_ORDER = ["claude", "codex", "opencode", "gemini", "copilot", "hermes", "openclaw", "pi", "vscode", "antigravity", "aider-desk", "chatgpt"];
  var harness = localStorage.getItem("ci-agent-sync.console.harness") || "claude";
  var plan;
  var HARDENING = ["bug-review", "make-it-secure", "make-it-faster", "make-it-better", "make-it-complete"];
  function installFor(skill) {
    return (skill.installs[harness] || "").replace("{commit}", "<reviewed-commit-sha>");
  }
  function skillCard(skill, focused) {
    const step = installFor(skill);
    return h(
      "article",
      { class: `skill${focused ? " highlight" : ""}`, id: `skill-${skill.id}` },
      h("header", null, h("h3", null, skill.name), HARDENING.includes(skill.id) ? pill(`hardening ${HARDENING.indexOf(skill.id) + 1}/5`, "accent") : null),
      h("p", null, prose(skill.purpose)),
      skill.load_when ? h("p", { class: "muted small clamp", title: skill.load_when }, h("span", { class: "label" }, "Load when "), prose(skill.load_when)) : null,
      h("p", { class: "muted small mono" }, `${skill.path} \xB7 ${skill.lines} lines`),
      step ? commandLine(step) : h("p", { class: "muted small" }, `No reviewed install step for ${harness}.`)
    );
  }
  async function linkPanel() {
    const repo = currentRepo();
    const agents = /* @__PURE__ */ new Set(["claude", "codex"]);
    let guardrails = false;
    const out = h("div", { class: "link-plan" });
    const render2 = (result) => {
      out.replaceChildren(
        h("ul", { class: "op-list" }, result.ops.map((op) => h("li", null, pill(op.status, op.status === "present" ? "ok" : op.status === "create" || op.status === "upgrade" ? "info" : op.status === "kept" ? "warn" : "muted"), h("code", null, op.path), h("small", null, op.detail))))
      );
    };
    const refresh = async () => {
      try {
        render2(await api.linkPlan(store.repo, [...agents], guardrails));
      } catch (error) {
        out.textContent = error instanceof Error ? error.message : String(error);
      }
    };
    const box = (agent) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: agents.has(agent), onchange: (event) => {
      event.target.checked ? agents.add(agent) : agents.delete(agent);
      void refresh();
    } }), agent);
    const apply = h("button", {
      class: "primary-button",
      type: "button",
      onclick: async () => {
        const ok = await confirmDialog("Link skills into this repository?", h("p", null, "Creates symlinks from ", h("strong", null, repo?.name ?? "the repository"), " to this store's skills, a CLAUDE.md that imports AGENTS.md, and a managed .gitignore block, recorded in .agent-configs/managed.json. Existing files and folders, and files you edited, are never replaced."), "Link skills");
        if (!ok) return;
        try {
          const result = await track("Link skills", () => api.link(store.repo, [...agents], guardrails), (value) => `${value.ops.filter((op) => op.status === "create" || op.status === "upgrade").length} change(s) for ${value.agents.join(", ")}`);
          render2(result);
          toast("Skills linked", "ok");
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
      }
    }, "Link skills");
    await refresh();
    return h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Project links"), h("h2", null, `One reviewed copy for every agent in ${repo?.name ?? "this repository"}`)),
      h("p", { class: "muted" }, "Symlinks the first-party skills into each harness's project folder, so Claude Code, Codex and the rest read the same files from this store. The plan below changes nothing until you link."),
      h("div", { class: "row wrap" }, ["claude", "codex", "gemini", "opencode", "cursor"].map(box), h("label", { class: "check" }, h("input", { type: "checkbox", onchange: (event) => {
        guardrails = event.target.checked;
        void refresh();
      } }), "Claude guardrails"), apply),
      out,
      commandLine(`./bin/agentctl skills link --repo ${repo?.display ?? "."}`)
    );
  }
  async function presenceMatrix() {
    plan ?? (plan = (await api.skillsPlan()).rows);
    const skills = [...new Set(plan.map((row) => row.skill))];
    const harnesses = HARNESS_ORDER.filter((id) => plan.some((row) => row.harness === id));
    return h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "On this machine"), h("h2", null, "Default skills and packs by harness")),
      h("div", { class: "table-wrap" }, h("table", { class: "table matrix" }, h("thead", null, h("tr", null, h("th", null, "Skill"), harnesses.map((id) => h("th", null, id)))), h("tbody", null, skills.map((skill) => h("tr", null, h("td", null, skill), harnesses.map((id) => {
        const row = plan.find((item) => item.skill === skill && item.harness === id);
        return h("td", { title: row?.action || row?.status }, row ? pill(row.status.replace("_", " "), statusTone(row.status === "manual_check" ? "info" : row.status)) : "");
      })))))),
      h("p", { class: "muted small" }, "Read-only: the plan never installs. Hover a cell for the reviewed install step.")
    );
  }
  async function skillsView(params) {
    const catalog = store.catalog;
    const focus = params.get("skill");
    const select = h("select", { "aria-label": "Harness", onchange: (event) => {
      harness = event.target.value;
      localStorage.setItem("ci-agent-sync.console.harness", harness);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    } }, HARNESS_ORDER.map((id) => h("option", { value: id, selected: id === harness }, id)));
    if (focus) queueMicrotask(() => document.getElementById(`skill-${focus}`)?.scrollIntoView({ block: "center" }));
    const [links, matrix] = await Promise.all([linkPanel(), presenceMatrix()]);
    return h(
      "div",
      { class: "view" },
      h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Skills"), h("h1", null, `${catalog.skills.first_party.length} first-party skills`), h("p", { class: "lede" }, "Open Agent Skills that every harness reads. Installs stay audit-first: read the SKILL.md, pin the commit you reviewed, then install or link.")), h("div", { class: "head-actions" }, h("label", { class: "inline-select" }, "Install for ", select))),
      h("div", { class: "skill-grid" }, catalog.skills.first_party.map((skill) => skillCard(skill, focus === skill.id))),
      links,
      matrix,
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Upstream"), h("h2", null, "Default skills and reviewed packs")),
        h("ul", { class: "plain" }, catalog.skills.defaults.map((skill) => h("li", null, h("strong", null, skill.id), ` \xB7 ${skill.repository} @ ${skill.pinned_commit.slice(0, 10)} \xB7 ${skill.license}`, h("small", null, skill.purpose))), catalog.skills.packs.map((pack) => h("li", null, h("strong", null, pack.id), ` \xB7 ${pack.included} included, ${pack.excluded} excluded \xB7 ${pack.repository} @ ${pack.pinned_commit.slice(0, 10)}`, h("small", null, pack.purpose))))
      )
    );
  }

  // web/console/src/views/toolchains.ts
  var probe;
  var probing = false;
  var RING_NOTES = {
    adopt: "Use by default",
    trial: "Use on real work, with the pins",
    assess: "Read about it, try it aside",
    hold: "Do not start new work with it"
  };
  function toolchainsView() {
    const catalog = store.catalog;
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
      }
    }, probing ? "Probing\u2026" : probe ? "Probe again" : "Probe this machine");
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
                h("td", { class: "mono" }, tool.version || "\u2014"),
                h("td", null, check ? [pill(check.status === "ok" ? check.version ?? "ok" : check.status, statusTone(check.status === "not-installed" ? "missing" : check.status)), h("small", null, check.detail)] : h("span", { class: "muted small" }, "not probed")),
                h("td", null, h("p", { class: "small" }, prose(tool.purpose)), tool.traps ? h("small", { class: "muted" }, `${tool.traps} known trap${tool.traps === 1 ? "" : "s"} in toolchains.yaml`) : null)
              );
            })
          )
        )
      ),
      commandLine("./bin/agentctl spec toolchains")
    );
  }

  // web/console/src/views/agents.ts
  function agentsView() {
    const catalog = store.catalog;
    const serverRisk = /* @__PURE__ */ new Map();
    for (const bundle of catalog.bundles) for (const server of bundle.servers) if (bundle.high_risk) serverRisk.set(server, true);
    return h(
      "div",
      { class: "view" },
      h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Harnesses & MCP"), h("h1", null, "One policy, every agent"), h("p", { class: "lede" }, "Provider routes, MCP bundles and skills travel between harnesses. Sessions, OAuth state and device identity stay in each app; credential values stay in 1Password."))),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Harnesses"), h("h2", null, `${catalog.harnesses.length} agent harnesses`)),
        h("div", { class: "card-grid" }, catalog.harnesses.map((harness2) => h("article", { class: "mini-card" }, h("h3", null, harness2.name), harness2.command ? h("code", null, harness2.command) : null, h("div", { class: "chip-row" }, harness2.capabilities.slice(0, 6).map((capability) => h("span", { class: "chip static" }, capability))))))
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Capability bundles"), h("h2", null, "What a profile can enable")),
        h("div", { class: "card-grid" }, catalog.bundles.map((bundle) => h("article", { class: `mini-card${bundle.high_risk ? " risk" : ""}` }, h("header", null, h("h3", null, bundle.name), bundle.high_risk ? pill("high risk", "error") : pill("reviewed", "ok")), h("p", { class: "small" }, prose(bundle.description ?? "")), h("div", { class: "chip-row" }, bundle.servers.map((server) => h("span", { class: "chip static" }, server))))))
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "MCP registry"), h("h2", null, `${catalog.mcp_servers.length} reviewed servers, off until enabled`)),
        h("div", { class: "table-wrap" }, h("table", { class: "table" }, h("thead", null, h("tr", null, ["Server", "Transport", "State", "Capability", "Clients"].map((label) => h("th", null, label)))), h("tbody", null, catalog.mcp_servers.map((server) => h("tr", null, h("td", null, h("strong", null, server.name), serverRisk.get(server.id) ? pill("high risk", "error") : null, h("small", null, server.owner)), h("td", { class: "mono" }, server.transport), h("td", null, pill(server.state.replaceAll("_", " "), server.state === "opt_in" ? "info" : "muted")), h("td", null, server.capability || "\u2014"), h("td", { class: "small" }, server.clients.join(", ")))))))
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Providers"), h("h2", null, "Model and companion routes")),
        h("div", { class: "table-wrap" }, h("table", { class: "table" }, h("thead", null, h("tr", null, ["Provider", "Class", "Credential reference", "Primary clients"].map((label) => h("th", null, label)))), h("tbody", null, catalog.providers.map((provider) => h("tr", null, h("td", null, h("strong", null, provider.name)), h("td", null, pill(provider.class, provider.class === "companion" ? "accent" : "muted")), h("td", { class: "mono small" }, provider.env || provider.endpoint_env || "\u2014"), h("td", { class: "small" }, provider.clients.join(", "))))))),
        h("p", { class: "muted small" }, "Only environment variable names are shown; values never reach the browser.")
      )
    );
  }

  // web/console/src/views/workflows.ts
  var WRITES = {
    false: ["read-only", "ok"],
    false_until_confirmed: ["writes after confirmation", "warn"],
    true: ["writes, ledger required", "error"]
  };
  function workflowsView() {
    const catalog = store.catalog;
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
            pack.command ? commandLine(pack.command) : null
          );
        })
      )
    );
  }

  // web/console/src/views/operate.ts
  var results = /* @__PURE__ */ new Map();
  var busy = /* @__PURE__ */ new Set();
  function summarize(data) {
    if (!data || typeof data !== "object") return "";
    const record = data;
    const summary2 = record.summary;
    if (summary2) return Object.entries(summary2).map(([key, value]) => `${value} ${key}`).join(" \xB7 ");
    const checks = record.checks;
    if (Array.isArray(checks)) return `${checks.length} checks`;
    const records = record.records;
    if (Array.isArray(records)) return `${records.length} files in the plan`;
    return "";
  }
  function checkCard(kind, title, body, command) {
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
        }
      }, busy.has(kind) ? "Running\u2026" : "Run"), commandLine(command))
    );
  }
  function actionCard(kind, title, body, confirmText) {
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
          if (!await confirmDialog(title, h("p", null, confirmText), title)) return;
          try {
            const value = await track(title, () => kind === "render" ? api.render() : api.backup());
            results.set(kind, value);
            toast(value.message ?? "Done", "ok");
          } catch (error) {
            results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
          }
          emit();
        }
      }, title))
    );
  }
  function operateView() {
    return h(
      "div",
      { class: "view" },
      h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Operate"), h("h1", null, "Keep the machine and the fleet honest"), h("p", { class: "lede" }, "Read-only checks report evidence. The two local actions write only under the ignored local/ folder, and only after you confirm."))),
      h(
        "div",
        { class: "op-grid" },
        actionCard("render", "Generate portable config", "Renders every harness's portable artifacts under local/rendered/. Native app state is not touched.", "Writes portable artifacts under local/rendered/ in this store. No harness configuration or credential is changed."),
        actionCard("backup", "Create redacted backup", "Snapshots the agent configs found on this machine under local/backups/, with credential values redacted.", "Copies the agent configs on this machine into local/backups/, redacting credential values. Sessions, OAuth stores and databases are skipped."),
        checkCard("backup-plan", "Preview backup", "Lists the files a backup would include, and skips missing ones.", "./bin/agentctl backup --dry-run"),
        checkCard("doctor", "Doctor", "Commands, configs, endpoints and the credential backend on this machine.", "./bin/agentctl doctor --json"),
        checkCard("fleet", "Fleet smoke", "Tailscale and Hub liveness for the named targets.", "./bin/agentctl fleet smoke --json"),
        checkCard("marketplace", "Marketplace audit", "Release tags, Hub and Memory wiring, and image pins.", "./bin/agentctl marketplace audit --strict")
      ),
      h("div", { class: "quiet-note" }, h("strong", null, "Not here on purpose. "), "Sync, credential import, fleet changes and deploys stay in the terminal, where each one shows its plan and asks before it writes.", commandLine("./bin/agentctl sync"))
    );
  }

  // web/console/src/views/worktrees.ts
  var STATES2 = {
    main: { label: "main checkout", tone: "muted", hint: "The repository itself; it needs no record." },
    registered: { label: "registered", tone: "ok", hint: "" },
    unregistered: { label: "unregistered", tone: "warn", hint: "Nobody recorded who made it or why." },
    missing: { label: "missing", tone: "error", hint: "Its folder is gone." },
    orphaned: { label: "not a worktree", tone: "warn", hint: "Git no longer lists this folder as a worktree." }
  };
  function shellWord(text2) {
    if (/^[A-Za-z0-9._/~@+-]*$/u.test(text2)) return text2;
    return `'${text2.replaceAll("'", "'\\''")}'`;
  }
  function shellPath2(display) {
    if (display.startsWith("~/") && !/^[A-Za-z0-9._/~@+-]*$/u.test(display)) return `~/${shellWord(display.slice(2))}`;
    return shellWord(display);
  }
  function age(iso) {
    const ms = Date.now() - Date.parse(iso);
    if (!iso || !Number.isFinite(ms)) return "\u2014";
    const minutes = Math.floor(Math.max(0, ms) / 6e4);
    if (minutes < 1) return "<1 min";
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
  }
  function fix(row, repo, repoFlag) {
    if (row.state === "unregistered") {
      const path = row.where ?? `<path to ${row.name}>`;
      return `./bin/agentctl worktrees record ${shellWord(path)}${repoFlag} --agent <who> --why "<what it is for>"`;
    }
    if (row.state === "missing") {
      const git = repo && !repo.self ? `git -C ${shellPath2(repo.display)} worktree prune` : "git worktree prune";
      return `${git} && ./bin/agentctl worktrees prune${repoFlag}`;
    }
    if (row.state === "orphaned") return `./bin/agentctl worktrees forget ${shellWord(row.where ?? `<path to ${row.name}>`)}${repoFlag}`;
    return void 0;
  }
  var COLUMNS = ["Worktree", "State", "Branch", "Agent", "Why", "Age"];
  function rowView(row, repo, repoFlag) {
    const state = STATES2[row.state];
    const command = fix(row, repo, repoFlag);
    const classes = [row.current ? "current" : "", command ? "has-fix" : ""].filter(Boolean).join(" ");
    const base = row.base ? `from ${row.base}${row.base_commit && !row.base_commit.startsWith(row.base) ? ` \xB7 ${row.base_commit}` : ""}` : "";
    const main = h(
      "tr",
      { class: classes },
      h("td", { class: "worktree-name" }, h("strong", null, row.name), row.current ? pill("picked", "info") : null, h("small", { class: "mono" }, row.where ?? "outside the repository's folder")),
      h("td", { class: "worktree-state" }, pill(state.label, state.tone), state.hint ? h("small", null, state.hint) : null),
      h("td", null, h("code", null, row.branch || "\u2014"), row.head ? h("small", { class: "mono" }, row.head) : null, base ? h("small", { class: "mono", title: "The ref the branch was made from, and its commit then" }, base) : null),
      h("td", null, row.agent || h("span", { class: "muted" }, "\u2014")),
      h("td", { class: "worktree-why" }, row.why ? h("p", null, row.why) : h("span", { class: "muted" }, "\u2014")),
      h("td", { class: "mono small", title: row.created_at ? new Date(row.created_at).toLocaleString() : void 0 }, row.created_at ? age(row.created_at) : "\u2014")
    );
    if (!command) return [main];
    return [main, h("tr", { class: ["worktree-fix", row.current ? "current" : ""].filter(Boolean).join(" ") }, h("td", { colspan: String(COLUMNS.length) }, commandLine(command)))];
  }
  async function worktreesView() {
    const repo = currentRepo();
    const name = repo?.name ?? "this repository";
    const head = h(
      "header",
      { class: "view-head" },
      h("div", null, h("span", { class: "kicker" }, "Operate"), h("h1", null, "Worktrees"), h("p", { class: "lede" }, "Every worktree of ", h("strong", null, name), ", with the agent that made it and why. Agents record their worktrees with ", h("code", null, "agentctl worktrees add"), "; this view only reads."))
    );
    let payload;
    try {
      payload = await api.worktrees(store.repo);
    } catch (error) {
      return h("div", { class: "view" }, head, emptyState("The worktrees could not be listed", error instanceof Error ? error.message : String(error)));
    }
    const repoFlag = repo && !repo.self ? ` --repo ${shellPath2(repo.display)}` : "";
    const folder = repo?.self ? "CI-Agent-Sync" : repo?.name ?? "repo";
    const add = `./bin/agentctl worktrees add ../${folder}-<task>${repoFlag} --branch <owner>/<task> --agent claude-code --why "<what it is for, in one line>"`;
    const summary2 = payload.summary;
    return h(
      "div",
      { class: "view" },
      head,
      h(
        "div",
        { class: "signal-row" },
        pill(`${summary2.registered} registered`, summary2.registered ? "ok" : "muted"),
        pill(`${summary2.unregistered} unregistered`, summary2.unregistered ? "warn" : "muted"),
        pill(`${summary2.missing} missing`, summary2.missing ? "error" : "muted"),
        summary2.orphaned ? pill(`${summary2.orphaned} not worktrees any more`, "warn") : null,
        payload.registry.present ? null : pill("No registry yet", "muted", "Nothing has been recorded for this repository"),
        payload.registry.problem ? pill("Registry unreadable", "error", payload.registry.problem) : null,
        payload.registry.ignored ? pill(`${payload.registry.ignored} unreadable ${payload.registry.ignored === 1 ? "entry" : "entries"} kept`, "warn", "Entries without an absolute path stay in the registry file as written; fix them there to list them") : null
      ),
      payload.worktrees.length ? h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table worktrees" },
          h("thead", null, h("tr", null, COLUMNS.map((label) => h("th", null, label)))),
          h("tbody", null, payload.worktrees.flatMap((row) => rowView(row, repo, repoFlag)))
        )
      ) : emptyState("No worktrees", "Git lists no worktree for this repository."),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "New worktree"), h("h2", null, "One task, one worktree, one branch")),
        h("p", { class: "muted small" }, "Makes the worktree on a new branch with git worktree add, then records who made it and why. A relative path is taken from the repository's folder. Pass --base to branch from something other than HEAD."),
        commandBlock(add, "Make and record a worktree")
      ),
      h(
        "div",
        { class: "quiet-note" },
        h("strong", null, "Where the record lives. "),
        "In the repository's git folder (",
        h("code", null, ".git/ci-agent-sync/worktrees.json"),
        "), shared by all of its worktrees and never committed. ",
        h("code", null, "forget"),
        " and ",
        h("code", null, "prune"),
        " change only that file; no worktree or branch is ever deleted.",
        commandLine(`./bin/agentctl worktrees list${repoFlag}`)
      )
    );
  }

  // web/console/src/live-link.ts
  var STREAM_EVENTS = ["check.started", "check.finished", "ready"];
  var STATES3 = ["connecting", "live", "offline"];
  var MAX_RUNNING = 80;
  function asMessage(value) {
    if (!value || typeof value !== "object") return void 0;
    const item = value;
    if (item.kind === "hello" || item.kind === "retry") return { kind: item.kind };
    if (item.kind === "state" && STATES3.includes(item.state)) return { kind: "state", state: item.state };
    if (item.kind === "event" && STREAM_EVENTS.includes(item.type)) return { kind: "event", type: item.type, data: item.data };
    return void 0;
  }
  function runOf(data) {
    const run = data && typeof data === "object" ? data.run : void 0;
    return typeof run === "string" ? run : void 0;
  }
  var LiveLink = class {
    constructor(options) {
      __publicField(this, "role", "follower");
      __publicField(this, "state", "connecting");
      __publicField(this, "options");
      __publicField(this, "minDelay");
      __publicField(this, "maxDelay");
      __publicField(this, "delay");
      __publicField(this, "stream");
      // Bumped whenever a stream is dropped, so a late report from it is ignored.
      __publicField(this, "generation", 0);
      __publicField(this, "retry");
      __publicField(this, "release");
      // As the leader: the started event of each run still going, for tabs that open later.
      __publicField(this, "running", /* @__PURE__ */ new Map());
      // As the leader: the stream has sent `ready`, so `running` matches the server.
      __publicField(this, "synced", false);
      __publicField(this, "hidden", false);
      __publicField(this, "stopped", false);
      this.options = options;
      this.minDelay = options.minDelayMs ?? 1e3;
      this.maxDelay = options.maxDelayMs ?? 3e4;
      this.delay = this.minDelay;
    }
    start() {
      const { channel, lock } = this.options;
      if (!channel || !lock) {
        this.alone();
        return;
      }
      channel.listen((value) => this.receive(value));
      const hold = () => new Promise((letGo) => {
        if (this.stopped || this.role === "alone") {
          letGo();
          return;
        }
        this.release = letGo;
        this.role = "leader";
        this.connect();
      });
      let asked;
      try {
        asked = lock(hold);
      } catch (error) {
        asked = Promise.reject(error);
      }
      asked.catch(() => {
        if (!this.stopped && this.role === "follower") this.alone();
      });
      channel.post({ kind: "hello" });
    }
    /** The network or the tab is back: try again now. A follower asks the tab that streams. */
    retryNow() {
      if (this.stopped) return;
      if (this.role === "follower") {
        this.options.channel?.post({ kind: "retry" });
        return;
      }
      if (this.state !== "offline" || this.hidden) return;
      this.delay = this.minDelay;
      this.connect();
    }
    /**
     * A tab that streams alone lets go of its connection while hidden and opens it again when
     * shown. The leader keeps its stream: the other tabs depend on it.
     */
    setHidden(hidden) {
      if (this.stopped || this.role !== "alone" || hidden === this.hidden) return;
      this.hidden = hidden;
      if (hidden) {
        this.drop();
        this.setState("offline");
        return;
      }
      this.delay = this.minDelay;
      this.connect();
    }
    /** Close the stream, let go of the lock and leave the channel, for good. */
    stop() {
      if (this.stopped) return;
      this.stopped = true;
      this.drop();
      this.release?.();
      this.release = void 0;
      this.options.channel?.close();
    }
    alone() {
      this.role = "alone";
      this.connect();
    }
    connect() {
      this.drop();
      this.setState("connecting");
      const generation = this.generation;
      const current = () => generation === this.generation && !this.stopped;
      this.stream = this.options.connect({
        open: () => {
          if (!current()) return;
          this.delay = this.minDelay;
          this.setState("live");
        },
        error: () => {
          if (!current()) return;
          this.drop();
          this.setState("offline");
          const wait = this.delay + Math.floor((this.options.random ?? Math.random)() * 500);
          this.delay = Math.min(this.delay * 2, this.maxDelay);
          this.retry = setTimeout(() => {
            this.retry = void 0;
            if (!this.stopped) this.connect();
          }, wait);
        },
        event: (type, data) => {
          if (current()) this.deliver(type, data);
        }
      });
    }
    drop() {
      this.generation += 1;
      if (this.retry !== void 0) clearTimeout(this.retry);
      this.retry = void 0;
      this.stream?.close();
      this.stream = void 0;
      this.synced = false;
    }
    deliver(type, data) {
      if (this.role === "leader") {
        this.track(type, data);
        this.options.channel?.post({ kind: "event", type, data });
      }
      this.options.onEvent(type, data);
    }
    track(type, data) {
      const run = runOf(data);
      if (type === "check.started" && run) {
        this.running.set(run, data);
        if (this.running.size > MAX_RUNNING) this.running.delete(this.running.keys().next().value);
      } else if (type === "check.finished" && run) {
        this.running.delete(run);
      } else if (type === "ready") {
        const listed = data && typeof data === "object" ? data.open : void 0;
        const open2 = new Set(Array.isArray(listed) ? listed.map(String) : []);
        for (const id of [...this.running.keys()]) if (!open2.has(id)) this.running.delete(id);
        this.synced = true;
      }
    }
    receive(value) {
      const message3 = asMessage(value);
      if (!message3 || this.stopped) return;
      if (this.role === "leader") {
        if (message3.kind === "hello") this.greet();
        else if (message3.kind === "retry") this.retryNow();
        return;
      }
      if (this.role !== "follower") return;
      if (message3.kind === "state") this.setState(message3.state);
      else if (message3.kind === "event") this.options.onEvent(message3.type, message3.data);
    }
    /**
     * A tab opened: tell it whether the stream is live and which runs are going. Until the
     * stream's own `ready` arrives the leader does not know the runs yet, and says nothing about
     * them: that `ready` reaches every tab anyway.
     */
    greet() {
      const channel = this.options.channel;
      if (!channel) return;
      channel.post({ kind: "state", state: this.state });
      if (!this.synced) return;
      for (const data of this.running.values()) channel.post({ kind: "event", type: "check.started", data });
      channel.post({ kind: "event", type: "ready", data: { open: [...this.running.keys()] } });
    }
    setState(state) {
      if (this.state === state) return;
      this.state = state;
      this.options.onState(state);
      if (this.role === "leader") this.options.channel?.post({ kind: "state", state });
    }
  };

  // web/console/src/live.ts
  var live = { state: "connecting" };
  var EVENTS_URL = "/api/console/events";
  var SHARE_NAME = "ci-agent-sync.console.live";
  var remote = /* @__PURE__ */ new Map();
  var repaintChip;
  function setState(state) {
    if (live.state === state) return;
    live.state = state;
    repaintChip?.();
  }
  function repoName(id) {
    return store.repos.find((repo) => repo.id === id)?.name ?? id;
  }
  function where(event) {
    return event.source === "console" ? "another console tab" : "a terminal";
  }
  function headline2(event) {
    const stages = event.stages ?? [];
    if (event.status === "stopped") return "stopped before it finished";
    if (stages.length === 0) {
      if (event.source === "console") return "it could not run";
      return event.status === "ok" ? "registry checks passed" : "a registry check failed";
    }
    const count = (status) => stages.filter((stage) => stage.status === status).length;
    const skipped = stages.filter((stage) => !["ok", "warn", "error"].includes(stage.status)).length;
    return count("error") ? `${count("error")} failing` : count("warn") ? `${count("warn")} to review` : skipped ? `No failures \xB7 ${skipped} skipped` : "All green";
  }
  function scope(repos) {
    const route = window.location.hash.replace(/^#\/?/u, "").split("?")[0] || "overview";
    return repos.includes(store.repo) && (route === "overview" || route === "pipeline") ? "view" : "chrome";
  }
  function started(event) {
    if (event.tab === TAB_ID || remote.has(event.run)) return;
    const job = addJob(`10-stage check in ${where(event)}`, event.repo, event.at);
    remote.set(event.run, { repo: event.repo, job });
    store.running.add(event.repo);
    emit(scope([event.repo]));
  }
  function finished(event) {
    if (event.tab === TAB_ID) return;
    const known = remote.get(event.run);
    remote.delete(event.run);
    if (known) store.running.delete(event.repo);
    else if (event.status === "stopped") return;
    const job = known?.job ?? addJob(`10-stage check in ${where(event)}`, event.repo, event.at);
    const verdict = headline2(event);
    job.status = event.status === "ok" ? "ok" : event.status === "stopped" ? "warn" : "error";
    job.message = event.status === "stopped" ? "Stopped before it finished" : event.next?.action ?? verdict;
    job.finished = event.at;
    if (event.stages?.length) {
      saveRun(event.repo, { kind: "spec-check", status: event.status ?? "error", repo: event.repo, duration_ms: event.duration_ms ?? 0, stages: event.stages, next: event.next, at: event.at });
    }
    toast(
      event.status === "stopped" ? `Check stopped in ${where(event)} before it finished: ${repoName(event.repo)}` : `Check finished in ${where(event)}: ${repoName(event.repo)} - ${verdict}`,
      event.status === "ok" ? "ok" : event.status === "stopped" ? "warn" : "error"
    );
    emit(scope([event.repo]));
  }
  function ready(open2) {
    const still = new Set(open2);
    const ended = [];
    for (const [run, item] of remote) {
      if (still.has(run)) continue;
      remote.delete(run);
      store.running.delete(item.repo);
      item.job.status = "warn";
      item.job.message = "Ended while this tab was offline; run the check again to see the outcome.";
      item.job.finished = (/* @__PURE__ */ new Date()).toISOString();
      ended.push(item.repo);
    }
    if (ended.length) emit(scope(ended));
  }
  function parse(message3) {
    try {
      return JSON.parse(String(message3.data));
    } catch {
      return void 0;
    }
  }
  function isCheckEvent(value) {
    return Boolean(value) && typeof value.run === "string" && typeof value.repo === "string" && typeof value.at === "string";
  }
  function dispatch(type, data) {
    if (type === "ready") {
      const open2 = data?.open;
      ready(Array.isArray(open2) ? open2.map(String) : []);
    } else if (isCheckEvent(data)) {
      if (type === "check.started") started(data);
      else finished(data);
    }
  }
  function openStream(handlers) {
    const source = new EventSource(EVENTS_URL);
    source.onopen = () => handlers.open();
    source.onerror = () => handlers.error();
    for (const type of STREAM_EVENTS) source.addEventListener(type, (message3) => handlers.event(type, parse(message3)));
    return { close: () => source.close() };
  }
  function sharing() {
    if (typeof BroadcastChannel === "undefined" || typeof navigator === "undefined" || !navigator.locks) return void 0;
    const tabs = new BroadcastChannel(SHARE_NAME);
    return {
      channel: {
        post: (message3) => tabs.postMessage(message3),
        listen: (receive) => {
          tabs.onmessage = (message3) => receive(message3.data);
        },
        close: () => tabs.close()
      },
      lock: (hold) => navigator.locks.request(SHARE_NAME, hold)
    };
  }
  var link;
  function begin() {
    link?.stop();
    link = new LiveLink({ connect: openStream, ...sharing(), onState: setState, onEvent: dispatch });
    link.start();
    link.setHidden(document.hidden);
  }
  function startLive() {
    if (typeof EventSource === "undefined") {
      setState("offline");
      return;
    }
    begin();
    window.addEventListener("online", () => link?.retryNow());
    document.addEventListener("visibilitychange", () => {
      link?.setHidden(document.hidden);
      if (!document.hidden) link?.retryNow();
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) begin();
    });
  }
  function liveChip(place) {
    const label = h("span");
    const chip = h("span", null, h("span", { class: "status-dot", "aria-hidden": "true" }), label);
    const paint = () => {
      const word = live.state === "live" ? "Live" : live.state === "connecting" ? "Connecting" : "Offline";
      const detail = live.state === "live" ? "Checks started in a terminal or another tab show up here as they run." : live.state === "connecting" ? "Connecting to the live check events." : "Live updates stopped; retrying with a growing delay.";
      chip.className = `local-chip live-${live.state}`;
      chip.title = `This console answers on 127.0.0.1 only. ${detail}`;
      label.textContent = `${place} \xB7 ${word}`;
    };
    paint();
    repaintChip = paint;
    return chip;
  }

  // web/console/src/main.ts
  var ROUTES = [
    { id: "overview", title: "Overview", group: "Build", hint: "The map: repo state, pipeline and counts", render: overviewView },
    { id: "pipeline", title: "Pipeline", group: "Build", hint: "Idea to ship, and the 10-stage check", render: pipelineView },
    { id: "specs", title: "Specs", group: "Build", hint: "Stories, rules, state graphs and sign-off", render: specsView },
    { id: "blueprints", title: "Blueprints", group: "Build", hint: "Privacy-first full-stack app templates", render: blueprintsView },
    { id: "toolchains", title: "Toolchains", group: "Verify", hint: "Pinned formal tools and what is installed", render: toolchainsView },
    { id: "skills", title: "Skills", group: "Agents", hint: "Skills for every harness, audit-first", render: skillsView },
    { id: "agents", title: "Harnesses & MCP", group: "Agents", hint: "Agents, providers, MCP servers and bundles", render: agentsView },
    { id: "workflows", title: "Workflows", group: "Agents", hint: "Workflow packs and their approval gates", render: workflowsView },
    { id: "operate", title: "Operate", group: "Operate", hint: "Render, back up and read-only checks", render: operateView },
    { id: "worktrees", title: "Worktrees", group: "Operate", hint: "Which agent made each worktree, and why", render: worktreesView }
  ];
  var THEME_KEY = "ci-agent-sync.console.theme";
  function parseHash() {
    const [path, query = ""] = window.location.hash.replace(/^#\/?/u, "").split("?");
    const route = ROUTES.find((item) => item.id === path) ?? ROUTES[0];
    return { route, params: new URLSearchParams(query) };
  }
  function navigate(id, params = {}) {
    const query = new URLSearchParams(params).toString();
    window.location.hash = `/${id}${query ? `?${query}` : ""}`;
  }
  function applyTheme(mode) {
    const dark = mode === "dark" || mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.theme = mode;
  }
  function themeButton() {
    const order = ["system", "light", "dark"];
    const label = (mode) => mode === "system" ? "System" : mode === "light" ? "Light" : "Dark";
    const button = h("button", { class: "ghost-button theme", type: "button", title: "Change theme" }, label(localStorage.getItem(THEME_KEY) || "system"));
    button.addEventListener("click", () => {
      const current = localStorage.getItem(THEME_KEY) || "system";
      const next = order[(order.indexOf(current) + 1) % order.length];
      localStorage.setItem(THEME_KEY, next);
      applyTheme(next);
      button.textContent = label(next);
    });
    return button;
  }
  function repoPicker() {
    const select = h("select", { id: "repo-picker", "aria-label": "Workspace repository" });
    const withSpecs = store.repos.filter((repo2) => repo2.self || repo2.specs || repo2.registry);
    const others = store.repos.filter((repo2) => !(repo2.self || repo2.specs || repo2.registry));
    const group = (label, repos) => {
      if (!repos.length) return null;
      const optgroup = h("optgroup", { label });
      for (const repo2 of repos) optgroup.appendChild(h("option", { value: repo2.id, selected: repo2.id === store.repo }, repo2.name));
      return optgroup;
    };
    const first = group("With specs", withSpecs);
    const second = group("Other checkouts", others);
    if (first) select.appendChild(first);
    if (second) select.appendChild(second);
    select.addEventListener("change", () => chooseRepo(select.value));
    const repo = currentRepo();
    return h(
      "div",
      { class: "repo-picker" },
      h("label", { for: "repo-picker", class: "kicker" }, "Workspace"),
      select,
      h("small", { title: repo?.display }, repo ? repo.display : store.workspaceRoot)
    );
  }
  function sidebarContent(active) {
    const groups = [...new Set(ROUTES.map((route) => route.group))];
    const runtime = store.runtime;
    return [
      h("a", { class: "brand", href: "#/overview" }, h("img", { src: "/assets/ci-common/logo-mark.svg", alt: "" }), h("span", null, "CI Agent Sync")),
      repoPicker(),
      h(
        "nav",
        { "aria-label": "Console" },
        groups.map(
          (group) => h(
            "div",
            { class: "nav-group" },
            h("span", { class: "kicker" }, group),
            ROUTES.filter((route) => route.group === group).map(
              (route) => h("a", { href: `#/${route.id}`, class: route.id === active.id ? "active" : "", "aria-current": route.id === active.id ? "page" : void 0 }, route.title)
            )
          )
        )
      ),
      h(
        "div",
        { class: "sidebar-foot" },
        h("button", { class: "palette-trigger", type: "button", onclick: () => openPalette() }, h("span", null, "Jump or copy a command"), h("kbd", null, navigator.platform.includes("Mac") ? "\u2318K" : "Ctrl K")),
        h(
          "div",
          { class: "foot-row" },
          liveChip(runtime?.desktop ? "Desktop" : "Loopback"),
          themeButton()
        ),
        h("div", { class: "foot-row" }, h("a", { class: "foot-link", href: "/setup" }, "Setup wizard"), runtime ? h("small", { class: "muted", title: `Node ${runtime.node} on ${runtime.platform}` }, `v${runtime.version}`) : null)
      )
    ];
  }
  function pipelinePill(run) {
    const catalog = store.catalog;
    const running = store.running.has(store.repo);
    const outcomes = catalog.stages.map((stage) => ({ stage, outcome: run?.stages.find((item) => item.stage === stage.id) }));
    const count = (status) => outcomes.filter(({ outcome }) => outcome?.status === status).length;
    const errors = count("error");
    const warns = count("warn");
    const skipped = outcomes.filter(({ outcome }) => outcome && !["ok", "warn", "error"].includes(outcome.status)).length;
    const headline3 = running ? "Running\u2026" : !run ? "Not run" : errors ? `${errors} failing` : warns ? `${warns} to review` : skipped ? `No failures \xB7 ${skipped} skipped` : "All green";
    const tone = running ? "info" : !run ? "muted" : errors ? "error" : warns ? "warn" : skipped ? "muted" : "ok";
    return h(
      "a",
      { class: `pipeline-pill tone-${tone}${running ? " running" : ""}`, href: "#/pipeline", "data-focus": "pipeline", "aria-label": `10-stage check: ${headline3}`, title: run ? `Last run ${new Date(run.at).toLocaleString()}` : "The 10-stage check has not run in this console" },
      h("span", { class: "dots", "aria-hidden": "true" }, outcomes.map(({ stage, outcome }) => h("span", { class: `dot tone-${outcome ? statusTone(outcome.status) : "muted"}`, title: `${stage.title}: ${outcome?.status ?? "not run"}` }))),
      h("span", { class: "headline" }, headline3)
    );
  }
  function topbarContent(route) {
    const repo = currentRepo();
    const specs = store.specs.get(store.repo);
    const review = specs?.review.findings.length ?? 0;
    const running = store.jobs.filter((job) => job.status === "running").length;
    return [
      h("div", { class: "crumbs" }, h("span", { class: "crumb-repo" }, repo?.name ?? "CI Agent Sync"), h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/"), h("span", null, route.title)),
      h(
        "div",
        { class: "topbar-actions" },
        store.catalog ? pipelinePill(store.runs[store.repo]) : null,
        specs?.specs.length ? h("a", { class: `chip-button${review ? " attention" : ""}`, href: "#/specs?lens=review", "data-focus": "review", "aria-label": review ? `Review: ${review} change(s) await sign-off` : "Review: everything is signed off" }, "Review", h("span", { class: "count", "aria-hidden": "true" }, String(review))) : null,
        h(
          "button",
          { class: `chip-button${store.drawer ? " active" : ""}`, type: "button", "data-focus": "activity", "aria-expanded": store.drawer ? "true" : "false", "aria-controls": "activity-drawer", onclick: () => toggleDrawer() },
          "Activity",
          running ? h("span", { class: "count live" }, String(running)) : store.jobs.length ? h("span", { class: "count" }, String(store.jobs.length)) : null
        ),
        store.catalog ? runButton() : null
      )
    ];
  }
  var CLAUDE_ALLOWED = "Read,Edit,Write,Glob,Grep,Bash(agentctl spec check:*),Bash(./bin/agentctl spec check:*),Bash(npm test:*)";
  var CLAUDE_DENIED = "Bash(agentctl spec accept:*),Bash(./bin/agentctl spec accept:*),Edit(gen/**),Edit(spec/lock.json),Edit(.spec-cache/**)";
  function shellQuote2(text2) {
    return `'${text2.replaceAll("'", "'\\''")}'`;
  }
  function shellPath3(display) {
    if (/^~?[A-Za-z0-9._/-]*$/u.test(display)) return display;
    if (display.startsWith("~/")) return `"$HOME"/${shellQuote2(display.slice(2))}`;
    return shellQuote2(display);
  }
  function syncPrompt(run) {
    const failing = run?.stages.filter((stage) => stage.status === "error" || stage.status === "warn") ?? [];
    const report = !run ? "2. Fix the first failing stage, then run the check again." : failing.length ? `2. The last check reported:
${failing.map((stage) => `   - ${stage.stage}: ${stage.status}, ${stage.reason}`).join("\n")}` : "2. The last check had no failing stage. Install whatever a skipped stage needs, then run it again.";
    return [
      "Bring the code and the literate specs of this repository back in line, using CI Agent Sync.",
      "1. Run `agentctl spec check --repo .` and read the `next:` line it prints.",
      report,
      run?.next ? `3. Start with: ${run.next.action}` : "3. Work through the stages in order: model, always, sometimes, replay, types, proof, tests, traces, explore, review.",
      "4. When behaviour changes, change spec/**/*.md first. Never edit gen/**, spec/lock.json or .spec-cache/**.",
      "5. Repeat until the check passes, then stop and ask me to review. Never run `agentctl spec accept` yourself."
    ].join("\n");
  }
  function claudeCommand(repo, prompt) {
    return `cd ${shellPath3(repo?.display ?? ".")} && claude -p ${shellQuote2(prompt)} --permission-mode acceptEdits --allowedTools "${CLAUDE_ALLOWED}" --disallowedTools "${CLAUDE_DENIED}"`;
  }
  function codexCommand(repo, prompt) {
    return `codex exec -C ${shellPath3(repo?.display ?? ".")} -s workspace-write ${shellQuote2(prompt)}`;
  }
  function clock(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  function jobItem(job) {
    const repo = store.repos.find((item) => item.id === job.repo)?.name ?? job.repo;
    const took = job.finished ? ` \xB7 ${((Date.parse(job.finished) - Date.parse(job.started)) / 1e3).toFixed(1)} s` : "";
    return h(
      "li",
      { class: `job status-${job.status}` },
      pill(job.status, job.status === "running" ? "info" : job.status),
      h("div", null, h("strong", null, job.kind), h("small", null, `${repo} \xB7 ${clock(job.started)}${took}`), h("p", null, prose(job.message)))
    );
  }
  function drawerContent() {
    const repo = currentRepo();
    const run = store.runs[store.repo];
    const prompt = syncPrompt(run);
    const promptButton = h("button", { class: "secondary-button", type: "button", "data-focus": "copy-prompt", onclick: () => copy(prompt, promptButton) }, "Copy sync prompt");
    return [
      h(
        "header",
        { class: "drawer-head" },
        h("div", null, h("span", { class: "kicker" }, "Activity"), h("h2", null, repo?.name ?? "This repository")),
        h("button", { class: "ghost-button", type: "button", "data-focus": "drawer-close", "aria-label": "Close activity", onclick: () => toggleDrawer(false) }, "Close")
      ),
      h(
        "section",
        { class: "drawer-section" },
        h("h3", null, "Next step"),
        run?.next ? h("p", { class: "next-action" }, prose(run.next.action)) : h("p", { class: "muted small" }, "Run the 10-stage check to get the next step for this repository."),
        h("div", { class: "row wrap" }, promptButton),
        h("p", { class: "muted small" }, "Hand the prompt to an agent with least privilege: edits and the check only, no sign-off. The console never starts an agent; run one in a terminal you can watch."),
        commandBlock(claudeCommand(repo, prompt), "Claude Code"),
        commandBlock(codexCommand(repo, prompt), "Codex")
      ),
      h(
        "section",
        { class: "drawer-section" },
        h("div", { class: "drawer-row" }, h("h3", null, "This session"), store.jobs.some((job) => job.status !== "running") ? h("button", { class: "link-button", type: "button", "data-focus": "clear", onclick: () => clearJobs() }, "Clear") : null),
        store.jobs.length ? h("ol", { class: "job-list" }, store.jobs.map(jobItem)) : h("p", { class: "muted small" }, "Checks, saves, links and new projects you start here are listed with their outcome.")
      )
    ];
  }
  var shell = {
    sidebar: h("aside", { class: "sidebar", tabindex: "-1" }),
    topbar: h("header", { class: "topbar", tabindex: "-1" }),
    content: h("main", { class: "content", id: "content", tabindex: "-1" }),
    drawer: h("aside", { class: "drawer", id: "activity-drawer", "aria-label": "Activity", tabindex: "-1" })
  };
  var sidebarShows = [];
  function renderChrome() {
    const { route } = parseHash();
    document.title = `${route.title} \xB7 CI Agent Sync`;
    const shows = [route.id, store.repo, store.repos, store.workspaceRoot, store.runtime];
    if (shows.some((value, index) => value !== sidebarShows[index])) {
      sidebarShows = shows;
      keepFocus(shell.sidebar, () => mount(shell.sidebar, ...sidebarContent(route)));
    }
    keepFocus(shell.topbar, () => mount(shell.topbar, ...topbarContent(route)));
    const drawerHadFocus = shell.drawer.contains(document.activeElement);
    shell.drawer.hidden = !store.drawer;
    document.body.classList.toggle("drawer-open", store.drawer);
    if (store.drawer) keepFocus(shell.drawer, () => mount(shell.drawer, ...drawerContent()));
    else {
      shell.drawer.replaceChildren();
      if (drawerHadFocus) shell.topbar.querySelector('[data-focus="activity"]')?.focus({ preventScroll: true });
    }
  }
  var renderToken = 0;
  var shownRoute = "";
  var shownHash;
  async function renderView() {
    const { route, params } = parseHash();
    const hash = window.location.hash;
    const content = shell.content;
    if (store.error) {
      mount(content, h("div", { class: "empty error" }, h("strong", null, "The control plane did not answer"), h("p", null, store.error), h("p", null, "Start it with ", h("code", null, "./bin/agent-atlas --open"), " and reload.")));
      return;
    }
    if (!store.catalog) {
      mount(content, h("div", { class: "loading" }, "Loading the agent map\u2026"));
      return;
    }
    const token = ++renderToken;
    let view;
    try {
      view = await route.render(params);
    } catch (error) {
      view = h("div", { class: "empty error" }, h("strong", null, `${route.title} could not load`), h("p", null, error instanceof Error ? error.message : String(error)));
    }
    if (token !== renderToken) return;
    if (shownRoute !== route.id) {
      mount(content, view);
      const first = shownRoute === "";
      shownRoute = route.id;
      window.scrollTo({ top: 0 });
      if (!first) content.focus({ preventScroll: true });
    } else {
      keepFocus(content, () => mount(content, view));
    }
    if (hash !== shownHash) content.querySelector("[data-scroll-target]")?.scrollIntoView({ block: "center" });
    shownHash = hash;
  }
  var pending2 = null;
  function schedule(scope2) {
    const waiting2 = pending2 !== null;
    pending2 = pending2 === "view" || scope2 === "view" ? "view" : "chrome";
    if (waiting2) return;
    queueMicrotask(() => {
      const due = pending2;
      pending2 = null;
      renderChrome();
      if (due === "view") void renderView();
    });
  }
  var app = document.getElementById("app");
  if (app) {
    mount(app, shell.sidebar, h("div", { class: "workspace" }, shell.topbar, shell.content), shell.drawer);
    applyTheme(localStorage.getItem(THEME_KEY) || "system");
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(localStorage.getItem(THEME_KEY) || "system"));
    window.addEventListener("hashchange", () => schedule("view"));
    window.addEventListener("keydown", (event) => {
      paletteKeys(event);
      if (event.key === "Escape" && store.drawer && !document.querySelector(".dialog-backdrop, .palette-backdrop")) toggleDrawer(false);
    });
    subscribe(schedule);
    schedule("view");
    startLive();
    boot().catch((error) => {
      store.error = error instanceof Error ? error.message : String(error);
      schedule("view");
    });
  }
})();
