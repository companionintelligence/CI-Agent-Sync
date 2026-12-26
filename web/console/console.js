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
        } else if (key === "style") {
          element.style.cssText = String(value);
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
  function shown(element) {
    return element.isConnected && !element.closest("[hidden]");
  }
  function holdPlace(root, active, fallback) {
    const key = focusKey(active);
    const peers = () => Array.from(root.querySelectorAll(active.tagName)).filter((item) => focusKey(item) === key && shown(item));
    const index = peers().indexOf(active);
    const around = [];
    for (let part = active.parentElement; part && part !== root; part = part.parentElement) around.push(part);
    return () => {
      const found = peers();
      const target = shown(active) ? active : found[Math.min(index, found.length - 1)];
      target?.focus({ preventScroll: true });
      if (target && document.activeElement === target) return;
      (around.find((part) => part.hasAttribute("tabindex") && shown(part)) ?? fallback)?.focus({ preventScroll: true });
    };
  }
  function keepFocus(container, redraw) {
    const active = document.activeElement;
    if (!active || active === container || !container.contains(active)) {
      redraw();
      return;
    }
    const giveBack = holdPlace(container, active, container);
    redraw();
    if (!shown(active)) giveBack();
  }
  function rememberFocus() {
    const active = document.activeElement;
    const content = document.getElementById("content");
    if (!active || active === document.body) return () => content?.focus({ preventScroll: true });
    return holdPlace(document.body, active, content);
  }
  function takeLanding(place) {
    const landing = place?.hasAttribute("data-landing") ? place : place?.querySelector("[data-landing]");
    if (!place || !landing || place.contains(document.activeElement) || document.querySelector(".dialog-backdrop, .palette-backdrop")) return;
    landing.focus({ preventScroll: true });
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
  function pill(label, tone2 = "muted", title) {
    return h("span", { class: `pill tone-${tone2}`, title }, label);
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
      case "partial":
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
  function confirmDialog(title, body, confirmLabel = "Confirm", tone2 = "primary") {
    return new Promise((resolveChoice) => {
      const giveBack = rememberFocus();
      const finish = (value) => {
        backdrop.remove();
        window.removeEventListener("keydown", onKey);
        giveBack();
        resolveChoice(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") finish(false);
      };
      const confirmButton = h("button", { class: tone2 === "danger" ? "danger-button" : "primary-button", type: "button", onclick: () => finish(true) }, confirmLabel);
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
  function toast(message3, tone2 = "info") {
    let host = document.getElementById("toasts");
    if (!host) {
      host = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
      document.body.appendChild(host);
    }
    const item = h("div", { class: `toast tone-${tone2}` }, message3);
    host.appendChild(item);
    window.setTimeout(() => item.remove(), 5200);
  }

  // web/console/src/routes.ts
  function isScreen(path) {
    return path === "home" || path === "spec" || path === "setup" || path === "new" || path === "backups" || path === "change";
  }
  function search(values) {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(values)) if (value !== void 0) query.append(name, value);
    return query;
  }
  function href(id, params = {}) {
    const text2 = (params instanceof URLSearchParams ? params : search(params)).toString();
    return `#/${id}${text2 ? `?${text2}` : ""}`;
  }
  var LENSES = /* @__PURE__ */ new Map([
    ["stories", { tab: "rules" }],
    ["states", { tab: "rules", try: "1" }],
    ["split", { view: "split" }],
    ["source", { view: "source" }],
    ["review", { view: "review" }],
    ["prototypes", { tab: "coverage" }]
  ]);
  function moved(path, query) {
    const value = (name) => query.get(name) || void 0;
    switch (path) {
      case "pipeline":
        return value("phase") ? ["setup", { section: "workflows", phase: value("phase") }] : ["home", { details: "check" }];
      case "specs": {
        const lens = LENSES.get(query.get("lens") ?? "") ?? {};
        return ["spec", { spec: value("spec"), view: lens.view, tab: lens.tab, proto: value("proto"), rule: value("rule"), try: lens.try }];
      }
      case "blueprints":
        return ["new", {}];
      case "toolchains":
        return ["setup", { section: "tools" }];
      case "skills":
        return ["setup", { section: "skills", skill: value("skill") }];
      case "agents":
        return ["setup", { section: "harnesses" }];
      case "workflows":
      case "operate":
      case "worktrees":
        return ["setup", { section: path }];
      default:
        return ["home", {}];
    }
  }
  function resolveHash(hash) {
    const text2 = hash.replace(/^#\/?/u, "");
    const cut = text2.indexOf("?");
    const path = cut < 0 ? text2 : text2.slice(0, cut);
    const query = new URLSearchParams(cut < 0 ? "" : text2.slice(cut + 1));
    if (isScreen(path)) return { id: path, params: query };
    const [id, values] = moved(path, query);
    const params = search({ ...values, repo: query.get("repo") ?? void 0 });
    return { id, params, redirect: href(id, params) };
  }

  // web/console/src/hub.ts
  var SIGN_IN_PATH = "/signin";
  var SIGN_OUT_PATH = "/signout";
  var RUNTIME_PATH = "/api/console/runtime";
  var PROBE_HEADER = "x-agent-sync-probe";
  var ACTIVITY_MS = 5e3;
  var HUB_STAMP = 'meta[name="agent-atlas-hub"]';
  var PLACE_KEY = "ci-agent-sync.console.place";
  var SESSION_CHANNEL = "ci-agent-sync.console.session";
  var SESSION_ENDED = "session-ended";
  var MAX_PLACE = 2e3;
  var PROBE_TIMEOUT_MS = 1e4;
  var RECHECK_MS = 1e3;
  var HUB_PRIVACY_NOTE = "This console runs as a CI Hub app behind its own sign-in. It never shows credential values, and every write needs your confirmation and the page token.";
  var HUB_OFFLINE_HELP = "Check in the CI Hub that CI Agent Sync is running, then reload this page.";
  var HUB_NEXT_STEPS_LEAD = "Next, in a shell in the app's container (the console has none), opened with `docker exec -it -e CI_AGENT_SYNC_KEY= <container> sh` so that the sign-in key is not in its environment (see docs/hub.md):";
  var HUB_RESTART_HELP = "Restart CI Agent Sync in the CI Hub, then reload this page.";
  var INPUTS = ["pointerdown", "keydown", "click"];
  var sessionTabs;
  function otherTabs() {
    if (!sessionTabs && typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(SESSION_CHANNEL);
      sessionTabs = {
        post: (message3) => channel.postMessage(message3),
        listen: (receive) => channel.addEventListener("message", (event) => receive(event.data))
      };
    }
    return sessionTabs;
  }
  function browser() {
    return {
      location: window.location,
      history: window.history,
      get sessionStorage() {
        return window.sessionStorage;
      },
      fetch: (path, init) => window.fetch(path, init),
      addEventListener: (type, listener, capture) => window.addEventListener(type, listener, capture),
      get tabs() {
        return otherTabs();
      },
      say: (message3) => toast(message3, "error")
    };
  }
  var hub;
  var leaving = false;
  function isHub(runtime) {
    return Boolean(runtime) && runtime.hub === true;
  }
  function noteRuntime(runtime) {
    if (isHub(runtime)) hub = true;
    return inHub();
  }
  function inHub() {
    hub ?? (hub = typeof document !== "undefined" && document.querySelector(HUB_STAMP) !== null);
    return hub;
  }
  var acted = Number.NEGATIVE_INFINITY;
  function asRequest(headers, now = Date.now()) {
    if (!inHub()) return headers;
    const since = now - acted;
    return since >= 0 && since < ACTIVITY_MS ? headers : { ...headers, [PROBE_HEADER]: "1" };
  }
  var isPlace = (value) => value.startsWith("#/") && value.length > 2 && value.length <= MAX_PLACE;
  function keep(page, hash) {
    try {
      if (isPlace(hash)) page.sessionStorage.setItem(PLACE_KEY, hash);
      else page.sessionStorage.removeItem(PLACE_KEY);
    } catch {
    }
  }
  function take(page) {
    try {
      const place = page.sessionStorage.getItem(PLACE_KEY);
      page.sessionStorage.removeItem(PLACE_KEY);
      return place !== null && isPlace(place) ? place : void 0;
    } catch {
      return void 0;
    }
  }
  var holders = [];
  function holdsUnsaved(check2) {
    holders.push(check2);
  }
  var unsaved = () => holders.some((check2) => check2());
  function refusalSaid(status, message3) {
    if (status !== 403 || !message3.startsWith("Reload ") || !inHub() || !unsaved()) return message3;
    return `Copy your unsaved text first: reloading drops it. ${message3}`;
  }
  var notice;
  function showEnded() {
    if (notice) return;
    let host = document.getElementById("toasts");
    if (!host) {
      host = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
      document.body.appendChild(host);
    }
    notice = h(
      "div",
      { class: "toast tone-warn session-ended", role: "alert" },
      h("strong", null, "Your session ended. "),
      "Your unsaved text is still on this page. ",
      h("a", { href: SIGN_IN_PATH, target: "_blank", rel: "noopener" }, "Sign in in a new tab"),
      ", then come back and save. If the console has restarted, saving asks you to reload the page: copy your text first."
    );
    host.appendChild(notice);
  }
  function clearEnded() {
    notice?.remove();
    notice = void 0;
  }
  function leaveForSignIn(page = browser()) {
    if (leaving) return true;
    if (unsaved()) {
      showEnded();
      return false;
    }
    clearEnded();
    leaving = true;
    keep(page, page.location.hash);
    page.location.assign(SIGN_IN_PATH);
    return true;
  }
  function signedOut(response, page) {
    if (response.status !== 401) return false;
    leaveForSignIn(page);
    return true;
  }
  function strayAnswer(response, text2) {
    if (inHub() && ([502, 503, 504].includes(response.status) || text2.trimStart().startsWith("<"))) return `The console did not answer (HTTP ${response.status}). The CI Hub may be restarting it; try again.`;
    return text2.slice(0, 200) || response.statusText;
  }
  function restoreAfterSignIn(page = browser()) {
    for (const type of INPUTS) page.addEventListener(type, (event) => {
      if (event.isTrusted) acted = Date.now();
    }, true);
    page.addEventListener("pageshow", (event) => {
      if (event.persisted) leaving = false;
    });
    page.tabs?.listen((message3) => {
      if (message3 !== SESSION_ENDED || !inHub()) return;
      void sessionEnded(page).then((ended) => {
        if (ended) leaveForSignIn(page);
      });
    });
    page.addEventListener("focus", () => {
      if (notice) void probe(page).then((status) => {
        if (status === 200) clearEnded();
      });
    });
    page.addEventListener("beforeunload", (event) => {
      if (!inHub() || !unsaved()) return;
      event.preventDefault?.();
      setTimeout(() => {
        leaving = false;
      }, 0);
    });
    const place = take(page);
    if (place !== void 0 && ["", "#", "#/"].includes(page.location.hash)) page.history.replaceState(page.history.state ?? null, "", place);
  }
  async function probe(page) {
    try {
      const response = await page.fetch(RUNTIME_PATH, { headers: { accept: "application/json", [PROBE_HEADER]: "1" }, cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      return response.status;
    } catch {
      return void 0;
    }
  }
  var wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function confirmedProbe(page) {
    const status = await probe(page);
    if (status !== 401) return status;
    await (page.pause ?? wait)(RECHECK_MS);
    return probe(page);
  }
  async function sessionEnded(page = browser()) {
    return await confirmedProbe(page) === 401;
  }
  function guardStream(connect, page) {
    return (handlers) => {
      let closed2 = false;
      let probing2 = false;
      let stream;
      stream = connect({
        ...handlers,
        open: () => {
          clearEnded();
          handlers.open();
        },
        error: () => {
          if (closed2 || probing2) return;
          if (!inHub()) {
            handlers.error();
            return;
          }
          probing2 = true;
          stream?.close();
          const at = page ?? browser();
          void sessionEnded(at).then((ended) => {
            probing2 = false;
            if (ended) {
              if (leaveForSignIn(at)) return;
              at.tabs?.post(SESSION_ENDED);
            }
            if (!closed2) handlers.error();
          });
        }
      });
      return {
        close: () => {
          closed2 = true;
          stream?.close();
        }
      };
    };
  }
  function reloadFrame(load2, page) {
    if (!inHub()) {
      load2();
      return;
    }
    const at = page ?? browser();
    void confirmedProbe(at).then((status) => {
      if (status === 200) load2();
      else if (status === 401) leaveForSignIn(at);
      else at.say(`The prototype was not reloaded: the console did not answer${status === void 0 ? "" : ` (HTTP ${status})`}. The CI Hub may be restarting it; try again.`);
    });
  }
  function chipPlace(place) {
    return inHub() ? "Hub" : place;
  }
  function chipLead(loopback) {
    return inHub() ? "Signed in through the CI Hub." : loopback;
  }
  function restartHelp() {
    return inHub() ? h("p", null, HUB_RESTART_HELP) : h("p", null, "Restart the console: ", h("code", null, "./bin/agent-atlas --open"), ".");
  }
  function signOutControl(page) {
    if (!inHub()) return null;
    return h(
      "form",
      {
        method: "post",
        action: SIGN_OUT_PATH,
        class: "sign-out",
        onsubmit: () => {
          leaving = true;
          keep(page ?? browser(), "");
        }
      },
      h("button", { type: "submit", class: "link-button", "data-focus": "sign-out" }, "Sign out")
    );
  }
  function framedBy(src, page = browser()) {
    return `${src}${src.includes("?") ? "&" : "?"}parent=${encodeURIComponent(page.location.origin)}`;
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
    if (signedOut(response)) throw new ApiError("Sign in required", response.status);
    const text2 = await response.text();
    let body;
    try {
      body = JSON.parse(text2);
    } catch {
      throw new ApiError(strayAnswer(response, text2), response.status);
    }
    const record = body;
    if (!response.ok && record.status === "error") throw new ApiError(refusalSaid(response.status, record.message || response.statusText), response.status);
    return body;
  }
  async function get(path) {
    const response = await fetch(path, { headers: asRequest({ accept: "application/json" }), cache: "no-store" });
    return readJson(response);
  }
  async function recoveryRead(name, params = {}) {
    const query = new URLSearchParams(params);
    const response = await fetch(`/api/recovery/${name}?${query}`, {
      headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }),
      cache: "no-store"
    });
    return readJson(response);
  }
  async function changeEvidence(repo, github = false) {
    const query = new URLSearchParams({ repo, ...github ? { github: "1" } : {} });
    const response = await fetch(`/api/console/change?${query}`, {
      headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }),
      cache: "no-store"
    });
    return readJson(response);
  }
  async function act(name, body = {}) {
    const response = await fetch(`/api/action/${name}`, {
      method: "POST",
      headers: asRequest({ "content-type": "application/json", "x-agent-atlas-token": TOKEN }),
      body: JSON.stringify({ ...body, confirm: true })
    });
    return readJson(response);
  }
  async function runCheck(kind) {
    const response = await fetch(`/api/check/${kind}`, { headers: asRequest({ accept: "application/json" }), cache: "no-store" });
    if (signedOut(response)) throw new ApiError("Sign in required", response.status);
    const text2 = await response.text();
    let body;
    try {
      body = JSON.parse(text2);
    } catch {
      body = void 0;
    }
    if (body?.kind === kind && (response.ok || response.status === 503)) return body;
    throw new ApiError(body === void 0 ? strayAnswer(response, text2) : body?.message || text2.slice(0, 200) || response.statusText, response.status);
  }
  var api = {
    catalog: () => get("/api/console/catalog"),
    repos: (dots = true) => get(dots ? "/api/console/repos" : "/api/console/repos?dots=0"),
    specs: (repo) => get(`/api/console/specs?repo=${encodeURIComponent(repo)}`),
    toolchains: () => get("/api/console/toolchains"),
    skillsPlan: () => get("/api/console/skills-plan"),
    runtime: () => get("/api/console/runtime"),
    check: runCheck,
    specCheck: (repo) => act("spec-check", { repo, tab: TAB_ID }),
    worktrees: (repo) => get(`/api/console/worktrees?repo=${encodeURIComponent(repo)}`),
    specSource: (repo, file) => get(`/api/console/spec-source?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}`),
    specNew: (repo, name) => act("spec-new", { repo, name }),
    /** `base` is the hash the text was loaded with; the server refuses the save (409) when the file changed since. */
    specSave: (repo, file, content, base) => act("spec-save", { repo, file, content, base }),
    specAccept: (repo) => act("spec-accept", { repo }),
    linkPlan: (repo, agents, guardrails) => get(`/api/console/link-plan?repo=${encodeURIComponent(repo)}&agents=${encodeURIComponent(agents.join(","))}&guardrails=${guardrails ? "1" : "0"}`),
    link: (repo, agents, guardrails) => act("skills-link", { repo, agents, guardrails }),
    scaffoldPlan: (blueprint, name) => get(`/api/console/scaffold-plan?blueprint=${encodeURIComponent(blueprint)}&name=${encodeURIComponent(name)}`),
    scaffold: (blueprint, name) => act("scaffold", { blueprint, name }),
    render: () => act("render"),
    backup: () => act("backup")
  };

  // web/console/src/status.ts
  var statuses = /* @__PURE__ */ new Map();
  var lastStatuses = /* @__PURE__ */ new Map();
  var listeners = /* @__PURE__ */ new Set();
  var setup;
  var lastSetups = /* @__PURE__ */ new Map();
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
        for (const listener of listeners) {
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
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function loadSetup(repo, fresh = false) {
    if (!fresh && setup?.repo === repo) {
      if (setup.value) return Promise.resolve(setup.value);
      if (setup.pending) return setup.pending;
    }
    const entry = { repo };
    setup = entry;
    const query = new URLSearchParams({ repo });
    if (fresh) query.set("fresh", "1");
    entry.pending = get(`/api/console/setup?${query.toString()}`).then(
      (value) => {
        entry.pending = void 0;
        if (setup !== entry) return value;
        entry.value = value;
        lastSetups.set(repo, value);
        return value;
      },
      (error) => {
        if (setup === entry) setup = void 0;
        throw error;
      }
    );
    return entry.pending;
  }
  function peekSetup(repo) {
    return lastSetups.get(repo);
  }
  function forgetSetup() {
    setup = void 0;
  }
  async function fetchReplay(repo, spec, property, seed) {
    const query = new URLSearchParams({ repo, spec, property, seed });
    const response = await fetch(`/api/console/replay?${query.toString()}`, { headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }), cache: "no-store" });
    signedOut(response);
    const text2 = await response.text();
    let body;
    try {
      body = JSON.parse(text2);
    } catch {
      throw new ApiError(strayAnswer(response, text2), response.status);
    }
    if (!response.ok || body.status !== "ok") throw new ApiError(refusalSaid(response.status, body.message || response.statusText), response.status);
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

  // src/status-contract.ts
  var DOT_LABELS = {
    none: "Not checked",
    running: "Checking",
    failing: "Failing",
    attention: "Needs you",
    green: "No failures"
  };
  function dotOf(state) {
    switch (state) {
      case "running":
        return "running";
      case "failing":
        return "failing";
      case "all-green":
        return "green";
      case "no-specs":
      case "never-checked":
        return "none";
      default:
        return "attention";
    }
  }

  // web/console/src/store.ts
  var REPO_KEY = "ci-agent-sync.console.repo";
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
    /** The newest dot of each repository: from the list, then from each refetch of it. */
    dots: /* @__PURE__ */ new Map(),
    workspaceRoot: "",
    repo: localStorage.getItem(REPO_KEY) || "self",
    specs: /* @__PURE__ */ new Map(),
    running: new RunningRepos(),
    error: ""
  };
  var listeners2 = /* @__PURE__ */ new Set();
  function subscribe(listener) {
    listeners2.add(listener);
    return () => listeners2.delete(listener);
  }
  function emit(scope = "view") {
    for (const listener of listeners2) listener(scope);
  }
  function dotsOf(repos) {
    const dots = /* @__PURE__ */ new Map();
    for (const repo of repos) if (repo.dot) dots.set(repo.id, { dot: repo.dot, dot_label: repo.dot_label ?? DOT_LABELS[repo.dot] });
    return dots;
  }
  function takeRepos(payload) {
    store.repos = payload.repos;
    store.workspaceRoot = payload.root;
    const dots = dotsOf(payload.repos);
    for (const repo of payload.repos) {
      const previous = store.dots.get(repo.id);
      if (previous && !dots.has(repo.id)) dots.set(repo.id, previous);
    }
    store.dots = dots;
  }
  async function boot() {
    const noted = api.runtime().then((runtime2) => {
      noteRuntime(runtime2);
      return runtime2;
    }).catch(() => void 0);
    const [catalog, repos, runtime] = await Promise.all([api.catalog(), api.repos(false), noted]);
    store.catalog = catalog;
    store.runtime = runtime;
    takeRepos(repos);
    if (!store.repos.some((repo) => repo.id === store.repo)) store.repo = "self";
    emit();
    if (store.dots.size < store.repos.length) refreshDots();
  }
  async function reloadRepos() {
    takeRepos(await api.repos(false));
    refreshDots();
  }
  var dotsPending = false;
  var dotsAsked = 0;
  function refreshDots() {
    if (dotsPending) return;
    dotsPending = true;
    window.setTimeout(async () => {
      dotsPending = false;
      const asked2 = ++dotsAsked;
      try {
        const payload = await api.repos();
        if (asked2 !== dotsAsked) return;
        store.dots = dotsOf(payload.repos);
        emit("chrome");
      } catch {
      }
    }, 250);
  }
  function currentRepo() {
    return store.repos.find((repo) => repo.id === store.repo);
  }
  function shownSpec(specs, params) {
    const named = specs.find((spec) => spec.file === params.get("spec"));
    if (named || params.has("spec") || params.get("view") !== "review") return named ?? specs[0];
    const findings = store.specs.get(store.repo)?.review.findings;
    const listed2 = peekStatus(store.repo)?.specs ?? [];
    return specs.find((spec) => findings ? findings.some((finding) => finding.specFile === spec.file) : listed2.some((item) => item.file === spec.file && item.waiting > 0));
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
  async function track(kind, work, describe = (result) => result.message ?? result.status ?? "done", repo = store.repo) {
    const job = addJob(kind, repo);
    emit("chrome");
    try {
      const result = await work();
      job.status = result.status === "error" ? "error" : result.status === "warn" || result.status === "partial" ? "warn" : "ok";
      job.message = describe(result);
      return result;
    } catch (error) {
      job.status = "error";
      job.message = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      job.finished = (/* @__PURE__ */ new Date()).toISOString();
      forgetStatus(repo);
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
  async function runChecks(id = store.repo) {
    store.running.add(id);
    forgetStatus(id);
    emit();
    try {
      const run = await track("Check", () => api.specCheck(id), (result) => result.next?.action ?? result.status, id);
      store.specs.delete(id);
      return run;
    } finally {
      store.running.delete(id);
      forgetStatus(id);
      refreshDots();
      emit();
    }
  }

  // web/console/src/views/new-spec.ts
  async function askNewSpec(repo = store.repo, options = {}) {
    const readOnly = peekStatus(repo)?.read_only;
    if (readOnly) {
      toast(readOnly, "warn");
      return;
    }
    const input = h("input", { type: "text", placeholder: "notes or billing/refunds", "aria-label": "Spec area name", autocomplete: "off" });
    const answer = confirmDialog("New spec", h("div", null, h("p", null, "Writes a starter ", h("code", null, "spec/<area>/index.md"), " with one story and rule. It never overwrites a file with content."), input), "Create spec");
    if (options.focusName) input.focus();
    if (!await answer) return;
    try {
      const result = await track("New spec", () => api.specNew(repo, input.value.trim()), void 0, repo);
      toast(result.message ?? "Created", result.status === "ok" ? "ok" : "error");
      store.specs.delete(repo);
      forgetStatus(repo);
      refreshDots();
      emit();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  }

  // web/console/src/views/home.ts
  var SPEC_MARKS = {
    ok: { glyph: "\u2713", tone: "ok", word: "No failures" },
    attention: { glyph: "!", tone: "warn", word: "Needs you" },
    failing: { glyph: "\u2717", tone: "error", word: "Failing" },
    unchecked: { glyph: "\u25CB", tone: "muted", word: "Not checked" }
  };
  var STEP_MARKS = {
    done: { glyph: "\u2713", tone: "ok", word: "Done" },
    current: { glyph: "\u25CF", tone: "accent", word: "Current" },
    todo: { glyph: "\u25CB", tone: "muted", word: "Not yet" },
    error: { glyph: "\u2717", tone: "error", word: "Failing" },
    running: { glyph: "\u25CF", tone: "info", word: "Running" }
  };
  function repoName(id) {
    return store.repos.find((repo) => repo.id === id)?.name ?? "CI Agent Sync";
  }
  function askRunCheck(id = store.repo, onOpen) {
    if (store.running.has(id)) return;
    const answer = confirmDialog(
      "Run the check?",
      h(
        "div",
        null,
        h("p", null, "Checks every spec in ", h("strong", null, repoName(id)), ": its model, its rules on simulated runs and which tests cite them. No test is run."),
        h("p", { class: "muted" }, "It runs the verification tools, from the repository's own checkout when it has them. Nothing is written except the tools' caches.")
      ),
      "Run check"
    );
    onOpen?.();
    void answer.then(async (confirmed) => {
      if (!confirmed) return;
      try {
        const run = await runChecks(id);
        toast(run.status === "ok" ? "Check finished: nothing failed" : "Check finished with problems", run.status === "ok" ? "ok" : "error");
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    });
  }
  function head(name, meta) {
    return h("header", { class: "view-head" }, h("div", null, h("h1", null, name), meta ? h("p", { class: "muted home-meta" }, meta) : null));
  }
  function metaLine(status) {
    const row = store.repos.find((repo) => repo.id === status.repo.id);
    const parts = [status.repo.display, `specs in ${status.config.spec_dir}/`, status.config.mode];
    if (row && !row.registry) parts.push("no registry");
    return parts.join(" \xB7 ");
  }
  function stepper(status) {
    return h(
      "ol",
      { class: "steps" },
      status.steps.map((step) => {
        const mark = STEP_MARKS[step.state];
        const words = [h("strong", null, step.label), h("span", { class: "sr-only" }, ` ${mark.word} `), h("small", null, step.detail)];
        return h(
          "li",
          { class: `step state-${step.state} tone-${mark.tone}` },
          h("span", { class: "step-top" }, h("span", { class: "step-mark", "aria-hidden": "true" }, mark.glyph)),
          // The Check step opens the ten stages.
          step.id === "check" ? h("a", { class: "step-words step-link", href: href("home", { details: "check" }), "data-focus": "step:check" }, words) : h("div", { class: "step-words" }, words)
        );
      })
    );
  }
  function keyedCommand(key, command) {
    const line2 = commandLine(command);
    line2.querySelector("button")?.setAttribute("data-focus", key);
    return line2;
  }
  function nextStep(status) {
    const { next, repo } = status;
    const running = next.id === "running" || store.running.has(repo.id);
    const button = running ? h("button", { class: "primary-button", type: "button", "data-focus": "next", disabled: true }, "Checking\u2026") : next.action ? h("button", { class: "primary-button", type: "button", "data-focus": "next", onclick: () => next.action === "run-check" ? askRunCheck(repo.id) : void askNewSpec(repo.id) }, next.label) : h("a", { class: "primary-button", "data-focus": "next", href: next.route }, next.label);
    const detail = running && next.id !== "running" ? "" : next.detail;
    const command = !running && next.command && status.state !== "no-specs" ? keyedCommand("next-copy", inRepo(repo, next.command)) : null;
    return h("div", { class: "next" }, h("div", { class: "next-row" }, button, detail ? h("p", { class: "muted" }, detail) : null), command);
  }
  function countCard(key, name, count, to) {
    return h("a", { class: "count-card", href: to, "data-focus": `count:${key}` }, h("span", { class: "count-name" }, name), h("strong", null, count.label), count.sub ? h("small", null, count.sub) : null);
  }
  function countGrid(status) {
    const { counts, next, specs } = status;
    const first = specs[0]?.file;
    const broken = specs.find((spec) => spec.rules.broken > 0)?.file;
    const untested = specs.find((spec) => spec.stories.tested < spec.stories.total)?.file;
    return h(
      "div",
      { class: "count-grid" },
      countCard("rules", "Rules", counts.rules, href("spec", broken ? { spec: broken, tab: "problems" } : { spec: first, tab: "rules" })),
      countCard("stories", "Stories", counts.stories, href("spec", { spec: untested ?? first, tab: "coverage" })),
      countCard("signoff", "Sign-off", counts.signoff, next.id === "review" ? next.route : href("spec", { view: "review" })),
      countCard("notes", "Notes", counts.notes, next.id === "notes" ? next.route : href("spec", { spec: first, tab: "coverage" }))
    );
  }
  function specRow(spec) {
    const mark = SPEC_MARKS[spec.state];
    return h(
      "li",
      null,
      h(
        "a",
        { class: "spec-row", href: spec.route, "data-focus": `row:${spec.file}` },
        h("span", { class: `dot glyph tone-${mark.tone}`, "aria-hidden": "true" }, mark.glyph),
        h("span", { class: "spec-row-words" }, h("strong", null, spec.title), h("span", { class: "sr-only" }, ` ${mark.word} `), h("span", { class: "spec-row-file" }, spec.file), h("span", { class: "spec-row-label" }, spec.label))
      )
    );
  }
  function specList(status) {
    const section = (...children2) => h("section", { class: "home-specs" }, h("h2", null, "Specs"), ...children2);
    if (status.specs.length) return section(h("ul", { class: "spec-rows" }, status.specs.map(specRow)));
    if (status.state === "no-specs") {
      const command = status.next.id === "write" ? status.next.command : void 0;
      return section(
        h("p", null, "No specs yet. A spec is a Markdown file of stories and rules, with the model the check tests."),
        command ? [h("p", { class: "muted" }, "Or in a terminal:"), commandLine(inRepo(status.repo, command))] : null
      );
    }
    const registry2 = store.repos.find((repo) => repo.id === status.repo.id)?.registry !== false;
    return section(
      h("p", null, registry2 ? "No literate specs. Its registry checks are under Coverage." : "No literate specs."),
      h(
        "div",
        { class: "row wrap" },
        h("a", { class: "secondary-button", href: href("spec", { tab: "coverage" }), "data-focus": "open-coverage" }, "Open coverage"),
        status.read_only ? null : h("a", { class: "link-button", href: href("home", { do: "new-spec" }), "data-focus": "home-new-spec" }, "New spec")
      )
    );
  }
  function where(source) {
    return source === "cli" ? "in a terminal" : "in the console";
  }
  function lastCheckWords(check2) {
    if (check2.state === "running" && check2.running) return `Checking now, started ${ago(check2.running.at)} ${where(check2.running.source)}`;
    if (!check2.last) return check2.state === "stopped" ? "The last check stopped before it finished" : "Not checked yet";
    const since = check2.state === "stopped" ? " \xB7 a newer check stopped" : check2.stale ? " \xB7 specs changed since" : "";
    return `Last check ${ago(check2.last.at)} ${where(check2.last.source)} \xB7 ${check2.last.summary}${since}`;
  }
  function lastCheck(check2, open2) {
    const toggle = h("button", {
      class: "link-button",
      type: "button",
      "data-focus": "details",
      "aria-expanded": open2 ? "true" : "false",
      onclick: () => {
        window.history.replaceState(window.history.state, "", href("home", open2 ? {} : { details: "check" }));
        emit();
      }
    }, open2 ? "Hide details" : "Check details");
    return h("div", { class: "last-check" }, h("p", { class: "muted" }, lastCheckWords(check2)), toggle);
  }
  function stageRail(check2, running) {
    const outcomes = new Map(check2.last?.stages.map((line2) => [line2.stage, line2]));
    return h(
      "ol",
      { class: `stage-rail${running ? " running" : ""}` },
      store.catalog.stages.map((stage, index) => {
        const outcome = outcomes.get(stage.id);
        return h(
          "li",
          { class: `stage tone-${outcome ? statusTone(outcome.status) : "muted"}`, title: outcome ? `${outcome.status}: ${outcome.reason}` : stage.detail },
          h("span", { class: "stage-index" }, String(index + 1)),
          h("strong", null, stage.title),
          h("small", null, outcome ? outcome.status : stage.tool)
        );
      })
    );
  }
  function stageTable(check2) {
    const outcomes = new Map(check2.last?.stages.map((line2) => [line2.stage, line2]));
    return h(
      "div",
      { class: "stage-table", role: "table", "aria-label": "Check stages" },
      store.catalog.stages.map((stage, index) => {
        const outcome = outcomes.get(stage.id);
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
  }
  function checkSummary(check2) {
    const { last } = check2;
    if (!last) return h("p", null, check2.state === "stopped" ? "The last check stopped before it finished." : "Not checked yet.");
    const line2 = `Last check ${ago(last.at)} ${where(last.source)} \xB7 ${last.summary} \xB7 ${(last.duration_ms / 1e3).toFixed(1)} s${last.frozen ? " \xB7 Frozen" : ""}`;
    const notice2 = check2.state === "stopped" ? "A newer check stopped before it finished." : check2.stale ? "The specs changed since this check." : "";
    return [h("p", null, line2), notice2 ? h("p", { class: "check-notice tone-warn" }, notice2) : null];
  }
  function testLines(status) {
    const { tests } = status.check;
    if (!tests) return h("p", { class: "muted small" }, "The console's check does not run the registry's tests. ", h("code", null, "agentctl spec check"), " in a terminal does.");
    return h(
      "section",
      { class: "test-lines" },
      h("h3", null, `Tests from the last terminal check \xB7 ${ago(tests.at)}${tests.stale ? " (before the specs changed)" : ""}`),
      h(
        "ul",
        null,
        tests.lines.map((line2) => h("li", null, pill(line2.status, statusTone(line2.status)), h("div", null, h("strong", null, line2.id), h("small", null, line2.detail), line2.command ? commandLine(inRepo(status.repo, line2.command)) : null)))
      )
    );
  }
  function checkDetails(status) {
    const { check: check2, repo } = status;
    const running = check2.state === "running" || store.running.has(repo.id);
    return h(
      "section",
      { class: "panel check-details", "aria-labelledby": "check-details-title" },
      h(
        "header",
        { class: "section-head" },
        h("h2", { id: "check-details-title" }, "Check details"),
        h("div", { class: "head-actions" }, h("button", { class: "secondary-button", type: "button", "data-focus": "details-run", disabled: running, onclick: () => askRunCheck(repo.id) }, running ? "Checking\u2026" : "Run check"))
      ),
      keyedCommand("details-copy", inRepo(repo, "agentctl spec check")),
      checkSummary(check2),
      stageRail(check2, running),
      stageTable(check2),
      testLines(status),
      h("p", { class: "muted small" }, "A skipped stage never counts as passed. Sign-off is refused while any stage fails.")
    );
  }
  function failed(id, error) {
    const missing = error instanceof ApiError && error.status === 404;
    return h(
      "div",
      { class: "view home" },
      head(repoName(id)),
      h(
        "div",
        { class: "empty error" },
        h("strong", null, "The status of this repository did not load."),
        h("p", null, error instanceof Error ? error.message : String(error)),
        missing ? restartHelp() : null,
        h("button", { class: "secondary-button", type: "button", "data-focus": "retry", onclick: () => {
          forgetStatus(id);
          emit();
        } }, "Try again")
      )
    );
  }
  function homePending() {
    return h("div", { class: "view home" }, head(repoName(store.repo)), h("div", { class: "loading" }, "Loading\u2026"));
  }
  async function homeView(params) {
    const id = store.repo;
    let status = store.running.has(id) ? peekStatus(id) : void 0;
    if (status) {
      const known = status;
      loadStatus(id).then((fresh) => {
        if (fresh !== known && store.repo === id && resolveHash(window.location.hash).id === "home") emit();
      }, () => void 0);
    } else {
      try {
        status = await loadStatus(id);
      } catch (error) {
        return failed(id, error);
      }
    }
    const open2 = params.get("details") === "check";
    const readOnly = status.read_only ? h("p", { class: "check-notice tone-warn" }, status.read_only) : null;
    return h("div", { class: "view home" }, head(status.repo.name, metaLine(status)), readOnly, stepper(status), nextStep(status), countGrid(status), specList(status), lastCheck(status.check, open2), open2 ? checkDetails(status) : null);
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
  function addressOf(repo, href2) {
    return `${repo}
${href2}`;
  }
  var visit = {};
  function followAgain(href2, event) {
    if (window.location.hash !== href2) return;
    event?.preventDefault();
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
  function citationsCut(status, file) {
    return specStatusOf(status, file)?.stories.sub?.includes("only the first ") === true;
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
  function loadFailure(heading, error, retry, ...more2) {
    return h(
      "div",
      { class: "empty error load-failure", role: "alert" },
      h("strong", null, heading),
      h("p", null, error instanceof Error ? error.message : String(error)),
      more2,
      h("button", { class: "secondary-button", type: "button", "data-focus": "load-again", onclick: retry }, "Try again")
    );
  }

  // web/console/src/views/backups.ts
  var NOT_INCLUDED = "Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.";
  var RISKS = { command: "runs a command", permission: "permissions", network: "network", path: "path" };
  var flagged = (entry) => entry.risk !== void 0 && entry.risk !== "path";
  var writes = (file) => file.status === "create" || file.status === "merge";
  var captured = (file) => file.status === "copy" || file.status === "copied-redacted";
  function recoveryOffered() {
    return !inHub() && !document.querySelector('meta[name="agent-atlas-recovery"]');
  }
  function tone(status) {
    if (["error", "blocked", "redaction-error", "skipped"].includes(status)) return "warn";
    return status === "create" || status === "merge" ? "info" : "muted";
  }
  var PADDING = /[\s\u2800\ufffc\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Default_Ignorable_Code_Point}]{24,}/gu;
  var HIDDEN = /(?! )[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Zs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u23ce\u2800\ufffc]/gu;
  var counted = (run) => {
    const breaks = run.split("\n").length - 1;
    return ` [${[...run].length} blank or hidden characters${breaks ? `, ${breaks} of them line breaks` : ""}] `;
  };
  var escaped = (char) => {
    if (char === "\n") return "\u23CE";
    const code = char.codePointAt(0);
    return code > 65535 ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
  };
  var visible = (text2) => text2.replace(PADDING, counted).replace(HIDDEN, escaped);
  var reason = (error) => visible(error instanceof Error ? error.message : String(error));
  var note = (text2) => h("p", { class: "muted small" }, visible(text2));
  var listed = (label, keys) => keys?.length ? note(`${label}: ${keys.join(", ")}`) : null;
  var notInForce = (keys) => keys?.length ? h("p", { class: "small" }, pill("Not in force here", "warn"), " ", visible(`Not added: ${keys.join(", ")}`)) : null;
  var sentences = (notes) => (notes ?? []).map((text2) => h("p", null, visible(text2)));
  function addedList(entries, capped = false) {
    return h("ul", { class: "backup-added" }, entries.map(({ file, entry }) => h(
      "li",
      { class: flagged(entry) ? "flagged" : void 0 },
      entry.risk ? pill(RISKS[entry.risk], flagged(entry) ? "warn" : "muted") : null,
      file ? h("code", null, visible(file)) : null,
      h("code", null, visible(entry.key)),
      h("code", { class: "backup-value", tabindex: capped ? "0" : void 0 }, visible(entry.value))
    )));
  }
  function fileRow(status, name, ...notes) {
    return h("li", null, pill(status, tone(status)), h("div", null, h("code", null, visible(name)), ...notes));
  }
  function restoreList(files) {
    return h("ul", { class: "op-list plan-files" }, files.map((file) => fileRow(
      file.status,
      file.destination ?? file.path,
      file.detail ? note(file.detail) : null,
      file.added?.length ? [note("Adds:"), addedList(file.added.map((entry) => ({ entry })))] : null,
      notInForce(file.not_added),
      listed("Kept, already set here", file.kept) ?? (file.preserved ? note(`${plural(file.preserved, "existing value")} kept`) : null),
      listed(file.withheld_reason ?? "Withheld", file.withheld),
      listed("Not restored, redacted in the snapshot", file.left) ?? (file.omitted ? note(`${plural(file.omitted, "redacted value")} left out`) : null)
    )));
  }
  function sourceList(files) {
    return h("ul", { class: "op-list plan-files" }, files.map((file) => fileRow(
      file.status,
      file.path,
      file.from ? note(`Read from ${file.from}`) : null,
      file.detail ? note(file.detail) : null,
      file.restorable === false && captured(file) ? note("Saved for reference: restore does not apply it.") : null,
      listed("Left out", file.omitted)
    )));
  }
  function confirmation(plan2) {
    const changed3 = plan2.records.filter(writes);
    const risky = changed3.flatMap((file) => (file.added ?? []).filter(flagged).map((entry) => ({ file: file.destination ?? file.path, entry })));
    return h(
      "div",
      null,
      h("p", null, `Adds the settings in the preview to ${plural(changed3.length, "configuration file")}. Values already set here stay, and replaced files are kept in a private folder.`),
      plan2.records.some((file) => file.not_added?.length) ? h("p", null, "Some settings, hooks or rules in the snapshot are not added, so they are not in force here. The preview lists them.") : null,
      plan2.partial ? h("p", null, "This snapshot is partial: files that failed capture are not restored.") : null,
      risky.length ? [h("p", null, h("strong", null, `${plural(risky.length, "added setting")} can run commands, change permissions or send traffic elsewhere:`)), addedList(risky, true)] : null,
      h("p", null, "Review the restored configuration before launching a harness.")
    );
  }
  function backupsView() {
    if (!recoveryOffered()) {
      return h("div", { class: "view" }, h("h1", null, "Backups"), h("p", null, inHub() ? "Open Atlas on the machine that owns the harness configurations." : "This console was started with --allow-remote, so it offers no backups or restore. Use a local Atlas console, or agentctl backup and agentctl restore."));
    }
    const project = h("input", { type: "text", id: "backup-project", placeholder: "/path/to/project", spellcheck: "false" });
    const snapshot = h("input", { type: "text", id: "restore-snapshot", placeholder: "/path/to/snapshot", spellcheck: "false" });
    const saved = h("div", { class: "backup-saved", tabindex: "-1" }, "Loading snapshots\u2026");
    const capture = h("div", { class: "backup-result", "aria-live": "polite", tabindex: "-1" });
    const restore = h("div", { class: "backup-result", "aria-live": "polite", tabindex: "-1" });
    let plan2;
    let busy2 = false;
    function refreshButtons() {
      preview.disabled = busy2;
      create.disabled = busy2;
      previewRestore.disabled = busy2 || !snapshot.value.trim();
      apply.disabled = busy2 || !plan2 || !plan2.records.some(writes) || plan2.records.some((file) => file.status === "blocked");
      project.disabled = busy2;
      snapshot.disabled = busy2;
    }
    function invalidate() {
      plan2 = void 0;
      mount(restore);
      refreshButtons();
    }
    function snapshotRow(item) {
      const when = new Date(item.created_at).toLocaleString();
      const name = item.path.split(/[\\/]/u).pop();
      return h(
        "li",
        null,
        h(
          "div",
          null,
          h("strong", null, when),
          h("p", { class: "muted small" }, h("code", null, visible(name)), ` \xB7 ${plural(item.files, "file")} \xB7 `, pill(item.partial ? "Partial" : "Complete", item.partial ? "warn" : "ok"))
        ),
        h("button", { class: "secondary-button", type: "button", "aria-label": `Select for restore: ${when}, ${visible(name)}`, "data-focus": `snapshot:${name}`, onclick: () => {
          if (busy2) return;
          snapshot.value = item.path;
          invalidate();
          snapshot.focus();
        } }, "Select for restore")
      );
    }
    async function loadBackups() {
      try {
        const { root, snapshots } = await recoveryRead("backups");
        keepFocus(saved, () => mount(
          saved,
          h("p", { class: "muted small" }, "Saved in ", h("code", null, visible(root)), ". To restore a snapshot made elsewhere, copy its folder here first, or use agentctl restore."),
          snapshots.length ? h("ul", { class: "backup-snapshots" }, snapshots.map(snapshotRow)) : h("p", { class: "muted" }, "No snapshots yet.")
        ));
      } catch (error) {
        mount(saved, h("p", { role: "alert" }, reason(error)));
      }
    }
    async function run(panel, task) {
      if (busy2) return;
      busy2 = true;
      const from = document.activeElement;
      refreshButtons();
      mount(panel, h("p", { class: "muted" }, "Working\u2026"));
      try {
        await task();
      } catch (error) {
        mount(panel, h("p", { role: "alert" }, reason(error)));
      } finally {
        busy2 = false;
        refreshButtons();
        if (from && (document.activeElement === document.body || document.activeElement === from)) (from.disabled ? panel : from).focus({ preventScroll: true });
      }
    }
    const previewBackup = () => void run(capture, async () => {
      const { output, sources } = await recoveryRead("backup-plan", { repo: project.value.trim() });
      const count = (status) => sources.filter((file) => file.status === status).length;
      const failed2 = count("error");
      mount(
        capture,
        h("p", null, `${plural(count("copy"), "file")} to capture \xB7 ${count("skip")} missing${failed2 ? ` \xB7 ${failed2} could not be read` : ""}`),
        failed2 ? h("p", null, pill("Partial", "warn"), " A backup made now would not hold the files that could not be read.") : null,
        // The plan names a new folder for the snapshot; the folder around it is where it goes.
        output ? h("p", { class: "muted small" }, "A backup is saved in a new folder under ", h("code", null, visible(output.replace(/[\\/][^\\/]*$/u, ""))), ".") : null,
        sourceList(sources.filter((file) => file.status !== "skip"))
      );
    });
    const previewSnapshot = () => {
      if (!snapshot.value.trim()) return;
      plan2 = void 0;
      void run(restore, async () => {
        plan2 = await recoveryRead("restore-plan", { repo: project.value.trim(), snapshot: snapshot.value.trim() });
        const blocked = plan2.records.some((file) => file.status === "blocked");
        mount(
          restore,
          plan2.partial ? h("p", null, pill("Partial snapshot", "warn"), " Files that failed capture are unavailable.") : null,
          blocked ? h("p", { role: "alert" }, "A file is blocked, so nothing can be restored. See its row, then preview again.") : null,
          !blocked && plan2.records.length && !plan2.records.some(writes) ? h("p", null, "Restore has nothing to add.") : null,
          sentences(plan2.notes),
          plan2.records.length ? restoreList(plan2.records) : h("p", { class: "muted" }, "This snapshot has no files to restore.")
        );
      });
    };
    const preview = h("button", { class: "secondary-button", type: "button", onclick: previewBackup }, "Preview backup");
    const create = h("button", { class: "primary-button", type: "button", onclick: async () => {
      if (!await confirmDialog("Create redacted backup", h("p", null, "Save a new private snapshot of the selected configuration scope."), "Create backup")) return;
      void run(capture, async () => {
        const { status, message: message3, data } = await track("Create redacted backup", () => act("backup", { repo: project.value.trim() }));
        const noted = data.records.filter((file) => file.status === "redaction-error" || captured(file) && (file.restorable === false || file.omitted?.length));
        mount(capture, h("p", { role: "status" }, status === "partial" ? [pill("Partial", "warn"), " "] : null, visible(message3)), noted.length ? sourceList(noted) : null);
        await loadBackups();
      });
    } }, "Create backup");
    const previewRestore = h("button", { class: "secondary-button", type: "submit" }, "Preview restore");
    const apply = h("button", { class: "primary-button", type: "button", onclick: async () => {
      const reviewed = plan2;
      const paths = { repo: project.value.trim(), snapshot: snapshot.value.trim() };
      if (!reviewed || !await confirmDialog("Restore configuration", confirmation(reviewed), "Restore configuration")) return;
      plan2 = void 0;
      void run(restore, async () => {
        const { message: message3, data } = await track(
          "Restore configuration",
          () => act("restore", { ...paths, base: reviewed.base }),
          (result) => visible(result.data.previous ? `${result.message} Replaced originals are in ${result.data.previous}.` : result.message)
        );
        mount(
          restore,
          h("p", { role: "status" }, visible(message3)),
          data.previous ? h("p", null, "The files it replaced are in ", h("code", null, visible(data.previous)), ".") : null,
          note("Review the restored configuration before launching a harness, and sign in to each harness again."),
          sentences(data.notes),
          restoreList(data.records)
        );
      });
    } }, "Restore configuration");
    const submitted = (action) => (event) => {
      event.preventDefault();
      action();
    };
    snapshot.addEventListener("input", invalidate);
    project.addEventListener("input", () => {
      invalidate();
      mount(capture);
    });
    refreshButtons();
    void loadBackups();
    return h(
      "div",
      { class: "view backups" },
      h("header", { class: "view-head" }, h(
        "div",
        null,
        h("h1", null, "Backups"),
        h("p", { class: "muted" }, "Back up harness configuration and restore Codex, Claude Code, and OpenCode on another account.")
      )),
      h(
        "section",
        { class: "panel" },
        // Enter previews the restore once a snapshot is named, else the backup.
        h(
          "form",
          { onsubmit: submitted(() => snapshot.value.trim() ? previewSnapshot() : previewBackup()) },
          h("label", { for: "backup-project" }, "Project folder (optional)"),
          project
        ),
        h("p", { class: "muted small" }, "Leave blank for user configuration. Give a project folder, as a full path or one that starts with ~/, to include its configuration or to map project files during restore.")
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("h2", null, "Create a snapshot")),
        h("p", { class: "muted" }, "Snapshots contain redacted configuration and credential references. Sign in to each harness separately."),
        note(NOT_INCLUDED),
        h("div", { class: "row wrap" }, preview, create),
        capture
      ),
      h("section", { class: "panel" }, h("header", { class: "panel-head" }, h("h2", null, "Saved snapshots")), saved),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("h2", null, "Restore configuration")),
        h(
          "form",
          { onsubmit: submitted(previewSnapshot) },
          h("label", { for: "restore-snapshot" }, "Snapshot folder"),
          snapshot,
          h("div", { class: "row wrap" }, previewRestore, apply)
        ),
        restore
      )
    );
  }

  // web/console/src/views/operate.ts
  var results = /* @__PURE__ */ new Map();
  var busy = /* @__PURE__ */ new Set();
  var WRITES = {
    render: {
      title: "Generate portable config",
      body: "Renders every harness's portable artifacts under local/rendered/ (the state folder in an installed build). Native app state is not touched.",
      confirm: "Writes portable artifacts under local/rendered/ in this store, or under the state folder in an installed build. No harness configuration or credential is changed."
    },
    backup: {
      title: "Create redacted backup",
      body: "Snapshots the agent configs found on this machine in the user state directory, with credential values redacted.",
      confirm: "Copies the agent configs on this machine into the user state directory, redacting credential values. Databases are skipped. Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history."
    }
  };
  var CHECKS = {
    "backup-plan": { title: "Preview backup", body: "Lists the files a backup would include, and skips missing ones.", command: "./bin/agentctl backup --dry-run" },
    doctor: { title: "Doctor", body: "Commands, configs, endpoints and the credential backend on this machine.", command: "./bin/agentctl doctor --json" },
    fleet: { title: "Fleet smoke", body: "Tailscale and Hub liveness for the named targets.", command: "./bin/agentctl fleet smoke --json" },
    marketplace: { title: "Marketplace audit", body: "Release tags, Hub and Memory wiring, and image pins.", command: "./bin/agentctl marketplace audit --strict" }
  };
  function isWrite(kind) {
    return kind in WRITES;
  }
  async function write(kind) {
    const { title, confirm } = WRITES[kind];
    if (!await confirmDialog(title, h("p", null, confirm), title)) return;
    const repo = store.repo;
    try {
      const value = await track(title, () => kind === "render" ? api.render() : api.backup());
      results.set(kind, value);
      toast(value.message ?? "Done", value.status === "partial" ? "warn" : "ok");
    } catch (error) {
      results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
    }
    forgetSetup();
    forgetStatus(repo);
    emit();
  }
  async function check(kind) {
    if (busy.has(kind)) return;
    const { title } = CHECKS[kind];
    busy.add(kind);
    emit();
    try {
      results.set(kind, await track(title, () => api.check(kind).then(graded), (value) => value.message || summarize(value.data) || value.status));
    } catch (error) {
      results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      busy.delete(kind);
      emit();
    }
  }
  function runOperation(kind) {
    void (isWrite(kind) ? write(kind) : check(kind));
  }
  function planFiles(data) {
    const sources = data?.sources;
    if (!Array.isArray(sources)) return [];
    return sources.filter((source) => typeof source?.path === "string" && typeof source?.status === "string");
  }
  function summarize(data) {
    if (!data || typeof data !== "object") return "";
    const files = planFiles(data);
    if (files.length) {
      const copied = files.filter((file) => file.status === "copy").length;
      const failed2 = files.filter((file) => file.status === "error").length;
      return `${plural(files.length, "file")} in the plan: ${copied} to copy, ${files.length - copied - failed2} skipped${failed2 ? `, ${failed2} could not be read` : ""}`;
    }
    const record = data;
    const summary2 = record.summary;
    if (summary2) return Object.entries(summary2).map(([key, value]) => `${value} ${key}`).join(" \xB7 ");
    const checks = record.checks;
    if (Array.isArray(checks)) return `${checks.length} checks`;
    const records = record.records;
    if (Array.isArray(records)) return `${records.length} files in the plan`;
    return "";
  }
  function planList(files) {
    if (!files.length) return null;
    return h("ul", { class: "op-list plan-files" }, files.map((file) => h(
      "li",
      null,
      pill(file.status, file.status === "copy" ? "info" : file.status === "error" ? "warn" : "muted"),
      h("code", null, file.path),
      file.from && file.status !== "skip" ? h("span", { class: "muted small" }, "from ", h("code", null, file.from)) : null,
      file.detail ? h("span", { class: "muted small" }, file.detail) : null
    )));
  }
  function graded(value) {
    return planFiles(value.data).some((file) => file.status === "error") ? { ...value, status: "warn" } : value;
  }
  function checkCard(kind) {
    const { title, body, command } = CHECKS[kind];
    const result = results.get(kind);
    return h(
      "article",
      { class: "op-card" },
      h("header", null, h("h3", null, title), result ? pill(result.status, statusTone(result.status)) : pill("read-only", "muted")),
      h("p", { class: "small" }, body),
      result ? h("p", { class: "small mono" }, result.message || summarize(result.data) || `exit ${result.exit_code ?? 0}`) : null,
      planList(planFiles(result?.data)),
      h("footer", null, h("button", { class: "secondary-button", type: "button", "data-focus": `run:${kind}`, disabled: busy.has(kind), onclick: () => void check(kind) }, busy.has(kind) ? "Running\u2026" : "Run"), commandLine(command))
    );
  }
  function writeCard(kind) {
    const { title, body } = WRITES[kind];
    const result = results.get(kind);
    return h(
      "article",
      { class: "op-card" },
      h("header", null, h("h3", null, title), result ? pill(result.status, statusTone(result.status)) : pill("local write", "warn")),
      h("p", { class: "small" }, body),
      result?.message ? h("p", { class: "small mono" }, result.message) : null,
      h("footer", null, h("button", { class: "primary-button", type: "button", "data-focus": `run:${kind}`, onclick: () => void write(kind) }, title))
    );
  }
  function operateSection() {
    return {
      title: "Operate",
      lede: "Read-only checks report evidence. Portable artifacts and snapshots are written to their displayed locations after confirmation.",
      body: [
        h("div", { class: "op-grid" }, writeCard("render"), writeCard("backup"), checkCard("backup-plan"), checkCard("doctor"), checkCard("fleet"), checkCard("marketplace")),
        h("div", { class: "quiet-note" }, h("strong", null, "Not here on purpose. "), "Sync, credential import, fleet changes and deploys stay in the terminal, where each one shows its plan and asks before it writes.", commandLine("./bin/agentctl sync"))
      ]
    };
  }

  // web/console/src/views/toolchains.ts
  var probe2;
  var probing = false;
  function toolsProbing() {
    return probing;
  }
  async function checkToolsAgain(repo, probeTable) {
    if (probing) return;
    probing = true;
    const checklist2 = loadSetup(repo, true);
    emit();
    const report = (error) => toast(error instanceof Error ? error.message : String(error), "error");
    try {
      await checklist2.catch(report);
      if (probeTable) {
        const result = await track("Probe toolchains", () => api.toolchains(), (value) => `${value.checks.filter((check2) => check2.status === "ok").length} of ${value.checks.length} installed`);
        probe2 = result.checks;
      }
    } catch (error) {
      report(error);
    } finally {
      probing = false;
      emit();
    }
  }
  var RING_NOTES = {
    adopt: "Use by default",
    trial: "Use on real work, with the pins",
    assess: "Read about it, try it aside",
    hold: "Do not start new work with it"
  };
  function toolsSection() {
    const catalog = store.catalog;
    const byId = new Map((probe2 ?? []).map((check2) => [check2.id.replace(/^toolchain\./u, ""), check2]));
    const probeButton = h("button", {
      class: "primary-button",
      type: "button",
      "data-focus": "probe",
      disabled: probing,
      onclick: () => void checkToolsAgain(store.repo, true)
    }, probing ? "Probing\u2026" : probe2 ? "Probe again" : "Probe this machine");
    const rings = ["adopt", "trial", "assess", "hold"];
    return {
      title: `Toolchains \xB7 ${catalog.toolchains.length}`,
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
                const check2 = byId.get(tool.id);
                return h(
                  "tr",
                  null,
                  h("td", null, h("strong", null, tool.name), h("small", null, tool.kind)),
                  h("td", null, pill(tool.ring, statusTone(tool.ring))),
                  h("td", { class: "mono" }, tool.version || "\u2014"),
                  h("td", null, check2 ? [pill(check2.status === "ok" ? check2.version ?? "ok" : check2.status, statusTone(check2.status === "not-installed" ? "missing" : check2.status)), h("small", null, check2.detail)] : h("span", { class: "muted small" }, "not probed")),
                  h("td", null, h("p", { class: "small" }, prose(tool.purpose)), tool.traps ? h("small", { class: "muted" }, `${tool.traps} known trap${tool.traps === 1 ? "" : "s"} in toolchains.yaml`) : null)
                );
              })
            )
          )
        ),
        commandLine("./bin/agentctl spec toolchains")
      ]
    };
  }

  // web/console/src/palette.ts
  var hooks;
  function configurePalette(shell2) {
    hooks = shell2;
  }
  var QUINT_KEY = "ci-agent-sync.console.quint";
  var KIND_LABELS = { go: "Go to", do: "Do", copy: "Copy" };
  var BASE_COMMANDS = [
    ["./bin/agentctl doctor --json", "Check the machine"],
    ["./bin/agentctl spec toolchains", "Probe the pinned verification toolchains"],
    ["./bin/agentctl spec check --repo .", "Run the check"],
    ["./bin/agentctl spec studio --repo .", "Open this repository's specs in the console"],
    ["./bin/agentctl skills plan", "Where each default skill is installed"],
    ["./bin/agentctl render --agent all", "Generate portable config"],
    ["./bin/agentctl backup --dry-run", "Preview a redacted backup"],
    ["./bin/agentctl sync", "Plan a sync (no writes)"],
    ["./bin/agentctl platform preflight --json", "Read-only platform preflight"],
    ["./bin/agentctl worktrees list", "Who made each worktree of this repository, and why"]
  ];
  function visit2(address) {
    return () => {
      window.location.hash = address.replace(/^#/u, "");
    };
  }
  function revisit(address) {
    return () => window.location.hash === address ? followAgain(address) : visit2(address)();
  }
  function notesItem(detail, address) {
    return { kind: "go", label: "Prototype notes", detail, run: () => {
      if (!hooks?.showPlace(address, "coverage-notes")) revisit(address)();
    } };
  }
  function go(label, detail, address) {
    return { kind: "go", label, detail, run: visit2(address) };
  }
  function act2(label, detail, run) {
    return { kind: "do", label, detail, run };
  }
  function copyItem(label, detail, text2, mono = false) {
    return { kind: "copy", label, detail, mono, run: (flash2) => void copy(text2(), flash2) };
  }
  function plural2(count, one, many = `${one}s`) {
    return `${count} ${count === 1 ? one : many}`;
  }
  function specList2() {
    const status = peekStatus(store.repo);
    if (status) return status.specs.map(({ file, title, route }) => ({ file, title, route }));
    return (store.specs.get(store.repo)?.specs ?? []).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, route: href("spec", { spec: spec.file }) }));
  }
  function waitingCount() {
    return peekStatus(store.repo)?.counts.signoff.waiting ?? 0;
  }
  function reviewRoute() {
    const next = peekStatus(store.repo)?.next;
    return next?.id === "review" ? next.route : href("spec", { view: "review" });
  }
  function goItems() {
    const catalog = store.catalog;
    const repo = currentRepo();
    const specs = specList2();
    const address = resolveHash(window.location.hash);
    const current = (address.id === "spec" ? shownSpec(specs, address.params) : void 0) ?? specs[0];
    const scoped = (values) => href("spec", { spec: current?.file, ...values });
    const about = current ? current.title : repo?.name ?? "This repository";
    const list = [
      go("Home", repo?.name ?? "This repository", href("home")),
      go("Check details", "The last check, stage by stage", href("home", { details: "check" })),
      ...specs.map((spec) => go(`${spec.title} \xB7 ${spec.file}`, "Spec", spec.route)),
      go("Problems", about, scoped({ tab: "problems" })),
      go("Rules", about, scoped({ tab: "rules" })),
      go("Coverage", about, scoped({ tab: "coverage" })),
      notesItem(about, scoped({ tab: "coverage" }))
    ];
    if (current) list.push(go("Edit source", about, scoped({ view: "source" })), go("Side by side", about, scoped({ view: "split" })));
    const waiting2 = waitingCount();
    if (waiting2) list.push(go(`Review ${plural2(waiting2, "change")}`, peekStatus(store.repo)?.read_only ? "Read each change" : "Read each change, then sign off", reviewRoute()));
    list.push(go("Change", "Worktree, pull request and checks", href("change")));
    if (recoveryOffered()) list.push(go("Backups", "Capture and restore harness configuration", href("backups")));
    const section = (label, name, detail = "Setup") => go(label, detail, href("setup", { section: name }));
    list.push(
      go("Setup", "Get this machine and the repository ready", href("setup")),
      section("Install the verification tools", "tools", catalog ? `Setup \xB7 Toolchains \xB7 ${catalog.toolchains.length}` : "Setup"),
      section("Connect your agents", "agents"),
      section("Add the CI check", "ci"),
      section(catalog ? `Skills \xB7 ${catalog.skills.first_party.length}` : "Skills", "skills"),
      section(catalog ? `Harnesses & MCP \xB7 ${plural2(catalog.harnesses.length, "harness", "harnesses")} \xB7 ${plural2(catalog.mcp_servers.length, "MCP server")}` : "Harnesses & MCP", "harnesses"),
      section(catalog ? `Workflows \xB7 ${plural2(catalog.workflows.length, "pack")}` : "Workflows", "workflows"),
      section("Operate", "operate"),
      section("Worktrees", "worktrees"),
      go(catalog ? `New app \xB7 ${plural2(catalog.blueprints.length, "blueprint")}` : "New app", "Start from a blueprint", href("new")),
      ...store.repos.filter((item) => item.self || item.specs || item.registry || item.id === store.repo).map((item) => go(`Repository \xB7 ${item.name}`, item.display, href("home", { repo: item.id }))),
      { kind: "go", label: "Portable config wizard", detail: "Setup", run: () => {
        window.location.href = "/setup";
      } }
    );
    return list;
  }
  function toggleQuint(spec) {
    const label = Array.from(document.querySelectorAll("label")).find((item) => item.textContent?.trim() === "Show Quint");
    const box = label?.querySelector("input");
    if (box) {
      box.click();
      return;
    }
    localStorage.setItem(QUINT_KEY, localStorage.getItem(QUINT_KEY) === "1" ? "0" : "1");
    visit2(href("spec", { spec: spec ?? void 0, tab: "rules" }))();
  }
  function doItems() {
    const repo = store.repo;
    const status = peekStatus(repo);
    const specs = specList2();
    const address = resolveHash(window.location.hash);
    const onSpec = address.id === "spec";
    const current = (onSpec ? shownSpec(specs, address.params) : void 0) ?? specs[0];
    const rule = onSpec ? address.params.get("rule") : null;
    const list = [];
    if (!store.running.has(repo) && status?.check.state !== "running") list.push(act2("Run check", "Asks first", () => askRunCheck(repo)));
    if (!status?.read_only) list.push(act2("New spec", "Asks first", () => void askNewSpec(repo)));
    if (waitingCount() && !status?.read_only) list.push(act2("Sign off", "Asks first", visit2(`${reviewRoute()}&do=signoff`)));
    if (current && rule) list.push(act2("Edit rule", rule, visit2(href("spec", { spec: current.file, tab: "rules", rule, do: "edit" }))));
    if (current) {
      list.push(
        act2("Edit source", current.title, visit2(href("spec", { spec: current.file, view: "source" }))),
        act2("Try it", current.title, revisit(href("spec", { spec: current.file, tab: "rules", rule: rule ?? void 0, try: "1" })))
      );
    }
    if (onSpec) {
      for (const problem of status?.problems ?? []) {
        if (problem.kind === "rule" && problem.seed && problem.spec === current?.file) list.push(act2("Replay", problem.title, revisit(problem.route)));
      }
    }
    if (!status?.read_only) list.push(act2("Link skills", "Asks first", visit2(href("setup", { section: "agents", do: "link" }))));
    if (!toolsProbing()) {
      list.push(act2("Check tools again", "Setup", () => {
        visit2(href("setup", { section: "tools" }))();
        void checkToolsAgain(repo, true);
      }));
    }
    list.push(act2("Create app", "Start from a blueprint", visit2(href("new"))));
    const operation = (label, detail, kind) => act2(label, detail, () => {
      visit2(href("setup", { section: "operate" }))();
      runOperation(kind);
    });
    list.push(
      operation("Generate portable config", "Asks first", "render"),
      operation("Create redacted backup", "Asks first", "backup"),
      operation("Preview backup", "Read-only", "backup-plan"),
      operation("Run doctor", "Read-only", "doctor"),
      operation("Run fleet smoke", "Read-only", "fleet"),
      operation("Run marketplace audit", "Read-only", "marketplace"),
      act2("Open activity", "This session's jobs", () => toggleDrawer(true))
    );
    if (store.jobs.some((job) => job.status !== "running")) list.push(act2("Clear activity", "This session's finished jobs", () => clearJobs()));
    if (onSpec) list.push(act2(localStorage.getItem(QUINT_KEY) === "1" ? "Hide Quint" : "Show Quint", "Rules", () => toggleQuint(current?.file ?? null)));
    list.push(act2("Change theme", "System, light or dark", () => hooks?.cycleTheme()));
    return list;
  }
  function copyItems() {
    const catalog = store.catalog;
    const repo = currentRepo() ?? { id: "self", display: "." };
    const next = peekStatus(store.repo)?.next;
    const list = [];
    if (next?.command) {
      const command = inRepo(repo, next.command);
      list.push(copyItem("Next step in a terminal", command, () => command));
    }
    for (const [command, detail] of [["agentctl status", "Where this repository stands"], ["agentctl spec check", "Check this repository"], ["agentctl review", "Read each change before signing off"]]) {
      const line2 = inRepo(repo, command);
      list.push(copyItem(line2, detail, () => line2, true));
    }
    if (hooks) {
      const shell2 = hooks;
      list.push(
        copyItem("Copy sync prompt", "For an agent: bring code and specs back in line", () => shell2.syncCopies().prompt),
        copyItem("Claude Code command", "Edits and the check only, no sign-off", () => shell2.syncCopies().claude),
        copyItem("Codex command", "Edits and the check only, no sign-off", () => shell2.syncCopies().codex)
      );
    }
    const commands = new Map(BASE_COMMANDS);
    for (const phase of catalog?.phases ?? []) commands.set(`./bin/${phase.command}`, `${phase.title}: ${phase.gate}`);
    for (const pack of catalog?.workflows ?? []) if (pack.command) commands.set(pack.command, `Workflow \xB7 ${pack.name}`);
    for (const blueprint of catalog?.blueprints ?? []) commands.set(`./bin/${blueprint.command}`, `Blueprint \xB7 ${blueprint.name}`);
    for (const [command, detail] of commands) list.push(copyItem(command, detail, () => command, true));
    return list;
  }
  var open = null;
  function close() {
    if (!open) return;
    const { backdrop, giveBack } = open;
    open = null;
    backdrop.remove();
    giveBack();
  }
  function openPalette() {
    if (open) return;
    const all = [...goItems(), ...doItems(), ...copyItems()];
    const input = h("input", { type: "search", placeholder: "Go to, do or copy\u2026", "aria-label": "Search", autocomplete: "off" });
    const list = h("ul", { class: "palette-list", role: "listbox" });
    let selected = 0;
    let shown2 = all;
    const draw = () => {
      const query = input.value.trim().toLowerCase();
      shown2 = all.filter((item) => !query || `${KIND_LABELS[item.kind]} ${item.label} ${item.detail}`.toLowerCase().includes(query));
      selected = Math.min(selected, Math.max(shown2.length - 1, 0));
      list.replaceChildren(
        ...shown2.map(
          (item, index) => h(
            "li",
            { role: "option", class: index === selected ? "selected" : "", "aria-selected": index === selected ? "true" : "false", onclick: (event) => choose(index, event.currentTarget) },
            h("span", { class: `palette-kind kind-${item.kind === "go" ? "view" : item.kind}` }, KIND_LABELS[item.kind]),
            h("span", { class: item.mono ? "palette-label mono" : "palette-label" }, item.label),
            h("small", null, item.detail)
          )
        )
      );
    };
    const choose = (index, element) => {
      const item = shown2[index];
      if (!item) return;
      if (item.kind === "copy") {
        item.run(element?.querySelector("small") ?? void 0);
        return;
      }
      close();
      item.run();
    };
    const move = (step) => {
      selected = Math.max(0, Math.min(selected + step, shown2.length - 1));
      draw();
      list.children[selected]?.scrollIntoView({ block: "nearest" });
    };
    input.addEventListener("input", () => {
      selected = 0;
      draw();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        move(1);
        event.preventDefault();
      }
      if (event.key === "ArrowUp") {
        move(-1);
        event.preventDefault();
      }
      if (event.key === "Enter") {
        choose(selected, list.children[selected]);
        event.preventDefault();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    const backdrop = h("div", { class: "palette-backdrop", onclick: (event) => {
      if (event.target === backdrop) close();
    } }, h("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" }, input, list, h("footer", null, "Enter to go, do or copy \xB7 Esc to close \xB7 actions ask before they write")));
    open = { backdrop, giveBack: rememberFocus() };
    document.body.appendChild(backdrop);
    draw();
    input.focus();
  }
  function paletteKeys(event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (open) close();
      else openPalette();
      return true;
    }
    if (event.key === "Escape" && open) {
      event.stopImmediatePropagation();
      close();
      return true;
    }
    return false;
  }

  // web/console/src/live-link.ts
  var STREAM_EVENTS = ["check.started", "check.finished", "ready"];
  var STATES = ["connecting", "live", "offline"];
  var MAX_RUNNING = 80;
  function asMessage(value) {
    if (!value || typeof value !== "object") return void 0;
    const item = value;
    if (item.kind === "hello" || item.kind === "retry") return { kind: item.kind };
    if (item.kind === "state" && STATES.includes(item.state)) return { kind: "state", state: item.state };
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
      let asked2;
      try {
        asked2 = lock(hold);
      } catch (error) {
        asked2 = Promise.reject(error);
      }
      asked2.catch(() => {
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
          const wait2 = this.delay + Math.floor((this.options.random ?? Math.random)() * 500);
          this.delay = Math.min(this.delay * 2, this.maxDelay);
          this.retry = setTimeout(() => {
            this.retry = void 0;
            if (!this.stopped) this.connect();
          }, wait2);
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
        const listed2 = data && typeof data === "object" ? data.open : void 0;
        const open2 = new Set(Array.isArray(listed2) ? listed2.map(String) : []);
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
  function repoName2(id) {
    return store.repos.find((repo) => repo.id === id)?.name ?? id;
  }
  function where2(event) {
    return event.source === "console" ? "another console tab" : "a terminal";
  }
  var ALL_STAGES = 10;
  function advisoryFailed(event) {
    const count = event.advisory_failed;
    return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  }
  function headline(event) {
    const stages = event.stages ?? [];
    const advisory = advisoryFailed(event);
    const unpassed = `${advisory} advisory ${advisory === 1 ? "check" : "checks"} did not pass`;
    if (event.status === "stopped") return "stopped before it finished";
    if (stages.length === 0) {
      if (event.source === "console") return "it could not run";
      if (event.status !== "ok") return "a registry check failed";
      return advisory ? unpassed : "no registry check failed";
    }
    const count = (status) => stages.filter((stage) => stage.status === status).length;
    const skipped = stages.filter((stage) => !["ok", "warn", "error"].includes(stage.status)).length;
    if (count("error")) return `${count("error")} failing`;
    if (event.status === "error") return "a check failed";
    if (advisory) return unpassed;
    if (count("warn")) return `${count("warn")} to review`;
    if (skipped) return `No failures \xB7 ${skipped} skipped`;
    return count("ok") === ALL_STAGES ? "All green" : "No failures";
  }
  function drawsStatus() {
    const { id, params } = resolveHash(window.location.hash);
    if (id === "home") return true;
    if (id === "setup") return params.get("section") === "workflows";
    return id === "spec" && !params.get("view") && params.get("tab") === "problems";
  }
  function refreshPicked() {
    const picked = store.repo;
    const redraw = () => {
      if (store.repo === picked) emit(drawsStatus() ? "view" : "chrome");
    };
    loadStatus(picked).then(redraw, redraw);
  }
  function changed(repo, ended) {
    forgetStatus(repo);
    if (ended) store.specs.delete(repo);
    refreshDots();
    emit("chrome");
    if (repo === store.repo) refreshPicked();
  }
  function started(event) {
    if (event.tab === TAB_ID || remote.has(event.run)) return;
    const job = addJob(`Check in ${where2(event)}`, event.repo, event.at);
    remote.set(event.run, { repo: event.repo, job });
    store.running.add(event.repo);
    changed(event.repo, false);
  }
  function finished(event) {
    if (event.tab === TAB_ID) return;
    const known = remote.get(event.run);
    remote.delete(event.run);
    if (known) store.running.delete(event.repo);
    else if (event.status === "stopped") return;
    const job = known?.job ?? addJob(`Check in ${where2(event)}`, event.repo, event.at);
    const verdict = headline(event);
    const tone2 = event.status === "ok" ? advisoryFailed(event) ? "warn" : "ok" : event.status === "stopped" ? "warn" : "error";
    job.status = tone2;
    job.message = event.status === "stopped" ? "Stopped before it finished" : event.next?.action ?? verdict;
    job.finished = event.at;
    toast(
      event.status === "stopped" ? `Check stopped in ${where2(event)} before it finished: ${repoName2(event.repo)}` : `Check finished in ${where2(event)}: ${repoName2(event.repo)} - ${verdict}`,
      tone2
    );
    changed(event.repo, true);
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
    for (const repo of new Set(ended)) changed(repo, true);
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
    link = new LiveLink({ connect: guardStream(openStream), ...sharing(), onState: setState, onEvent: dispatch });
    link.start();
    link.setHidden(document.hidden);
  }
  function cameBack() {
    forgetStatus();
    forgetSetup();
    store.specs.clear();
    refreshDots();
    emit("chrome");
    refreshPicked();
    if (resolveHash(window.location.hash).id === "setup") emit("view");
  }
  function startLive() {
    document.addEventListener("visibilitychange", () => {
      link?.setHidden(document.hidden);
      if (document.hidden) return;
      link?.retryNow();
      cameBack();
    });
    if (typeof EventSource === "undefined") {
      setState("offline");
      return;
    }
    begin();
    window.addEventListener("online", () => link?.retryNow());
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
      chip.title = `${chipLead("This console answers on 127.0.0.1 only.")} ${detail}`;
      label.textContent = `${place} \xB7 ${word}`;
    };
    paint();
    repaintChip = paint;
    return chip;
  }

  // web/console/src/views/agents.ts
  function counted2(count, one, many) {
    return `${count} ${count === 1 ? one : many}`;
  }
  function harnessesSection() {
    const catalog = store.catalog;
    const serverRisk = /* @__PURE__ */ new Map();
    for (const bundle of catalog.bundles) for (const server of bundle.servers) if (bundle.high_risk) serverRisk.set(server, true);
    return {
      title: `Harnesses & MCP \xB7 ${counted2(catalog.harnesses.length, "harness", "harnesses")} \xB7 ${counted2(catalog.mcp_servers.length, "MCP server", "MCP servers")}`,
      lede: "Provider routes, MCP bundles and skills travel between harnesses. Sessions, OAuth state and device identity stay in each app; credential values stay in 1Password.",
      body: [
        h(
          "section",
          { class: "panel" },
          h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Harnesses"), h("h3", null, `${catalog.harnesses.length} agent harnesses`)),
          h("div", { class: "card-grid" }, catalog.harnesses.map((harness2) => h("article", { class: "mini-card" }, h("h4", null, harness2.name), harness2.command ? h("code", null, harness2.command) : null, h("div", { class: "chip-row" }, harness2.capabilities.slice(0, 6).map((capability) => h("span", { class: "chip static" }, capability))))))
        ),
        h(
          "section",
          { class: "panel" },
          h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Capability bundles"), h("h3", null, "What a profile can enable")),
          h("div", { class: "card-grid" }, catalog.bundles.map((bundle) => h("article", { class: `mini-card${bundle.high_risk ? " risk" : ""}` }, h("header", null, h("h4", null, bundle.name), bundle.high_risk ? pill("high risk", "error") : pill("reviewed", "ok")), h("p", { class: "small" }, prose(bundle.description ?? "")), h("div", { class: "chip-row" }, bundle.servers.map((server) => h("span", { class: "chip static" }, server))))))
        ),
        h(
          "section",
          { class: "panel" },
          h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "MCP registry"), h("h3", null, `${catalog.mcp_servers.length} reviewed servers, off until enabled`)),
          h("div", { class: "table-wrap" }, h("table", { class: "table" }, h("thead", null, h("tr", null, ["Server", "Transport", "State", "Capability", "Clients"].map((label) => h("th", null, label)))), h("tbody", null, catalog.mcp_servers.map((server) => h("tr", null, h("td", null, h("strong", null, server.name), serverRisk.get(server.id) ? pill("high risk", "error") : null, h("small", null, server.owner)), h("td", { class: "mono" }, server.transport), h("td", null, pill(server.state.replaceAll("_", " "), server.state === "opt_in" ? "info" : "muted")), h("td", null, server.capability || "\u2014"), h("td", { class: "small" }, server.clients.join(", ")))))))
        ),
        h(
          "section",
          { class: "panel" },
          h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Providers"), h("h3", null, "Model and companion routes")),
          h("div", { class: "table-wrap" }, h("table", { class: "table" }, h("thead", null, h("tr", null, ["Provider", "Class", "Credential reference", "Primary clients"].map((label) => h("th", null, label)))), h("tbody", null, catalog.providers.map((provider) => h("tr", null, h("td", null, h("strong", null, provider.name)), h("td", null, pill(provider.class, provider.class === "companion" ? "accent" : "muted")), h("td", { class: "mono small" }, provider.env || provider.endpoint_env || "\u2014"), h("td", { class: "small" }, provider.clients.join(", "))))))),
          h("p", { class: "muted small" }, "Only environment variable names are shown; values never reach the browser.")
        )
      ]
    };
  }

  // web/console/src/views/skills.ts
  var HARNESS_ORDER = ["claude", "codex", "opencode", "gemini", "copilot", "hermes", "openclaw", "pi", "vscode", "antigravity", "aider-desk", "chatgpt"];
  var harness = localStorage.getItem("ci-agent-sync.console.harness") || "claude";
  var plan;
  var HARDENING = ["bug-review", "make-it-secure", "make-it-faster", "make-it-better", "make-it-complete"];
  var choices = /* @__PURE__ */ new Map();
  var linked;
  window.addEventListener("hashchange", () => linked = void 0);
  function choiceFor(repo) {
    let choice = choices.get(repo);
    if (!choice) choices.set(repo, choice = { agents: /* @__PURE__ */ new Set(["claude", "codex"]), guardrails: false });
    return choice;
  }
  function repoName3(id) {
    return store.repos.find((repo) => repo.id === id)?.name ?? "the repository";
  }
  function writes2(op) {
    return op.status === "create" || op.status === "upgrade";
  }
  function linkedSaid(result) {
    const kept = result.ops.filter((op) => op.status === "kept").length;
    if (!kept) return ["Skills linked", "ok"];
    const paths = kept === 1 ? "1 path kept as it is" : `${kept} paths kept as they are`;
    return [result.ops.some(writes2) ? `Skills linked; ${paths}` : `Nothing new was linked: ${paths}`, "warn"];
  }
  function installFor(skill) {
    return (skill.installs[harness] || "").replace("{commit}", "<reviewed-commit-sha>");
  }
  function skillCard(skill, focused) {
    const step = installFor(skill);
    return h(
      "article",
      { class: `skill${focused ? " highlight" : ""}`, id: `skill-${skill.id}`, tabindex: focused ? "-1" : void 0, "data-scroll-target": focused, "data-landing": focused },
      h("header", null, h("h3", null, skill.name), HARDENING.includes(skill.id) ? pill(`hardening ${HARDENING.indexOf(skill.id) + 1}/5`, "accent") : null),
      h("p", null, prose(skill.purpose)),
      skill.load_when ? h("p", { class: "muted small clamp", title: skill.load_when }, h("span", { class: "label" }, "Load when "), prose(skill.load_when)) : null,
      h("p", { class: "muted small mono" }, `${skill.path} \xB7 ${skill.lines} lines`),
      step ? commandLine(step) : h("p", { class: "muted small" }, `No reviewed install step for ${harness}.`)
    );
  }
  async function askLinkSkills(repo = store.repo, options = {}) {
    const choice = choiceFor(repo);
    if (options.onlyIfNeeded) {
      const needed = await api.linkPlan(repo, [...choice.agents], choice.guardrails).then((result) => result.status !== "error" && !result.read_only && result.ops.some(writes2), () => false);
      if (!needed || store.repo !== repo) return;
    }
    const answer = confirmDialog("Link skills into this repository?", h("p", null, "Creates symlinks from ", h("strong", null, repoName3(repo)), " to this store's skills, a CLAUDE.md that imports AGENTS.md, and a managed .gitignore block. The links are recorded in .agent-configs/managed.local.json, the rest in .agent-configs/managed.json. Existing files and folders, and files you edited, are never replaced."), "Link skills");
    options.onOpen?.();
    if (!await answer) return;
    try {
      const result = await track("Link skills", () => api.link(repo, [...choice.agents], choice.guardrails), (value) => `${value.ops.filter(writes2).length} change(s) for ${value.agents.join(", ")}`, repo);
      linked = { repo, result };
      toast(...linkedSaid(result));
      forgetSetup();
      forgetStatus(repo);
      refreshDots();
      emit();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  }
  async function linkPanel(repo) {
    const choice = choiceFor(repo);
    const display = store.repos.find((item) => item.id === repo)?.display ?? ".";
    const out = h("div", { class: "link-plan" });
    const apply = h("button", { class: "primary-button", type: "button", "data-focus": "link-skills", onclick: () => void askLinkSkills(repo) }, "Link skills");
    const refused = h("p", { class: "check-notice tone-warn" });
    refused.hidden = true;
    const show2 = (result) => {
      apply.disabled = result.read_only !== void 0;
      refused.hidden = result.read_only === void 0;
      refused.textContent = result.read_only ?? "";
      out.replaceChildren(
        h("ul", { class: "op-list" }, result.ops.map((op) => h("li", null, pill(op.status, op.status === "present" ? "ok" : writes2(op) ? "info" : op.status === "kept" ? "warn" : "muted"), h("code", null, op.path), h("small", null, op.detail))))
      );
    };
    const refresh = async () => {
      try {
        show2(await api.linkPlan(repo, [...choice.agents], choice.guardrails));
      } catch (error) {
        out.textContent = error instanceof Error ? error.message : String(error);
      }
    };
    const box = (agent) => h("label", { class: "check" }, h("input", { type: "checkbox", "data-focus": `agent:${agent}`, checked: choice.agents.has(agent), onchange: (event) => {
      event.target.checked ? choice.agents.add(agent) : choice.agents.delete(agent);
      void refresh();
    } }), agent);
    const guardrails = h("label", { class: "check" }, h("input", { type: "checkbox", "data-focus": "guardrails", checked: choice.guardrails, onchange: (event) => {
      choice.guardrails = event.target.checked;
      void refresh();
    } }), "Claude guardrails");
    if (linked?.repo === repo) show2(linked.result);
    else await refresh();
    return h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Project links"), h("h3", null, `One reviewed copy for every agent in ${repoName3(repo)}`)),
      h("div", { class: "row wrap" }, ["claude", "codex", "gemini", "opencode", "cursor"].map(box), guardrails, apply),
      refused,
      out,
      commandLine(`./bin/agentctl skills link --repo ${shellPath(display)}`)
    );
  }
  async function agentsSection() {
    return {
      title: "Connect your agents",
      lede: "Symlinks the first-party skills into each harness's project folder, so Claude Code, Codex and the rest read the same files from this store. The plan below changes nothing until you link.",
      body: await linkPanel(store.repo)
    };
  }
  async function presenceMatrix() {
    plan ?? (plan = (await api.skillsPlan()).rows);
    const skills = [...new Set(plan.map((row) => row.skill))];
    const harnesses = HARNESS_ORDER.filter((id) => plan.some((row) => row.harness === id));
    return h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "On this machine"), h("h3", null, "Default skills and packs by harness")),
      h("div", { class: "table-wrap" }, h("table", { class: "table matrix" }, h("thead", null, h("tr", null, h("th", null, "Skill"), harnesses.map((id) => h("th", null, id)))), h("tbody", null, skills.map((skill) => h("tr", null, h("td", null, skill), harnesses.map((id) => {
        const row = plan.find((item) => item.skill === skill && item.harness === id);
        return h("td", { title: row?.action || row?.status }, row ? pill(row.status.replace("_", " "), statusTone(row.status === "manual_check" ? "info" : row.status)) : "");
      })))))),
      h("p", { class: "muted small" }, "Read-only: the plan never installs. Hover a cell for the reviewed install step.")
    );
  }
  async function skillsSection(params) {
    const catalog = store.catalog;
    const focus = params.get("skill");
    const select = h("select", { "aria-label": "Harness", "data-focus": "harness", onchange: (event) => {
      harness = event.target.value;
      localStorage.setItem("ci-agent-sync.console.harness", harness);
      emit();
    } }, HARNESS_ORDER.map((id) => h("option", { value: id, selected: id === harness }, id)));
    const matrix = await presenceMatrix();
    return {
      title: `Skills \xB7 ${catalog.skills.first_party.length}`,
      lede: "Open Agent Skills that every harness reads. Installs stay audit-first: read the SKILL.md, pin the commit you reviewed, then install or link.",
      controls: h("label", { class: "inline-select" }, "Install for ", select),
      // A skill's own address lands on its card (once, as every address does).
      landsOnRow: catalog.skills.first_party.some((skill) => skill.id === focus),
      body: [
        h("div", { class: "skill-grid" }, catalog.skills.first_party.map((skill) => skillCard(skill, focus === skill.id))),
        matrix,
        h(
          "section",
          { class: "panel" },
          h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Upstream"), h("h3", null, "Default skills and reviewed packs")),
          h("ul", { class: "plain" }, catalog.skills.defaults.map((skill) => h("li", null, h("strong", null, skill.id), ` \xB7 ${skill.repository} @ ${skill.pinned_commit.slice(0, 10)} \xB7 ${skill.license}`, h("small", null, skill.purpose))), catalog.skills.packs.map((pack) => h("li", null, h("strong", null, pack.id), ` \xB7 ${pack.included} included, ${pack.excluded} excluded \xB7 ${pack.repository} @ ${pack.pinned_commit.slice(0, 10)}`, h("small", null, pack.purpose))))
        )
      ]
    };
  }

  // web/console/src/views/workflows.ts
  var WRITES2 = {
    false: ["read-only", "ok"],
    false_until_confirmed: ["writes after confirmation", "warn"],
    true: ["writes, ledger required", "error"]
  };
  var PHASE_PILLS = {
    done: ["Done", "ok"],
    todo: ["Not yet", "muted"],
    warn: ["Needs review", "warn"],
    error: ["Failing", "error"]
  };
  function phaseStates(status, generated) {
    const stage = (id) => status?.check.last?.stages.find((line2) => line2.stage === id)?.status;
    const ofStages = (...ids) => {
      const statuses2 = ids.map(stage);
      if (statuses2.includes("error")) return "error";
      if (statuses2.includes("warn")) return "warn";
      return statuses2.every((item) => item === "ok") ? "done" : "todo";
    };
    const counts = status?.counts;
    const issues = status?.problems.some((problem) => problem.kind === "issue");
    const signoff = counts?.signoff;
    const signed = Boolean(signoff?.lock || signoff?.accepted);
    const pending3 = Boolean(signoff?.waiting || signoff?.unaccepted);
    return {
      idea: counts?.stories.total ? "done" : "todo",
      spec: issues ? "error" : counts?.rules.total ? "done" : "todo",
      verify: ofStages("model", "always", "sometimes", "replay"),
      generate: generated ? "done" : "todo",
      build: ofStages("types", "tests", "traces"),
      review: signed ? pending3 ? "warn" : "done" : "todo",
      accept: signed && !pending3 ? "done" : "todo",
      ship: "todo"
    };
  }
  function packs() {
    return h(
      "div",
      { class: "workflow-list" },
      store.catalog.workflows.map((pack) => {
        const [label, tone2] = WRITES2[pack.writes] ?? [pack.writes, "muted"];
        return h(
          "article",
          { class: "workflow" },
          h("header", null, h("h3", null, pack.name), pill(label, tone2)),
          h("ol", { class: "sequence" }, pack.sequence.map((step) => h("li", null, step.replaceAll("-", " ")))),
          h("div", { class: "meta" }, pack.profiles.length ? h("span", null, h("span", { class: "label" }, "Profiles "), pack.profiles.join(", ")) : null, pack.bundles.length ? h("span", null, h("span", { class: "label" }, "Bundles "), pack.bundles.join(", ")) : null, pack.output ? h("span", null, h("span", { class: "label" }, "Output "), pack.output) : null),
          pack.requires.length ? h("div", { class: "chip-row" }, h("span", { class: "label" }, "Requires"), pack.requires.map((item) => h("span", { class: "chip static" }, item.replaceAll("_", " ")))) : null,
          pack.command ? commandLine(pack.command) : null
        );
      })
    );
  }
  function timeline(status, focus) {
    const catalog = store.catalog;
    const states = phaseStates(status, Boolean(currentRepo()?.gen));
    const skillName = new Map(catalog.skills.first_party.map((skill) => [skill.id, skill.name]));
    return h(
      "ol",
      { class: "timeline" },
      catalog.phases.map((phase, index) => {
        const state = states[phase.id] ?? "todo";
        const [label, tone2] = PHASE_PILLS[state];
        return h(
          "li",
          // The address of a phase lands on it once, when it is followed, never on a redraw.
          { class: `timeline-step state-${state}${focus === phase.id ? " focused" : ""}`, id: `phase-${phase.id}`, tabindex: focus === phase.id ? "-1" : void 0, "data-scroll-target": focus === phase.id, "data-landing": focus === phase.id },
          h("div", { class: "timeline-mark" }, String(index + 1).padStart(2, "0")),
          h(
            "div",
            { class: "timeline-body" },
            h("div", { class: "timeline-title" }, h("h4", null, phase.title), pill(label, tone2)),
            h("p", null, h("span", { class: "label" }, "Gate "), prose(phase.gate)),
            h("p", { class: "muted" }, h("span", { class: "label" }, "Output "), prose(phase.output)),
            commandLine(`./bin/${phase.command}`),
            h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), phase.skills.map((id) => h("a", { class: "chip", href: href("setup", { section: "skills", skill: id }) }, skillName.get(id) ?? id)))
          )
        );
      })
    );
  }
  async function workflowsSection(params) {
    const catalog = store.catalog;
    const focus = params.get("phase");
    const status = await loadStatus(store.repo).catch(() => void 0);
    return {
      title: `Workflows \xB7 ${catalog.workflows.length} packs`,
      lede: "A portable task vocabulary. A harness may render a pack as a skill, prompt or command, but it keeps the approval policy.",
      landsOnRow: catalog.phases.some((phase) => phase.id === focus),
      body: [
        packs(),
        h(
          "section",
          { class: "panel" },
          h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Delivery"), h("h3", null, "Delivery phases")),
          h("p", { class: "muted" }, "Eight phases, each with a command and a gate. Agents follow the same path through the skills listed on each step. Run the check from Home."),
          timeline(status, focus)
        )
      ]
    };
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
  async function worktreesSection() {
    const repo = currentRepo();
    const name = repo?.name ?? "this repository";
    const section = (body) => ({
      title: "Worktrees",
      lede: ["Every worktree of ", h("strong", null, name), ", with the agent that made it and why. Agents record their worktrees with ", h("code", null, "agentctl worktrees add"), "; this view only reads."],
      body
    });
    let payload;
    try {
      payload = await api.worktrees(store.repo);
    } catch (error) {
      return section(emptyState("The worktrees could not be listed", error instanceof Error ? error.message : String(error)));
    }
    const repoFlag = repo && !repo.self ? ` --repo ${shellPath2(repo.display)}` : "";
    const folder = repo?.self ? "CI-Agent-Sync" : repo?.name ?? "repo";
    const add = `./bin/agentctl worktrees add ../${folder}-<task>${repoFlag} --branch <owner>/<task> --agent claude-code --why "<what it is for, in one line>"`;
    const summary2 = payload.summary;
    return section([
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
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "New worktree"), h("h3", null, "One task, one worktree, one branch")),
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
    ]);
  }

  // web/console/src/views/setup.ts
  var SECTIONS = {
    tools: { name: "Toolchains", open: () => toolsSection() },
    agents: { name: "Connect your agents", open: () => agentsSection() },
    skills: { name: "Skills", open: (params) => skillsSection(params) },
    harnesses: { name: "Harnesses & MCP", open: () => harnessesSection() },
    ci: { name: "CI check", open: (_params, setup2) => ciSection(setup2) },
    workflows: { name: "Workflows", open: (params) => workflowsSection(params) },
    operate: { name: "Operate", open: () => operateSection() },
    worktrees: { name: "Worktrees", open: () => worktreesSection() }
  };
  var STEP_MARKS2 = {
    done: { glyph: "\u2713", tone: "ok", word: "Done" },
    todo: { glyph: "\u25CB", tone: "muted", word: "To do" },
    error: { glyph: "\u2717", tone: "error", word: "Problem" }
  };
  function head2(setup2) {
    const name = setup2?.repo.name ?? currentRepo()?.name ?? "this repository";
    return h(
      "header",
      { class: "view-head" },
      h("div", null, h("h1", null, "Setup"), h("p", { class: "lede" }, `Get this machine and ${name} ready for spec-first work.`)),
      setup2 ? h("p", { class: "muted setup-progress" }, `${setup2.label} done`) : null
    );
  }
  function stepActions(setup2, step, open2, readOnly) {
    if (step.id === "tools") {
      const probing2 = toolsProbing();
      return h(
        "div",
        { class: "row wrap" },
        h("a", { class: "secondary-button", href: href("setup", { section: "tools" }), "data-focus": "show-tools" }, "Show tools"),
        h("button", { class: "secondary-button", type: "button", "data-focus": "check-tools", disabled: probing2, onclick: () => void checkToolsAgain(setup2.repo.id, open2 === "tools") }, probing2 ? "Checking\u2026" : "Check again")
      );
    }
    if (step.id !== "agents") return null;
    return h(
      "div",
      { class: "row wrap" },
      // A read-only repository takes no skill link; the step's own name still opens the section.
      step.state === "done" || readOnly ? null : h("a", { class: "secondary-button", href: href("setup", { section: "agents" }), "data-focus": "link-agents" }, "Link skills"),
      h("a", { class: "link-button", href: href("setup", { section: "skills" }) }, "Skills"),
      h("span", { class: "muted", "aria-hidden": "true" }, "\xB7"),
      h("a", { class: "link-button", href: href("setup", { section: "harnesses" }) }, "Harnesses & MCP")
    );
  }
  function checklist(setup2, open2, readOnly) {
    return h(
      "ol",
      { class: "checklist" },
      setup2.steps.map((step, index) => {
        const mark = STEP_MARKS2[step.state];
        const command = step.state !== "done" && step.command ? step.scope === "machine" ? step.command : inRepo(setup2.repo, step.command) : void 0;
        return h(
          "li",
          { class: `setup-row state-${step.state}` },
          h("span", { class: `dot glyph tone-${mark.tone}`, "aria-hidden": "true" }, mark.glyph),
          h("span", { class: "setup-number", "aria-hidden": "true" }, String(index + 1)),
          h(
            "div",
            { class: "setup-words" },
            h(
              "div",
              { class: "setup-title" },
              h("p", null, h("a", { href: step.route, "data-focus": `setup:${step.id}` }, step.label), h("span", { class: "sr-only" }, ` ${mark.word}`), step.optional ? h("span", { class: "muted" }, " \xB7 Optional") : null),
              h("span", { class: "muted small setup-scope" }, step.scope === "machine" ? "This machine" : setup2.repo.name)
            ),
            h("p", { class: "muted" }, step.detail),
            command ? commandLine(command) : null,
            stepActions(setup2, step, open2, readOnly)
          )
        );
      })
    );
  }
  function checklistFailed(error) {
    const missing = error instanceof ApiError && error.status === 404;
    return h(
      "div",
      { class: "empty error" },
      h("strong", null, "The checklist did not load."),
      h("p", null, error instanceof Error ? error.message : String(error)),
      missing ? restartHelp() : null,
      h("button", { class: "secondary-button", type: "button", "data-focus": "retry", onclick: () => {
        forgetSetup();
        emit();
      } }, "Try again")
    );
  }
  function more(open2) {
    const link2 = (section, label) => h("a", { href: href("setup", { section }), "aria-current": open2 === section ? "true" : void 0 }, label);
    const dot = () => h("span", { class: "muted", "aria-hidden": "true" }, "\xB7");
    return h("nav", { class: "setup-more", "aria-label": "More" }, h("strong", null, "More"), link2("workflows", "Workflows"), dot(), link2("operate", "Operate"), dot(), link2("worktrees", "Worktrees"), dot(), h("a", { href: "/setup" }, "Portable config wizard"));
  }
  function ciSection(setup2) {
    const step = setup2?.steps.find((item) => item.id === "ci");
    return {
      title: "CI check",
      lede: "A workflow that runs the spec check. The console never writes it.",
      body: setup2 && step ? [
        h("p", null, step.detail),
        step.command ? [h("p", { class: "muted small" }, "Add or update it in a terminal:"), commandLine(inRepo(setup2.repo, step.command))] : null,
        h("p", { class: "muted small" }, "See what it would change:"),
        commandLine(inRepo(setup2.repo, step.check))
      ] : h("p", { class: "muted" }, "The checklist did not load.")
    };
  }
  async function openSection(id, section, params, setup2) {
    let parts;
    try {
      parts = await section.open(params, setup2);
    } catch (error) {
      parts = { title: section.name, body: emptyState(`${section.name} could not load`, error instanceof Error ? error.message : String(error)) };
    }
    return h(
      "section",
      // The address of a section lands on it once, when it is followed.
      { class: "setup-section", id: `setup-${id}`, "aria-labelledby": `setup-${id}-title`, "data-scroll-target": !parts.landsOnRow },
      h("header", { class: "section-head" }, h("h2", { id: `setup-${id}-title`, tabindex: "-1", "data-landing": "" }, parts.title), parts.controls ? h("div", { class: "head-actions" }, parts.controls) : null),
      parts.lede ? h("p", { class: "muted section-lede" }, parts.lede) : null,
      parts.body
    );
  }
  function setupPending() {
    return h("div", { class: "view setup" }, head2(void 0), h("div", { class: "loading" }, "Loading\u2026"));
  }
  async function setupView(params) {
    const id = store.repo;
    const open2 = params.get("section") ?? "";
    const section = Object.hasOwn(SECTIONS, open2) ? SECTIONS[open2] : void 0;
    const status = loadStatus(id).catch(() => peekStatus(id));
    let setup2 = toolsProbing() ? peekSetup(id) : void 0;
    let problem;
    if (!setup2) {
      try {
        setup2 = await loadSetup(id);
      } catch (error) {
        problem = error;
      }
    }
    const readOnly = (await status)?.read_only !== void 0;
    const body = section ? await openSection(open2, section, params, setup2) : null;
    return h(
      "div",
      { class: "view setup" },
      head2(setup2),
      setup2 ? checklist(setup2, open2, readOnly) : checklistFailed(problem),
      more(open2),
      body,
      h("div", { class: "quiet-note" }, h("strong", null, "Privacy boundary. "), inHub() ? HUB_PRIVACY_NOTE : "This console listens on loopback only. Credential values stay in 1Password, native sessions stay in each app, and every write needs your confirmation and the page token.")
    );
  }

  // web/console/src/views/change.ts
  var tones = {
    Passed: "ok",
    Failed: "error",
    Running: "info",
    Queued: "info",
    Skipped: "muted",
    Neutral: "muted",
    Cancelled: "warn",
    Unknown: "warn"
  };
  function external(label, url) {
    return h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label);
  }
  function checkList(checks) {
    return h("ul", { class: "op-list" }, checks.map((check2) => {
      const name = [check2.workflow, check2.name].filter(Boolean).join(" / ");
      const status = check2.cancelledBeforeAssignment ? "Cancelled before runner assignment" : check2.queueMinutes ? `Queued for ${check2.queueMinutes} min` : check2.status;
      return h(
        "li",
        null,
        pill(status, check2.queueMinutes ? "warn" : tones[check2.status]),
        check2.url ? external(name, check2.url) : h("span", null, name)
      );
    }));
  }
  function checksView(evidence) {
    if (evidence.state !== "found") return h("p", { class: "muted", role: "status" }, evidence.message);
    return h(
      "div",
      { class: "change-checks" },
      h("p", null, external(evidence.title, evidence.url)),
      h(
        "p",
        { class: "muted small" },
        evidence.matches ? "Checks for this commit " : "Checks for a different commit ",
        h("code", null, evidence.commit.slice(0, 12))
      ),
      evidence.issues.length ? h(
        "ul",
        { class: "op-list", "aria-label": "Linked issues" },
        evidence.issues.map((issue) => h("li", null, external(issue.title, issue.url)))
      ) : null,
      h("h3", null, "Checks"),
      evidence.checks.length ? checkList(evidence.checks) : h("p", { class: "muted" }, "GitHub has no check results for this pull request yet.")
    );
  }
  function workflowRunsView(runs, title) {
    return h(
      "div",
      null,
      h("h3", null, `${title} workflow runs`),
      h("p", { class: "muted small" }, "Runs on the worktree commit ", h("code", null, runs.commit.slice(0, 12))),
      runs.checks?.length ? checkList(runs.checks) : h(
        "p",
        { class: "muted" },
        runs.checks === null ? `${title} workflow runs could not be loaded.` : `No ${title.toLowerCase()} workflow runs for this commit.`
      )
    );
  }
  function localView(change, repo, title) {
    const dirty2 = change.dirty === null ? "Worktree status unavailable" : change.dirty ? "Uncommitted changes" : "Clean worktree";
    const handoff = [
      `Repository: ${title}`,
      `Branch: ${change.branch ?? "Detached HEAD"}`,
      `Commit: ${change.commit}`,
      `Worktree: ${dirty2}`,
      ...change.playbook ? [`Verification: ${change.playbook}`] : []
    ].join("\n");
    const copyButton = h("button", { class: "secondary-button", type: "button", onclick: () => copy(handoff, copyButton) }, "Copy worktree details");
    const evidence = h("div", { class: "change-checks", "aria-live": "polite" });
    const load2 = h("button", { class: "secondary-button", type: "button", onclick: async () => {
      load2.disabled = true;
      mount(evidence, h("p", { class: "muted" }, "Loading GitHub evidence\u2026"));
      try {
        const result = await changeEvidence(repo, true);
        mount(
          evidence,
          result.pullRequest ? checksView(result.pullRequest) : null,
          result.manualRuns ? workflowRunsView(result.manualRuns, "Manual") : null,
          result.scheduledRuns ? workflowRunsView(result.scheduledRuns, "Scheduled") : null,
          result.pushRuns ? workflowRunsView(result.pushRuns, "Branch push") : null
        );
      } catch (error) {
        mount(evidence, h("p", { role: "alert" }, error instanceof Error ? error.message : String(error)));
      } finally {
        load2.disabled = false;
      }
    } }, "Load GitHub checks");
    return h(
      "div",
      { class: "view change-workbench" },
      h("header", { class: "view-head" }, h("div", null, h("h1", null, "Change"), h("p", { class: "muted" }, title))),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("h2", null, "Worktree")),
        h(
          "dl",
          { class: "change-facts" },
          h("dt", null, "Branch"),
          h("dd", null, change.branch ?? "Detached HEAD"),
          h("dt", null, "Commit"),
          h("dd", null, h("code", null, change.commit)),
          h("dt", null, "Status"),
          h("dd", null, dirty2)
        ),
        h("div", { class: "row wrap" }, copyButton, h("a", { class: "link-button", href: href("setup", { section: "worktrees" }) }, "Manage worktrees"))
      ),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("h2", null, "Pull request and checks")),
        !inHub() && change.actions ? h("div", null, load2) : null,
        evidence,
        h(
          "div",
          { class: "row wrap" },
          change.actions ? external("GitHub Actions", change.actions) : null,
          change.playbook ? external("Repository verification guide", change.playbook) : null,
          h("a", { class: "link-button", href: href("home") }, "Specification checks")
        )
      )
    );
  }
  async function changeView() {
    const repo = store.repo;
    return localView(await changeEvidence(repo), repo, currentRepo()?.name ?? "This repository");
  }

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
    const ok = await confirmDialog(`New ${blueprint.name}`, h("div", null, h("p", null, "Copies the blueprint into a new, empty folder in your workspace and replaces its name. Nothing is installed or run."), input, preview), "Create app");
    if (!ok || !input.value.trim()) return;
    try {
      const result = await track(`Scaffold ${blueprint.id}`, () => api.scaffold(blueprint.id, input.value.trim()));
      toast(result.message, result.status === "warn" ? "warn" : "ok");
      const steps = result.next_steps.join("\n");
      await confirmDialog("App created", h("div", null, h("p", null, `${result.files.length} files in `, h("code", null, result.target), ...prose(`. ${inHub() ? HUB_NEXT_STEPS_LEAD : "Next, in a terminal:"}`)), commandBlock(steps, "Next steps")), "Done");
      await reloadRepos();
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
      h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), blueprint.skills.map((id) => h("a", { class: "chip", href: href("setup", { section: "skills", skill: id }) }, id))),
      h("div", { class: "chip-row" }, h("span", { class: "label" }, "Phases"), blueprint.pipeline.map((phase) => h("a", { class: "chip", href: href("setup", { section: "workflows", phase }) }, phase))),
      commandLine(`./bin/${blueprint.command.replace("<dir>", "../my-app")}`),
      h("footer", null, h("button", { class: "primary-button", type: "button", onclick: () => void scaffoldFlow(blueprint) }, "Create app"), promptButton)
    );
  }
  function newAppView() {
    const blueprints = store.catalog.blueprints;
    return h(
      "div",
      { class: "view" },
      h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "New app"), h("h1", null, "Start a privacy-first app"), h("p", { class: "lede" }, "Each blueprint copies into a new folder in your workspace. Nothing is installed or run."))),
      blueprints.length ? h("div", { class: "blueprint-grid" }, blueprints.map(card)) : emptyState("No blueprints", "Add one to integrations/blueprints.yaml."),
      h("div", { class: "quiet-note" }, h("strong", null, "From a terminal: "), h("code", null, "./bin/agentctl new list"), " shows every blueprint; without ", h("code", null, "--apply"), " it only lists the files it would write.")
    );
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
    const changed3 = [];
    lines.forEach((line2, index) => {
      if (line2.op !== " ") changed3.push(index);
    });
    if (changed3.length === 0) return [];
    const hunks = [];
    let from = Math.max(0, changed3[0] - context);
    let to = Math.min(lines.length, changed3[0] + context + 1);
    let previousEnd = 0;
    for (const index of changed3.slice(1)) {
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
    let shown2 = 0;
    for (const hunk of hunks) {
      if (hunk.skippedBefore) body.appendChild(unchanged(hunk.skippedBefore));
      for (const line2 of hunk.lines) body.appendChild(lineRow(line2));
      shown2 += hunk.skippedBefore + hunk.lines.length;
    }
    if (lines.length > shown2) body.appendChild(unchanged(lines.length - shown2));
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
  holdsUnsaved(() => [...drafts.values()].some(dirty));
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
    const close2 = async () => {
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
      const readOnly = peekStatus(repo)?.read_only;
      if (readOnly) {
        toast(readOnly, "warn");
        return;
      }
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
      const notice2 = draft.notice;
      if (!notice2) return null;
      const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(draft.text, copyButton) }, "Copy my text");
      return h(
        "div",
        { class: `rule-notice tone-${notice2.tone}`, role: notice2.tone === "info" ? "status" : "alert" },
        h("p", null, notice2.message),
        notice2.conflict ? h(
          "div",
          { class: "row wrap" },
          h("button", { class: "secondary-button", type: "button", onclick: () => void reload(true) }, "Keep my text"),
          h("button", { class: "secondary-button", type: "button", onclick: () => void reload(false) }, "Use the file's version"),
          copyButton
        ) : notice2.tone === "error" ? h("div", { class: "row wrap" }, copyButton) : null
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
      const readOnly = peekStatus(repo)?.read_only;
      return h(
        "div",
        { class: "rule-editor" },
        readOnly ? h("p", { class: "rule-notice tone-warn" }, readOnly) : null,
        noticeView(draft),
        area,
        h("div", { class: "rule-editor-bar" }, status, h(
          "div",
          { class: "row" },
          h("button", { class: "secondary-button", type: "button", onclick: () => void close2() }, "Cancel"),
          h("button", { class: "primary-button", type: "button", disabled: readOnly !== void 0, onclick: () => void save() }, "Save rule")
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
        if (!list.children.length) notice2.remove();
      } }, "Discard");
      const item = h("li", { class: "row wrap" }, h("strong", null, draft.heading), dirty(draft) ? pill("unsaved draft", "warn") : null, copyButton, discard);
      list.appendChild(item);
    }
    const notice2 = h("div", { class: "rule-notice tone-warn", role: "status" }, h("p", null, "These rules are no longer in the file under the same heading, so their editors closed. Copy your text and paste it into the rule where it belongs."), list);
    return notice2;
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
    const marked = here && highlight === group.key;
    return h(
      "li",
      // The marked section takes the keyboard when its address is followed.
      { class: `finding${marked ? " highlight" : ""}`, ...here ? { id: `rule-${encodeURIComponent(group.key)}` } : {}, ...marked ? { tabindex: "-1" } : {} },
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
      if (payload.review.lockPresent) parts.push(emptyState("Nothing to review", "Every story, rule and contract in this repository matches its signed-off fingerprint."));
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
  holdsUnsaved(() => [...drafts2.values()].some((draft) => draft.text !== draft.loaded));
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
    const readOnly = peekStatus(repo)?.read_only;
    const status = h("span", { class: "muted small" });
    const notice2 = h("div", { class: "source-notice-slot" });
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
      save.disabled = stale() || readOnly !== void 0;
      drawNotice();
    }
    function drawNotice() {
      const draft = drafts2.get(key);
      if (!draft || !stale()) {
        mount(notice2);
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
        notice2,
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
              area.focus({ preventScroll: true });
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
    return h("div", { class: "source" }, readOnly ? h("p", { class: "rule-notice tone-warn" }, readOnly) : null, notice2, h("div", { class: "source-bar" }, status, h("div", { class: "row" }, discard, save)), area);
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
    const link2 = (label, href2, focus) => h("a", { class: "secondary-button", href: href2, "data-focus": `${focus}:${problem.id}`, onclick: (event) => followAgain(href2, event) }, label);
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
  function lastCheck2(screen, status) {
    const check2 = status.check;
    if (check2.state === "running") return h("p", { class: "muted" }, "Checking\u2026");
    if (!check2.last) return h("div", { class: "row wrap" }, h("span", { class: "muted" }, "Not checked yet."), h("a", { class: "secondary-button", href: "#/home?do=run-check", "data-focus": "run-check" }, "Run check"));
    const rules = screen.entry ? specStatusOf(status, screen.entry.file)?.rules : void 0;
    const held = rules?.total ? `: ${rules.hold} of ${rules.total} ${rules.total === 1 ? "rule holds" : "rules hold"}` : "";
    return h("p", { class: "muted" }, `Checked ${ago(check2.last.at)}${held}.`, check2.stale ? " From a check before the specs changed." : "");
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
          const href2 = specHref({ spec: selected, view: "review", rule: group.key });
          return h(
            "li",
            null,
            h("span", { class: "waiting-kinds" }, group.kinds.map((kind) => pill(kind, kind === "declassify" ? "error" : "warn"))),
            h("a", { href: href2, "data-focus": `waiting:${group.spec ?? ""}#${group.key}` }, sectionTitle(group, group.spec === void 0 || loaded.has(group.spec)))
          );
        })
      )
    );
  }
  function problemsTab(screen) {
    const { mine, shared } = problemsOf(screen);
    const status = screen.status();
    const parts = [];
    if (!status) parts.push(h("p", { class: "muted problems-unknown" }, `${mine.length || shared.length ? "Other problems" : "Problems"} are unknown until the status loads.`));
    else if (screen.entry ? !mine.length : !shared.length) parts.push(h("p", { class: "problems-none" }, screen.entry ? "Nothing to fix in this spec." : "Nothing to fix in this repository."));
    if (!mine.length && !shared.length && status) parts.push(lastCheck2(screen, status));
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
    const response = await fetch(`/api/console/simulate?${query.toString()}`, { headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }), cache: "no-store" });
    if (signedOut(response)) return { status: response.status, body: { status: "error", message: "Sign in required" } };
    const text2 = await response.text();
    try {
      const body = JSON.parse(text2);
      if (body.message) body.message = refusalSaid(response.status, body.message);
      return { status: response.status, body };
    } catch {
      return { status: response.status, body: { status: "error", message: strayAnswer(response, text2) } };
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
    const join = (parts, open2, close2) => {
      if (parts.some((part) => part === void 0)) return void 0;
      const text2 = `${open2}${parts.join(", ")}${close2}`;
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
  function changed2(ctx, path, node) {
    return ctx.before !== void 0 && ctx.before.get(path) !== JSON.stringify(node);
  }
  function changeMark() {
    return h("span", { class: "sim-sr" }, " (changed by the last step)");
  }
  function treeNode(label, node, path, depth, ctx) {
    ctx.budget.left -= 1;
    const isChanged = changed2(ctx, path, node);
    const text2 = inline(node);
    if (text2 !== void 0) {
      return h("div", { class: `sim-leaf${isChanged ? " sim-changed" : ""}` }, h("span", { class: "sim-key" }, label), " ", h("code", { class: `sim-value kind-${node.kind}` }, text2), isChanged ? changeMark() : null);
    }
    const open2 = depth < OPEN_DEPTH !== ctx.sim.toggled.has(path);
    const kids = children(node, path);
    const shown2 = kids.slice(0, MEMBERS);
    const details = h(
      "details",
      { class: "sim-branch", open: open2 },
      h("summary", { class: isChanged ? "sim-changed" : "", "data-focus": `branch:${path}` }, h("span", { class: "sim-key" }, label), " ", h("span", { class: "sim-type" }, summary(node)), isChanged ? changeMark() : null),
      h(
        "div",
        { class: "sim-children" },
        shown2.map((child) => ctx.budget.left > 0 ? treeNode(child.label, child.node, child.path, depth + 1, ctx) : null),
        kids.length > shown2.length || ctx.budget.left <= 0 ? h("p", { class: "muted small" }, `Not all of it is shown: ${kids.length} in all.`) : null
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
  function headline2(sim) {
    if (sim.result?.status !== "ok") return "Step through the spec";
    const steps = sim.result.steps ?? [];
    return steps.length ? `Step ${steps.length} \xB7 ${steps[steps.length - 1].label}` : "Initial state";
  }
  var spinner = () => h("span", { class: "sim-spinner", "aria-hidden": "true" });
  function statusLine(sim) {
    if (sim.waiting !== void 0) return [spinner(), sim.waiting];
    const note2 = sim.note && sameHistory(sim.inflight ?? sim.history, sim.note.history) ? `${sim.note.text} ` : "";
    if (sim.inflight) {
      const pending3 = sim.inflight.length;
      return [note2, spinner(), pending3 ? `Replaying ${pending3} step${pending3 === 1 ? "" : "s"} with Quint\u2026` : "Evaluating the initial state with Quint\u2026"];
    }
    const result = sim.result;
    if (sim.error) return [note2, h("strong", null, sim.error.message), result?.status === "ok" ? " The state below is the one before that request." : ""];
    if (!result) return [note2];
    if (result.status === "unavailable" || result.machine === false) return [note2, result.message ?? ""];
    const failing = (result.invariants ?? []).filter((item) => item.holds === false);
    const steps = result.steps?.length ?? 0;
    const ran = steps ? `Quint replayed ${steps} step${steps === 1 ? "" : "s"}${seconds(result.duration_ms)}.` : `Quint evaluated the initial state${seconds(result.duration_ms)}.`;
    if (failing.length) return [note2, ran, " ", h("strong", null, `${failing.length} invariant${failing.length === 1 ? " fails" : "s fail"}: ${failing.map((item) => item.name).join(", ")}.`)];
    return [note2, `${ran} ${(result.invariants ?? []).some((item) => item.holds === true) ? "Every invariant checked holds." : ""}`];
  }
  function propertyList(items, goals, onPick) {
    if (!items.length) return h("p", { class: "muted small" }, "None declared.");
    return h(
      "ul",
      { class: "sim-checks" },
      items.map((item) => {
        const tone2 = item.holds === null ? "muted" : item.holds ? "ok" : goals ? "muted" : "error";
        const label = item.holds === null ? item.kind === "leadsTo" ? "whole runs" : "not checked" : goals ? item.holds ? "reached" : "not yet" : item.holds ? "holds" : "fails";
        const glyph = goals ? item.kind === "leadsTo" ? "\u219D" : "\u2691" : item.holds === false ? "\u2717" : item.holds ? "\u2713" : "\u2200";
        return h(
          "li",
          { class: `sim-check tone-${tone2}` },
          h("span", { class: "sim-glyph", "aria-hidden": "true" }, glyph),
          item.ruleKey ? h("button", { class: "link-button", type: "button", title: "Open the rule", "data-focus": `rule:${item.name}`, onclick: () => onPick(item.ruleKey) }, item.name) : h("span", null, item.name),
          pill(label, tone2, item.note),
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
      const broke = sim.note?.broke;
      if (broke && sameHistory(sim.note?.history, history) && (status === 400 || status === 200 && body.invariants?.some((item) => item.name === broke && item.holds === true))) sim.note = void 0;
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
  function startSimulation(repo, spec, history, note2, broke) {
    const sim = simulationFor(repo, spec);
    startAnew(sim);
    sim.history = history;
    sim.note = { text: note2, history, ...broke ? { broke } : {} };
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
      start(history, note2, broke) {
        if (sim.turn === turn) startSimulation(repo, spec, history, note2, broke);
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
      const keep2 = focusKey2(host);
      const result = sim.result;
      title.textContent = headline2(sim);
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
      if (keep2) restoreFocus(host, keep2, status);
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
  var QUINT_KEY2 = "ci-agent-sync.console.quint";
  function showsQuint() {
    return localStorage.getItem(QUINT_KEY2) === "1";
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
        localStorage.setItem(QUINT_KEY2, on ? "1" : "0");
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
    const shown2 = OUTCOMES[outcome];
    mark.dataset.outcome = outcome;
    mark.className = `rule-outcome tone-${shown2.tone}`;
    mark.setAttribute("title", shown2.label);
    mount(mark, h("span", { "aria-hidden": "true" }, shown2.glyph), h("span", { class: "sr-only" }, shown2.label));
  }
  function paintWhy(line2, status, file, key) {
    const rule = ruleStatusOf(status, file, key);
    const drawn = rule ? `${rule.why}
${rule.seed ?? ""}` : "";
    line2.hidden = !rule?.why;
    if (line2.dataset.drawn === drawn) return;
    line2.dataset.drawn = drawn;
    const href2 = rule?.seed ? specHref({ spec: file, tab: "rules", rule: key, replay: rule.seed }) : "";
    mount(line2, rule ? [h("span", null, prose(rule.why)), href2 ? h("a", { class: "link-button", href: href2, "data-focus": `replay:${key}`, onclick: (event) => followAgain(href2, event) }, "Replay") : null] : null);
  }
  function paintCited(line2, status, file, key) {
    const rule = ruleStatusOf(status, file, key);
    line2.hidden = !rule;
    if (!rule) return;
    line2.className = `rule-cited${rule.cited_by.length ? "" : " muted"}`;
    line2.textContent = rule.cited_by.length ? `Tested in ${rule.cited_by.join(", ")}` : citationsCut(status, file) ? "No test file read cites this rule." : "No test cites this rule.";
  }
  function paintStory(mark, status, file, line2) {
    const story = specStatusOf(status, file)?.story_status.find((item) => String(item.line) === line2);
    mark.hidden = !story;
    if (!story) return;
    mark.className = `story-tested${story.tested ? " tone-ok" : " tone-muted"}`;
    mark.textContent = story.tested ? "Tested" : citationsCut(status, file) ? "No test in the files read" : "Not tested yet";
  }
  function paintStaleness(line2, status) {
    line2.hidden = !(status?.check.stale && status.check.last);
  }
  function paintRules(root, status, file) {
    keepFocus(root, () => {
      for (const mark of root.querySelectorAll("[data-outcome-for]")) paintOutcome(mark, status, file, mark.getAttribute("data-outcome-for") ?? "");
      for (const line2 of root.querySelectorAll("[data-why-for]")) paintWhy(line2, status, file, line2.getAttribute("data-why-for") ?? "");
      for (const line2 of root.querySelectorAll("[data-cited-for]")) paintCited(line2, status, file, line2.getAttribute("data-cited-for") ?? "");
      for (const mark of root.querySelectorAll("[data-story-tested]")) paintStory(mark, status, file, mark.getAttribute("data-story-tested") ?? "");
      for (const line2 of root.querySelectorAll("[data-rules-stale]")) paintStaleness(line2, status);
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
    const href2 = specHref({ spec: spec.file, tab: "rules", rule: rule.key, try: "1" });
    const outcome = h("span", { class: "rule-outcome", "data-outcome-for": rule.key });
    paintOutcome(outcome, screen.status(), spec.file, rule.key);
    const card2 = editableRule(spec.file, rule, {
      className: `rule${marked === rule.key ? " highlight" : ""}`,
      id: `rule-${encodeURIComponent(rule.key)}`,
      header: [outcome, glyphs(rule), h("h4", null, rule.heading)],
      tools: [h("a", { class: "ghost-button rule-try", href: href2, "aria-label": `Try it: ${rule.heading}`, "data-focus": `try:${rule.key}`, onclick: (event) => followAgain(href2, event) }, "Try it")],
      body: () => ruleBody(screen, spec.file, rule)
    });
    card2.setAttribute("data-rule", rule.key);
    card2.setAttribute("tabindex", "-1");
    if (land && marked === rule.key) {
      card2.setAttribute("data-scroll-target", "");
      if (visit.picked !== screen.address) card2.setAttribute("data-landing", "");
    }
    return card2;
  }
  function storyList(screen, spec, marked, land) {
    const stray = strayDrafts(spec.file, spec.rules);
    if (!spec.stories.length) return h("div", { class: "stories" }, stray, emptyState("No stories yet", 'Add a `## Story:` heading with an "As a \u2026" line, then a `###` rule under it.'));
    const stale = h("p", { class: "muted small", "data-rules-stale": "" }, "From a check before the specs changed.");
    paintStaleness(stale, screen.status());
    return h(
      "div",
      { class: "stories" },
      stray,
      stale,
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
    const list = (title, items) => h(
      "div",
      null,
      h("span", { class: "kicker" }, title),
      items.length ? h("ul", null, items.map((item) => h("li", null, h("button", { class: "link-button", type: "button", "data-focus": item.focus, onclick: () => onPick(item.ruleKey) }, `${item.glyph} `, item.name)))) : h("p", { class: "muted" }, "None declared")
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
  function pickRule(screen, href2, within, key) {
    if (window.location.hash === href2) {
      byData(within(), "rule", key)?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    visit.picked = addressOf(screen.repo, href2);
    window.location.hash = href2;
  }
  var NOT_BROKEN = "This rule is not broken on the last check, so there is nothing to replay.";
  var needsNewerConsole = (seed) => `Replay needs a newer console: ${inHub() ? "update CI Agent Sync in the CI Hub" : "restart it from an up-to-date checkout"}. Seed ${seed}.`;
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
      const wait2 = awaitSimulation(screen.repo, spec, "Replaying the run with Quint\u2026");
      fetchReplay(screen.repo, spec.moduleName, property, seed).then(
        (replay) => wait2.start([...replay.history], `${replay.message} Seed ${replay.seed}.`, replay.reproduced ? replay.property : void 0),
        (error) => {
          if (error instanceof ApiError && error.status === 404) wait2.start([], needsNewerConsole(seed));
          else wait2.fail(error instanceof Error ? error.message : String(error), ask);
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
    panel = h("section", { class: "try-panel", "aria-labelledby": "try-title" }, h("h2", { id: "try-title", tabindex: "-1", "data-landing": "" }, "Try it"), graph, simulatorDock(screen.repo, spec, graph, pick));
    return panel;
  }
  function rulesTab(screen) {
    const entry = screen.entry;
    if (!entry) {
      const readOnly = screen.status()?.read_only;
      return emptyState("No literate specs yet", readOnly ?? "A spec holds the stories and rules the check tests.", readOnly ? null : h("a", { class: "secondary-button", href: "#/home?do=new-spec", "data-focus": "new-spec" }, "New spec"));
    }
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
    const note2 = item;
    const unknown = Object.keys(note2).find((key) => !NOTE_FIELDS.includes(key));
    if (unknown !== void 0) return { ok: false, message: `${at} has an unknown field "${unknown.slice(0, 40)}"` };
    if (typeof note2.id !== "string" || !NOTE_ID.test(note2.id)) return { ok: false, message: `${at}: id must be 1 to 64 letters, digits, - or _` };
    if (typeof note2.prototype !== "string" || !PROTOTYPE_NAME.test(note2.prototype)) return { ok: false, message: `${at}: prototype must name a prototype/<name>.html file` };
    if (!line(note2.selector, NOTE_LIMITS.selector, false)) return { ok: false, message: `${at}: selector must be one line of 1 to ${NOTE_LIMITS.selector} characters` };
    if (!line(note2.text, NOTE_LIMITS.text, true)) return { ok: false, message: `${at}: text must be one line of at most ${NOTE_LIMITS.text} characters` };
    if (!fraction(note2.x) || !fraction(note2.y)) return { ok: false, message: `${at}: x and y must be numbers from 0 to 1` };
    if (typeof note2.comment !== "string" || note2.comment.trim() === "" || note2.comment.length > NOTE_LIMITS.comment || COMMENT_CONTROL.test(note2.comment)) {
      return { ok: false, message: `${at}: comment must be 1 to ${NOTE_LIMITS.comment} characters of text` };
    }
    if (note2.status !== "open" && note2.status !== "done") return { ok: false, message: `${at}: status must be "open" or "done"` };
    if (typeof note2.created_at !== "string" || !ISO_TIME.test(note2.created_at) || Number.isNaN(Date.parse(note2.created_at))) {
      return { ok: false, message: `${at}: created_at must be an ISO 8601 UTC time` };
    }
    return { ok: true, value: { id: note2.id, prototype: note2.prototype, selector: note2.selector, text: note2.text, x: note2.x, y: note2.y, comment: note2.comment, status: note2.status, created_at: note2.created_at } };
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
    const base = new Map(loaded.map((note2) => [note2.id, note2]));
    const local = new Map(mine.map((note2) => [note2.id, note2]));
    const remote2 = new Set(theirs.map((note2) => note2.id));
    const merged = [];
    for (const note2 of theirs) {
      const before = base.get(note2.id);
      const here = local.get(note2.id);
      if (before && !here) continue;
      if (!before || !here || sameNote(before, here)) {
        merged.push(note2);
        continue;
      }
      const fields = { ...note2 };
      const ours = here;
      const old = before;
      for (const field of NOTE_FIELDS) if (JSON.stringify(ours[field]) !== JSON.stringify(old[field])) fields[field] = ours[field];
      merged.push(fields);
    }
    for (const note2 of mine) {
      const before = base.get(note2.id);
      if (!remote2.has(note2.id) && (!before || !sameNote(before, note2))) merged.push(note2);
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
  holdsUnsaved(() => edits.size > 0 || Boolean(pending?.draft.trim()) || [...working.values()].some((state) => !same(state.notes, state.loaded)));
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
    return notes.map((note2) => ({ ...note2 }));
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
    const before = new Map(state.loaded.map((note2) => [note2.id, note2]));
    const now = new Set(state.notes.map((note2) => note2.id));
    let added = 0;
    let changed3 = 0;
    for (const note2 of state.notes) {
      const old = before.get(note2.id);
      if (!old) added += 1;
      else if (!same(old, note2)) changed3 += 1;
    }
    const removed = state.loaded.filter((note2) => !now.has(note2.id)).length;
    return { added, changed: changed3, removed };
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
    return framedBy(`/api/console/prototype?repo=${encodeURIComponent(repo)}&name=${encodeURIComponent(name)}`);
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
    const footer = h("div", { class: "proto-save", tabindex: "-1" });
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
    const visible2 = () => state.notes.filter((note2) => note2.prototype === name);
    const focusNote = (id) => {
      const item = notesList.querySelector(`[data-note="${CSS.escape(id)}"]`);
      item?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      item?.focus({ preventScroll: true });
    };
    const drawMarkers = () => {
      const items = visible2().map(
        (note2, index) => h("button", {
          class: `proto-marker${note2.status === "done" ? " done" : ""}`,
          type: "button",
          style: `left: ${(note2.x * 100).toFixed(2)}%; top: ${(note2.y * 100).toFixed(2)}%`,
          "aria-label": `Note ${index + 1}${note2.status === "done" ? " (done)" : ""}: ${note2.comment.slice(0, 80)}`,
          title: note2.comment.slice(0, 200),
          onclick: () => focusNote(note2.id)
        }, String(index + 1))
      );
      if (pending && pending.repo === repo && pending.prototype === name) {
        items.push(h("span", { class: "proto-marker new", style: `left: ${(pending.point.x * 100).toFixed(2)}%; top: ${(pending.point.y * 100).toFixed(2)}%`, "aria-hidden": "true" }, "+"));
      }
      mount(markers, items);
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
    const noteItem = (note2, index) => {
      const update = (next) => {
        const at = state.notes.findIndex((item) => item.id === note2.id);
        if (at >= 0) state.notes[at] = { ...state.notes[at], ...next };
        draw();
      };
      const remove = () => {
        state.notes = state.notes.filter((item) => item.id !== note2.id);
        draw();
      };
      const key = editKey(repo, note2.id);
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
          { class: "proto-note editing", "data-note": note2.id, tabindex: "-1" },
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
        { class: `proto-note${note2.status === "done" ? " done" : ""}`, "data-note": note2.id, tabindex: "-1" },
        h("span", { class: "proto-num", "aria-hidden": "true" }, String(index + 1)),
        h(
          "div",
          { class: "proto-note-body" },
          h("div", { class: "row wrap" }, h("strong", { class: "sr-only" }, `Note ${index + 1}`), pill(note2.status === "done" ? "done" : "open", note2.status === "done" ? "ok" : "info"), h("small", { class: "mono" }, note2.selector)),
          h("p", null, note2.comment),
          note2.text ? h("small", null, `Clicked text: \u201C${note2.text}\u201D`) : null,
          h(
            "div",
            { class: "row wrap" },
            h("button", { class: "link-button", type: "button", onclick: () => {
              edits.set(key, { repo, id: note2.id, draft: note2.comment, focus: true });
              draw();
            } }, "Edit"),
            h("button", { class: "link-button", type: "button", onclick: () => update({ status: note2.status === "done" ? "open" : "done" }) }, note2.status === "done" ? "Reopen" : "Mark done"),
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
        const result = await track("Save prototype notes", () => act("prototype-notes", { repo, notes: state.notes, base: state.base }), void 0, repo);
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
        loadStatus(repo).catch(() => void 0);
        refreshDots();
      }
    };
    const drawFooter = () => {
      const counts = changes(state);
      const unsaved2 = counts.added + counts.changed + counts.removed;
      const open2 = state.loaded.filter((note2) => note2.prototype === name && note2.status === "open").length;
      const prompt = notesPrompt(name, open2);
      const copyButton = h("button", {
        class: "secondary-button",
        type: "button",
        disabled: unsaved2 > 0 || open2 === 0,
        title: unsaved2 ? "Save the notes first: an agent reads the file" : open2 ? void 0 : "No open notes on this prototype in the file",
        onclick: () => copy(prompt, copyButton)
      }, "Copy prompt");
      const discard = h("button", { class: "secondary-button", type: "button", disabled: !unsaved2, onclick: async () => {
        if (!await confirmDialog("Discard unsaved notes?", h("p", null, `${unsaved2} unsaved change${unsaved2 === 1 ? "" : "s"} to the notes are dropped.`), "Discard", "danger")) return;
        state.notes = clone(state.loaded);
        for (const [key, edit] of edits) if (edit.repo === repo) edits.delete(key);
        draw();
      } }, "Discard");
      const readOnly = peekStatus(repo)?.read_only;
      keepFocus(footer, () => mount(
        footer,
        readOnly ? h("p", { class: "rule-notice tone-warn" }, readOnly) : null,
        state.issue ? h("p", { class: "rule-notice tone-warn", role: "alert" }, state.issue) : null,
        h(
          "div",
          { class: "proto-save-bar" },
          h("span", { class: "muted small", "aria-live": "polite" }, unsaved2 ? `${unsaved2} unsaved change${unsaved2 === 1 ? "" : "s"} \xB7 ${counts.added} added, ${counts.changed} changed, ${counts.removed} removed` : `Saved in ${NOTES_FILE}`),
          h("div", { class: "row wrap" }, discard, h("button", { class: "primary-button", type: "button", disabled: !unsaved2 || Boolean(state.issue) || readOnly !== void 0, onclick: () => void save() }, "Save notes"), copyButton)
        )
      ));
    };
    const drawNotes = () => {
      const notes = visible2();
      const open2 = notes.filter((note2) => note2.status === "open").length;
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
          const open2 = state.notes.filter((note2) => note2.prototype === item.name && note2.status === "open").length;
          return h("a", { class: `chip${item.name === name ? " active" : ""}`, href: link2(item.name), "aria-current": item.name === name ? "page" : void 0 }, item.name, open2 ? h("span", { class: "count", "aria-label": `${open2} open notes` }, String(open2)) : null);
        })
      );
    };
    function draw() {
      focusedAtDraw = document.activeElement;
      const ids = new Set(state.notes.map((note2) => note2.id));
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
          h("button", { class: "secondary-button", type: "button", onclick: () => reloadFrame(() => {
            frame.src = frameUrl(repo, name);
          }) }, "Reload")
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
  function citation(file, heading) {
    return `// ${file}, "${heading}"`.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "\uFFFD");
  }
  function paintStories(section, status, spec) {
    const listed2 = specStatusOf(status, spec.file);
    const cut = citationsCut(status, spec.file);
    const count = section.querySelector("[data-tested-count]");
    if (count) count.textContent = listed2 ? `${listed2.stories.tested} of ${listed2.stories.total} tested` : "";
    const rows = section.querySelector(".story-rows");
    if (rows) {
      mount(rows, spec.stories.map((story) => {
        const tested = listed2?.story_status.find((item) => item.line === story.line)?.tested === true;
        const files = [...new Set(story.rules.flatMap((rule) => ruleStatusOf(status, spec.file, rule.key)?.cited_by ?? []))];
        return h(
          "li",
          { class: `story-row tone-${tested ? "ok" : "muted"}`, "data-story-line": String(story.line) },
          h("span", { class: "story-mark", "aria-hidden": "true" }, tested ? "\u2713" : "\u25CB"),
          h("span", { class: "story-name" }, storyName(story.title), listed2 ? h("span", { class: "sr-only" }, tested ? " (tested)" : cut ? " (no test in the files read)" : " (not tested yet)") : null),
          h("span", { class: "muted" }, plural(story.rules.length, "rule")),
          h("span", { class: "story-tests" }, listed2 ? files.length ? `cited by ${files.join(", ")}` : cut ? "no test in the files read" : "no test yet" : "")
        );
      }));
    }
    const cite = section.querySelector("[data-cite]");
    const unread = cut ? listed2?.stories.sub : void 0;
    const uncited = listed2 && !cut ? spec.rules.find((rule) => ruleStatusOf(status, spec.file, rule.key)?.cited_by.length === 0) : void 0;
    const drawn = unread ?? uncited?.heading ?? "";
    if (cite && cite.dataset.drawn !== drawn) {
      cite.dataset.drawn = drawn;
      cite.hidden = !drawn;
      mount(cite, unread ? h("p", { class: "muted small" }, unread) : uncited ? [h("p", { class: "muted small" }, "To cite a rule, put this comment in the test that checks it:"), commandLine(citation(spec.file, uncited.heading))] : null);
    }
  }
  function stories(screen, spec) {
    const section = h(
      "section",
      { class: "panel coverage-stories", tabindex: "-1" },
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
    const notes = h("section", { class: "panel coverage-notes", id: "coverage-notes", "aria-labelledby": "notes-title" }, h("header", { class: "coverage-head" }, h("h2", { id: "notes-title", tabindex: "-1", "data-landing": "" }, "Prototype notes"), count));
    const tab = h("div", { class: "coverage" }, spec ? stories(screen, spec) : null, registry(screen), notes);
    if (screen.arriving && screen.params.get("proto")) notes.setAttribute("data-scroll-target", "");
    notes.appendChild(await prototypesLens(screen.repo, screen.params).catch((error) => loadFailure("The prototypes did not load.", error, () => emit())));
    return tab;
  }

  // web/console/src/views/spec-screen.ts
  var STATES3 = {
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
  function entriesOf(payload, status) {
    const loaded = new Map(payload.specs.map((spec) => [spec.file, spec]));
    const listed2 = (status?.specs ?? []).map((item) => ({ file: item.file, title: item.title || item.module, spec: loaded.get(item.file) }));
    const known = new Set(listed2.map((item) => item.file));
    return [...listed2, ...payload.specs.filter((spec) => !known.has(spec.file)).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, spec }))];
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
  function waitingCount2(screen) {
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
      { class: "spec-head", tabindex: "-1" },
      h("h1", null, entry?.title ?? payload.repo.name),
      h("div", { class: "head-actions" }, edit, review),
      h("div", { class: "spec-summary" }, h("p", { class: entry ? "spec-meta muted" : "muted" }, meta), state, spec?.intro ? intro(`${repo}
${spec.file}`, spec.intro) : null)
    );
    const paint = () => {
      const listed2 = entry ? specStatusOf(screen.status(), entry.file) : void 0;
      state.hidden = !listed2;
      if (listed2) {
        const shown2 = STATES3[listed2.state];
        state.className = `spec-state tone-${shown2.tone}`;
        mount(state, h("span", { class: "state-glyph", "aria-hidden": "true" }, shown2.glyph), h("span", null, listed2.label));
      }
      const waiting2 = waitingCount2(screen);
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
        h("p", null, "Reruns the check and, if no stage fails, records the current specs in ", h("code", null, "spec/lock.json"), "; a skipped stage did not run. This is a person's sign-off; agents must not do it for you."),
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
    const marked = screen.arriving ? findings.querySelector(".finding.highlight") : null;
    marked?.setAttribute("data-scroll-target", "");
    marked?.setAttribute("data-landing", "");
    const readOnly = screen.status()?.read_only;
    const sign = h("button", { class: "primary-button", type: "button", "data-focus": "sign-off", disabled: !all.length || readOnly !== void 0, onclick: () => void signOff(payload) }, "Sign off");
    const unsigned = readOnly ? "No spec/lock.json yet." : all.length ? "No spec/lock.json yet: the first sign-off creates it." : "Nothing to sign off yet.";
    return [
      backLink(screen),
      h("div", { class: "review-title" }, h("h2", null, all.length ? `Review ${plural(all.length, "change")}` : "Review"), sign),
      readOnly ? h("p", { class: "check-notice tone-warn" }, readOnly) : null,
      h(
        "div",
        { class: "review" },
        h("p", { class: "review-count" }, payload.review.lockPresent ? `${plural(all.length, "change")} in this repository ${all.length === 1 ? "awaits" : "await"} sign-off${entry ? `; ${mine} in this spec` : ""}.` : unsigned),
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
      const start = root.querySelector("[data-scroll-start]");
      start?.scrollIntoView({ block: "start" });
      takeLanding(start);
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
    const [specs, asked2] = await Promise.allSettled([loadSpecs(), loadStatus(repo)]);
    if (store.repo !== repo || specs.status === "fulfilled" && specs.value.repo.id !== repo) return loading();
    if (specs.status === "rejected") return h("div", { class: "view spec-screen" }, loadFailure("The specs of this repository did not load.", specs.reason, () => emit()));
    const payload = specs.value;
    let current = asked2.status === "fulfilled" ? asked2.value : void 0;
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
    const failed2 = asked2.status === "rejected" ? loadFailure(
      "The status of this repository did not load.",
      asked2.reason,
      () => {
        forgetStatus(repo);
        emit();
      },
      asked2.reason instanceof ApiError && asked2.reason.status === 404 ? restartHelp() : null
    ) : null;
    const root = h("div", { class: "view spec-screen", tabindex: "-1" });
    const painted = [];
    if (layout) {
      mount(root, failed2, layout === "review" || !entry ? reviewView(screen) : await editView(screen, entry, layout));
    } else {
      const panel = tab === "coverage" ? await coverageTab(screen) : tab === "problems" ? problemsTab(screen) : rulesTab(screen);
      const head3 = header(screen);
      const tabs = tabRow(screen, tab ?? "rules");
      painted.push(head3, tabs);
      mount(root, failed2, head3.root, tabs.root, h("div", { id: "spec-panel", class: "spec-panel", role: "tabpanel", "aria-labelledby": `spec-tab-${tab}` }, panel));
    }
    if (store.repo !== repo) return loading();
    const repaint = (status) => {
      const first = !current;
      current = status;
      keepFocus(root, () => {
        failed2?.remove();
        for (const part of painted) part.paint();
      });
      if (entry?.spec) paintRules(root, status, entry.file);
      paintCoverage(root, status, entry?.spec);
      const panel = first && tab === "problems" ? root.querySelector("#spec-panel") : null;
      if (panel) keepFocus(panel, () => mount(panel, problemsTab(screen)));
    };
    listen(root, repo, repaint);
    const latest = current && peekStatus(repo);
    if (latest && latest !== current) repaint(latest);
    afterMount(root, screen);
    return root;
  }

  // web/console/src/main.ts
  var SCREENS = {
    home: { title: "Home", render: homeView, pending: homePending },
    change: { title: "Change", render: changeView },
    spec: { title: "Spec", render: specView, pending: () => h("div", { class: "view spec-screen" }, h("div", { class: "loading" }, "Loading\u2026")) },
    setup: { title: "Setup", render: setupView, pending: setupPending },
    backups: { title: "Backups", render: backupsView },
    new: { title: "New app", render: () => newAppView() }
  };
  var THEME_KEY = "ci-agent-sync.console.theme";
  var OTHERS_KEY = "ci-agent-sync.console.others";
  function parseHash() {
    const resolved = resolveHash(window.location.hash);
    if (resolved.redirect) window.history.replaceState(window.history.state, "", resolved.redirect);
    return resolved;
  }
  function applyTheme(mode) {
    const dark = mode === "dark" || mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.theme = mode;
  }
  var THEMES = ["system", "light", "dark"];
  function themeName(mode) {
    return mode === "light" ? "Light" : mode === "dark" ? "Dark" : "System";
  }
  function cycleTheme() {
    const next = THEMES[(THEMES.indexOf(localStorage.getItem(THEME_KEY) || "system") + 1) % THEMES.length];
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
    for (const button of shell.sidebar.querySelectorAll(".theme")) button.textContent = themeName(next);
  }
  var DOT_LOOKS = {
    none: { glyph: "\u25CB", tone: "muted" },
    running: { glyph: "\u25CF", tone: "info" },
    failing: { glyph: "\u2717", tone: "error" },
    attention: { glyph: "!", tone: "warn" },
    green: { glyph: "\u2713", tone: "ok" }
  };
  function repoLook(id) {
    const picked = id === store.repo ? peekStatus(id) : void 0;
    const dot = store.running.has(id) ? "running" : picked ? dotOf(picked.state) : store.dots.get(id)?.dot ?? "none";
    const word = !store.running.has(id) && !picked ? store.dots.get(id)?.dot_label ?? "Status unavailable" : DOT_LABELS[dot];
    return { ...DOT_LOOKS[dot], word };
  }
  function pickedSpecs() {
    const status = peekStatus(store.repo);
    if (status) return status.specs;
    return (store.specs.get(store.repo)?.specs ?? []).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, state: "unchecked" }));
  }
  function specOnScreen(params) {
    return shownSpec(pickedSpecs(), params);
  }
  function dotElements(look, label, attributes = {}) {
    return [
      h("span", { class: dotClass(look), "aria-hidden": "true", ...attributes }, look.glyph),
      h("span", { class: "entry-name" }, label),
      h("span", { class: "sr-only dot-label" }, `, ${look.word}`)
    ];
  }
  function dotClass(look) {
    return `dot glyph tone-${look.tone}${look.word === DOT_LABELS.running ? " pulsing" : ""}`;
  }
  function paintEntry(link2, look) {
    const dot = link2.querySelector(".dot");
    const label = link2.querySelector(".dot-label");
    if (dot && dot.className !== dotClass(look)) {
      dot.className = dotClass(look);
      dot.textContent = look.glyph;
    }
    if (label && label.textContent !== `, ${look.word}`) label.textContent = `, ${look.word}`;
  }
  var pickedReadOnly = () => peekStatus(store.repo)?.read_only !== void 0;
  function specEntries() {
    return h(
      "ul",
      { class: "spec-list" },
      pickedSpecs().map((spec) => h("li", null, h("a", { class: "spec-entry", href: href("spec", { spec: spec.file }), "data-spec": spec.file, "data-focus": `spec:${spec.file}`, title: spec.file }, dotElements(SPEC_MARKS[spec.state], spec.title)))),
      pickedReadOnly() ? null : h("li", null, h("a", { class: "side-link", href: href("home", { do: "new-spec" }), "data-focus": "new-spec" }, "New spec"))
    );
  }
  function repoEntry(repo) {
    const picked = repo.id === store.repo;
    return h(
      "li",
      null,
      h("a", { class: "repo-entry", href: href("home", { repo: repo.id }), "data-repo": repo.id, "data-focus": `repo:${repo.id}`, "aria-current": picked ? "true" : void 0, title: repo.display }, dotElements(repoLook(repo.id), repo.name, { "data-dot-for": repo.id })),
      picked ? specEntries() : null
    );
  }
  function otherCheckouts(repos) {
    const details = h(
      "details",
      { class: "others", open: localStorage.getItem(OTHERS_KEY) === "1" },
      h("summary", { "data-focus": "others" }, `Other checkouts (${repos.length})`),
      h("ul", { class: "repo-list" }, repos.map(repoEntry))
    );
    details.addEventListener("toggle", () => localStorage.setItem(OTHERS_KEY, details.hasAttribute("open") ? "1" : "0"));
    return details;
  }
  function setupCount() {
    return peekSetup(store.repo)?.label ?? "";
  }
  function sidebarContent(id) {
    const listed2 = store.repos.filter((repo) => repo.self || repo.specs || repo.registry || repo.id === store.repo);
    const others = store.repos.filter((repo) => !listed2.includes(repo));
    const runtime = store.runtime;
    const current = (screen) => id === screen ? "page" : void 0;
    return [
      h("a", { class: "brand", href: href("home"), "data-focus": "brand" }, h("img", { src: "/assets/ci-common/logo-mark.svg", alt: "" }), h("span", null, "CI Agent Sync")),
      h("nav", { class: "repos", "aria-label": "Repositories" }, h("h2", { class: "side-heading" }, "Repositories"), h("ul", { class: "repo-list" }, listed2.map(repoEntry)), others.length ? otherCheckouts(others) : null),
      h(
        "div",
        { class: "side-bottom" },
        h("a", { class: "side-link", href: href("change"), "data-focus": "nav:change", "aria-current": current("change") }, "Change"),
        h("a", { class: "side-link", href: href("new"), "data-focus": "nav:new", "aria-current": current("new") }, "New app"),
        h("a", { class: "side-link", href: href("setup"), "data-focus": "nav:setup", "aria-current": current("setup") }, h("span", null, "Setup"), " ", h("span", { class: "side-count" }, setupCount())),
        recoveryOffered() ? h("a", { class: "side-link", href: href("backups"), "data-focus": "nav:backups", "aria-current": current("backups") }, "Backups") : null,
        h("button", { class: "palette-trigger", type: "button", "data-focus": "nav:search", onclick: () => openPalette() }, h("span", null, "Search"), h("kbd", null, navigator.platform.includes("Mac") ? "\u2318K" : "Ctrl K")),
        h(
          "div",
          { class: "side-meta" },
          liveChip(chipPlace(runtime?.desktop ? "Desktop" : "Loopback")),
          h("button", { class: "ghost-button theme", type: "button", title: "Change theme", "data-focus": "nav:theme", onclick: () => cycleTheme() }, themeName(localStorage.getItem(THEME_KEY) || "system")),
          runtime ? h("small", { title: `Node ${runtime.node} on ${runtime.platform}` }, `v${runtime.version}`) : null,
          signOutControl()
        )
      )
    ];
  }
  var sidebarShows = [];
  function renderSidebar(id, params) {
    const files = pickedSpecs().map((spec) => `${spec.file}
${spec.title}`).join("\n\n");
    const shows = [id, store.repo, store.repos, files, setupCount(), store.workspaceRoot, store.runtime, pickedReadOnly()];
    if (shows.some((value, index) => value !== sidebarShows[index])) {
      sidebarShows = shows;
      keepFocus(shell.sidebar, () => mount(shell.sidebar, ...sidebarContent(id)));
    }
    for (const link2 of shell.sidebar.querySelectorAll("[data-repo]")) paintEntry(link2, repoLook(link2.getAttribute("data-repo")));
    const specs = new Map(pickedSpecs().map((spec) => [spec.file, spec]));
    const shown2 = id === "spec" ? specOnScreen(params)?.file : void 0;
    for (const link2 of shell.sidebar.querySelectorAll("[data-spec]")) {
      const file = link2.getAttribute("data-spec");
      const spec = specs.get(file);
      if (spec) paintEntry(link2, SPEC_MARKS[spec.state]);
      if (file === shown2) link2.setAttribute("aria-current", "page");
      else link2.removeAttribute("aria-current");
    }
  }
  function topbarContent(title) {
    const repo = currentRepo();
    const running = store.jobs.filter((job) => job.status === "running").length;
    return [
      h("div", { class: "crumbs" }, h("span", { class: "crumb-repo" }, repo?.name ?? "CI Agent Sync"), h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/"), h("span", { class: "crumb-screen" }, title)),
      h(
        "div",
        { class: "topbar-actions" },
        h(
          "button",
          { class: `chip-button${store.drawer ? " active" : ""}`, type: "button", "data-focus": "activity", "aria-expanded": store.drawer ? "true" : "false", "aria-controls": "activity-drawer", onclick: () => toggleDrawer() },
          "Activity",
          running ? h("span", { class: "count live" }, String(running)) : store.jobs.length ? h("span", { class: "count" }, String(store.jobs.length)) : null
        )
      )
    ];
  }
  var CLAUDE_ALLOWED = "Read,Edit,Write,Glob,Grep,Bash(agentctl spec check:*),Bash(./bin/agentctl spec check:*),Bash(npm test:*)";
  var CLAUDE_DENIED = "Bash(agentctl spec accept:*),Bash(./bin/agentctl spec accept:*),Bash(agentctl accept:*),Bash(./bin/agentctl accept:*),Bash(agent-sync spec accept:*),Bash(./bin/agent-sync spec accept:*),Bash(agent-sync accept:*),Bash(./bin/agent-sync accept:*),Bash(agentctl agentctl:*),Bash(agent-sync agentctl:*),Bash(./bin/agent-sync agentctl:*),Edit(gen/**),Edit(spec/lock.json),Edit(.spec-cache/**)";
  function shellQuote2(text2) {
    return `'${text2.replaceAll("'", "'\\''")}'`;
  }
  function syncPrompt(status) {
    const last = status?.check.last;
    const signedOff = status?.counts.signoff.waiting === 0;
    const failing = last?.stages.filter((stage) => (stage.status === "error" || stage.status === "warn") && !(signedOff && stage.stage === "review")) ?? [];
    const focus = last?.agent_next ? `Resolve the next spec check finding: ${last.agent_next}` : "Run the checks that cover this change using the repository verification guide.";
    return [
      "Start with the issue or PR acceptance criteria and record the worktree and commit.",
      "For a behavior change covered by the spec registry, update the relevant spec rule before the implementation.",
      focus,
      ...failing.map((stage) => `- ${stage.stage}: ${stage.status}, ${stage.reason}`),
      "Run the implementation tests for the changed behavior and record their results at the checked commit.",
      "Report skipped checks with the reason. Leave spec acceptance and release approval to the reviewer.",
      "Keep generated files and spec locks managed by their commands. Never sign off yourself."
    ].join("\n");
  }
  function claudeCommand(repo, prompt) {
    return `cd ${shellPath(repo?.display ?? ".")} && claude -p ${shellQuote2(prompt)} --permission-mode acceptEdits --allowedTools "${CLAUDE_ALLOWED}" --disallowedTools "${CLAUDE_DENIED}"`;
  }
  function codexCommand(repo, prompt) {
    return `codex exec -C ${shellPath(repo?.display ?? ".")} -s workspace-write ${shellQuote2(prompt)}`;
  }
  function syncCopies() {
    const repo = currentRepo();
    const prompt = syncPrompt(peekStatus(store.repo));
    return { prompt, claude: claudeCommand(repo, prompt), codex: codexCommand(repo, prompt) };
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
    const next = peekStatus(store.repo)?.check.last?.agent_next;
    const { prompt, claude, codex } = syncCopies();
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
        next ? h("p", { class: "next-action" }, prose(next)) : h("p", { class: "muted small" }, "Run the check to get the next step for this repository."),
        h("div", { class: "row wrap" }, promptButton),
        h("p", { class: "muted small" }, "Hand the prompt to an agent with least privilege: edits and the check only, no sign-off. The console never starts an agent; run one in a terminal you can watch."),
        commandBlock(claude, "Claude Code"),
        commandBlock(codex, "Codex")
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
  function askChromeData() {
    const repo = store.repo;
    const drawn = setupCount();
    loadStatus(repo).catch(() => void 0);
    loadSetup(repo).then(() => {
      if (repo === store.repo && setupCount() !== drawn) emit("chrome");
    }, () => void 0);
  }
  function renderChrome() {
    const { id, params } = parseHash();
    const title = id === "spec" ? specOnScreen(params)?.title ?? "Spec" : SCREENS[id].title;
    document.title = `${title} \xB7 CI Agent Sync`;
    if (store.catalog && id !== "backups") askChromeData();
    renderSidebar(id, params);
    keepFocus(shell.topbar, () => mount(shell.topbar, ...topbarContent(title)));
    const drawerHadFocus = shell.drawer.contains(document.activeElement);
    shell.drawer.hidden = !store.drawer;
    document.body.classList.toggle("drawer-open", store.drawer);
    if (store.drawer) keepFocus(shell.drawer, () => mount(shell.drawer, ...drawerContent()));
    else {
      shell.drawer.replaceChildren();
      if (drawerHadFocus) shell.topbar.querySelector('[data-focus="activity"]')?.focus({ preventScroll: true });
    }
  }
  function pickRepoFromAddress() {
    const { id, params } = parseHash();
    const repo = params.get("repo");
    if (repo === null) return false;
    params.delete("repo");
    window.history.replaceState(window.history.state, "", href(id, params));
    if (repo === store.repo || !store.repos.some((item) => item.id === repo)) return false;
    chooseRepo(repo);
    return true;
  }
  var asked;
  function takeAction(id, params) {
    const action = params.get("do");
    if (action === null) return params;
    params.delete("do");
    window.history.replaceState(window.history.state, "", href(id, params));
    if (id === "spec") {
      const once = new URLSearchParams(params);
      once.set("do", action);
      return once;
    }
    asked = { screen: id, repo: store.repo, action };
    return params;
  }
  function focusCancel() {
    const dialogs = document.querySelectorAll(".dialog-backdrop");
    dialogs[dialogs.length - 1]?.querySelector("footer")?.querySelector(".secondary-button")?.focus();
  }
  function doAsked(id, params) {
    const wanted = asked;
    asked = void 0;
    if (!wanted || wanted.screen !== id || wanted.repo !== store.repo) return;
    const { repo, action } = wanted;
    if (id === "home" && action === "run-check") {
      const status = peekStatus(repo);
      if (status && !store.running.has(repo) && status.next.id !== "running" && status.check.state !== "running") askRunCheck(repo, focusCancel);
    } else if (id === "home" && action === "new-spec") {
      void askNewSpec(repo, { focusName: true });
    } else if (id === "setup" && action === "link" && params.get("section") === "agents") {
      void askLinkSkills(repo, { onlyIfNeeded: true, onOpen: focusCancel });
    }
  }
  var renderToken = 0;
  var shownKey = "";
  var shownRepo = "";
  var shownHash;
  var wantedPlace;
  function pageKey(id, params) {
    const spec = id === "spec" ? specOnScreen(params)?.file ?? params.get("spec") ?? "" : "";
    return [id, spec, params.get("view") ?? ""].join("\n");
  }
  function landAt(target) {
    const section = target?.classList.contains("setup-section") || target?.classList.contains("coverage-notes");
    target?.scrollIntoView({ block: section ? "start" : "center" });
    takeLanding(target);
  }
  function showPlace(address, id) {
    const { id: screen, params } = resolveHash(address);
    const here = document.getElementById(id);
    if (here && pageKey(screen, params) === shownKey) {
      landAt(here);
      return true;
    }
    wantedPlace = { hash: address, id };
    return false;
  }
  function show(key, view) {
    const content = shell.content;
    if (key === shownKey) {
      keepFocus(content, () => mount(content, view));
      return;
    }
    const first = shownKey === "";
    mount(content, view);
    shownKey = key;
    window.scrollTo({ top: 0 });
    if (!first && !document.querySelector(".dialog-backdrop, .palette-backdrop")) content.focus({ preventScroll: true });
  }
  async function renderView() {
    const content = shell.content;
    const { id, params } = parseHash();
    const token = ++renderToken;
    if (id === "backups" && content.querySelector(".backups")) return;
    if (store.error && id !== "backups") {
      const help = inHub() ? h("p", null, HUB_OFFLINE_HELP) : h("p", null, "Start it with ", h("code", null, "./bin/agent-atlas --open"), " and reload.");
      mount(content, h("div", { class: "empty error" }, h("strong", null, "The console server did not answer"), h("p", null, store.error), help));
      return;
    }
    if (!store.catalog && id !== "backups") {
      mount(content, h("div", { class: "loading" }, "Loading\u2026"));
      return;
    }
    const drawn = takeAction(id, params);
    const screen = SCREENS[id];
    if (screen.pending && (shownRepo !== store.repo || shownKey.split("\n")[0] !== id)) {
      show(pageKey(id, params), screen.pending());
      shownRepo = store.repo;
    }
    let view;
    try {
      view = await screen.render(drawn);
    } catch (error) {
      view = h("div", { class: "empty error" }, h("strong", null, `${screen.title} could not load`), h("p", null, error instanceof Error ? error.message : String(error)));
    }
    if (token !== renderToken) return;
    const hash = window.location.hash;
    show(pageKey(id, params), view);
    shownRepo = store.repo;
    const place = wantedPlace?.hash === hash ? content.querySelector(`#${wantedPlace.id}`) : null;
    wantedPlace = void 0;
    if (place || hash !== shownHash) landAt(place ?? content.querySelector("[data-scroll-target]"));
    shownHash = hash;
    doAsked(id, params);
  }
  var pending2 = null;
  function schedule(scope) {
    const waiting2 = pending2 !== null;
    pending2 = pending2 === "view" || scope === "view" ? "view" : "chrome";
    if (waiting2) return;
    queueMicrotask(() => {
      const due = pending2;
      pending2 = null;
      if (store.catalog && pickRepoFromAddress()) return;
      renderChrome();
      if (due === "view") void renderView();
    });
  }
  var app = document.getElementById("app");
  if (app) {
    restoreAfterSignIn();
    mount(app, shell.sidebar, h("div", { class: "workspace" }, shell.topbar, shell.content), shell.drawer);
    applyTheme(localStorage.getItem(THEME_KEY) || "system");
    let booted = false;
    const loadRepositories = () => {
      if (booted) return;
      booted = true;
      void boot().catch((error) => {
        store.error = error instanceof Error ? error.message : String(error);
        schedule("view");
      });
    };
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(localStorage.getItem(THEME_KEY) || "system"));
    window.addEventListener("hashchange", () => {
      if (resolveHash(window.location.hash).id === "setup") forgetSetup();
      loadRepositories();
      schedule("view");
    });
    window.addEventListener("keydown", (event) => {
      if (paletteKeys(event)) return;
      if (event.key === "Escape" && store.drawer && !document.querySelector(".dialog-backdrop, .palette-backdrop")) toggleDrawer(false);
    });
    configurePalette({ cycleTheme, syncCopies, showPlace });
    subscribe(schedule);
    onStatus((repo) => {
      if (repo === store.repo) emit("chrome");
    });
    schedule("view");
    startLive();
    loadRepositories();
  }
})();
