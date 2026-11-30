// Spec Studio: localhost-only side-by-side viewer/editor for Stories & Rules,
// live Layout previews (Storybook / Vite), and interactive States graphs, with
// 10-stage check runner and `spec/lock.json` Sign Off (`accept`).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, posix } from "node:path";
import { extractStateGraph, loadLiterateSpecs, type StateGraph } from "./spec-literate.ts";
import { diffAgainstLock, writeLockFile } from "./spec-lock.ts";
import { runSpecPipeline } from "./spec-pipeline.ts";
import { resolveInsideRepo } from "./verification.ts";

export const STUDIO_TOKEN_HEADER = "x-spec-studio-token";
const MAX_BODY_BYTES = 256 * 1024;
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);
const OWN_FETCH_SITES = new Set(["same-origin", "none"]);

export type StudioBoundary = {
  readonly port: number;
  readonly token: string;
};

function isOwnHost(host: string | undefined, port: number): boolean {
  const match = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::([0-9]{1,5}))?$/iu.exec(host ?? "");
  if (!match || Number(match[3] ?? 80) !== port) return false;
  const name = (match[1] ?? match[2]).toLowerCase();
  return LOOPBACK_NAMES.has(name);
}

function hasToken(value: string | string[] | undefined, expectedToken: string): boolean {
  if (typeof value !== "string") return false;
  const given = Buffer.from(value);
  const expected = Buffer.from(expectedToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function studioRefusal(
  method: string,
  pathname: string,
  headers: IncomingHttpHeaders,
  boundary: StudioBoundary,
): { status: number; message: string } | null {
  if (!isOwnHost(headers.host, boundary.port)) {
    return { status: 403, message: "Spec Studio only accepts loopback Host headers" };
  }
  if (!pathname.startsWith("/api/")) return null;
  const own = `http://${headers.host}`.toLowerCase();
  const origin = headers.origin?.toLowerCase();
  const site = headers["sec-fetch-site"] as string | undefined;
  if ((origin !== undefined && origin !== own) || (site !== undefined && !OWN_FETCH_SITES.has(site))) {
    return { status: 403, message: "Cross-origin requests are refused" };
  }
  if (method === "POST" || method === "PUT") {
    if (!/^application\/json\s*(;|$)/iu.test(headers["content-type"] ?? "")) {
      return { status: 415, message: "JSON Content-Type required" };
    }
    if (origin !== own && site !== "same-origin") {
      return { status: 403, message: "Same-origin request required" };
    }
    if (!hasToken(headers[STUDIO_TOKEN_HEADER], boundary.token)) {
      return { status: 403, message: "Invalid or missing Spec Studio token" };
    }
  }
  return null;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    let raw = "";
    let size = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        req.resume();
        rejectBody(new Error("Request body too large"));
        return;
      }
      raw += String(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          rejectBody(new Error("JSON object expected"));
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Connection": "close",
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Connection": "close",
  });
  res.end(html);
}

export function buildStudioPayload(repo: string): {
  repo: string;
  config: unknown;
  specs: ReadonlyArray<{
    file: string;
    moduleName: string;
    owner?: string;
    title: string;
    intro: string;
    stories: unknown;
    rules: unknown;
    raw: string;
    graph: StateGraph;
  }>;
  issues: unknown;
  review: unknown;
} {
  const loaded = loadLiterateSpecs(repo);
  const diff = diffAgainstLock(repo);
  return {
    repo,
    config: loaded.config,
    specs: loaded.specs.map((spec) => ({
      file: spec.file,
      moduleName: spec.moduleName,
      ...(spec.owner ? { owner: spec.owner } : {}),
      title: spec.title,
      intro: spec.intro,
      stories: spec.stories,
      rules: spec.rules,
      raw: spec.raw,
      graph: extractStateGraph(spec),
    })),
    issues: loaded.issues,
    review: diff,
  };
}

function renderStudioHtml(token: string, previewUrl: string): string {
  const safePreview = previewUrl.replace(/"/gu, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="spec-studio-token" content="${token}" />
<title>Spec Studio — Stories · Layout · States</title>
<style>
  :root { --bg: #0f172a; --panel: #1e293b; --border: #334155; --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8; --ok: #22c55e; --warn: #f59e0b; --err: #ef4444; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); height: 100vh; display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--border); background: #0b1120; flex-wrap: wrap; }
  header h1 { font-size: 15px; margin: 0; font-weight: 600; color: #f8fafc; }
  .stages { display: flex; gap: 6px; flex-wrap: wrap; flex: 1; }
  .pill { font-size: 11px; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel); }
  .pill.ok { border-color: var(--ok); color: #86efac; }
  .pill.error { border-color: var(--err); color: #fca5a5; }
  .pill.warn { border-color: var(--warn); color: #fde68a; }
  .pill.skipped { color: var(--muted); }
  button { background: #1d4ed8; color: white; border: none; border-radius: 6px; padding: 6px 12px; font-size: 12px; font-weight: 500; cursor: pointer; }
  button.secondary { background: var(--panel); border: 1px solid var(--border); color: var(--text); }
  button.accept { background: #15803d; }
  main { flex: 1; display: grid; grid-template-columns: 1.15fr 1fr 1fr; min-height: 0; }
  section { border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; }
  section:last-child { border-right: none; }
  .pane-head { padding: 8px 12px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .pane-body { flex: 1; overflow: auto; padding: 12px; }
  select, input[type="text"] { background: #0f172a; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 4px 8px; font-size: 12px; }
  textarea { width: 100%; min-height: 220px; background: #0b1120; color: #e2e8f0; border: 1px solid var(--border); border-radius: 6px; padding: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.45; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
  .card.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .card h3 { margin: 0 0 4px; font-size: 13px; color: #f8fafc; }
  .meta { font-size: 11px; color: var(--muted); margin-bottom: 6px; }
  pre { margin: 6px 0 0; padding: 8px; background: #0b1120; border-radius: 6px; overflow: auto; font-size: 11px; }
  .preview-frame-wrap { flex: 1; display: flex; justify-content: center; align-items: flex-start; padding: 12px; overflow: auto; background: #020617; }
  iframe { border: 1px solid var(--border); background: white; border-radius: 8px; height: 100%; min-height: 480px; }
  svg { width: 100%; height: 100%; min-height: 460px; background: #0b1120; border-radius: 8px; border: 1px solid var(--border); }
  .status-line { font-size: 12px; color: var(--muted); padding: 4px 16px; border-top: 1px solid var(--border); background: #0b1120; }
</style>
</head>
<body>
<header>
  <h1>Spec Studio</h1>
  <div id="stages" class="stages"></div>
  <button id="run-check" type="button">Run Checks</button>
  <button id="accept-btn" class="accept" type="button">Sign Off (accept)</button>
</header>
<main>
  <section id="stories-pane">
    <div class="pane-head">
      <span>Stories &amp; Rules</span>
      <select id="spec-select"></select>
    </div>
    <div class="pane-body">
      <div id="review-banner"></div>
      <div id="stories-cards"></div>
      <div style="margin-top:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <span style="font-size:12px;color:var(--muted);">Edit Spec Markdown</span>
          <button id="save-spec" class="secondary" type="button">Save Spec</button>
        </div>
        <textarea id="spec-editor" spellcheck="false"></textarea>
      </div>
    </div>
  </section>
  <section id="layout-pane">
    <div class="pane-head">
      <span>Live Layout</span>
      <div style="display:flex;gap:6px;align-items:center;">
        <input id="preview-url" type="text" value="${safePreview}" style="width:170px;" />
        <select id="viewport">
          <option value="100%">Full</option>
          <option value="1200px">Desktop</option>
          <option value="768px">Tablet</option>
          <option value="390px">Mobile</option>
        </select>
        <button id="reload-preview" class="secondary" type="button">Load</button>
      </div>
    </div>
    <div class="preview-frame-wrap">
      <iframe id="preview-frame" title="Live Layout Preview" src="${safePreview}"></iframe>
    </div>
  </section>
  <section id="states-pane">
    <div class="pane-head">
      <span>States Graph</span>
      <span id="graph-meta" style="font-weight:400;text-transform:none;"></span>
    </div>
    <div class="pane-body">
      <svg id="state-svg" viewBox="0 0 640 520"></svg>
    </div>
  </section>
</main>
<div id="status-line" class="status-line">Ready</div>
<script>
const token = document.querySelector('meta[name="spec-studio-token"]').content;
let state = { specs: [], selected: 0, selectedRule: null };

function setStatus(msg) { document.getElementById("status-line").textContent = msg; }

async function loadSpecs() {
  const res = await fetch("/api/specs");
  const data = await res.json();
  state.specs = data.specs || [];
  state.review = data.review;
  const sel = document.getElementById("spec-select");
  sel.innerHTML = "";
  state.specs.forEach((s, idx) => {
    const opt = document.createElement("option");
    opt.value = String(idx);
    opt.textContent = s.file;
    sel.appendChild(opt);
  });
  if (state.selected >= state.specs.length) state.selected = 0;
  sel.value = String(state.selected);
  renderSelected();
}

function renderSelected() {
  const spec = state.specs[state.selected];
  const cards = document.getElementById("stories-cards");
  const editor = document.getElementById("spec-editor");
  const banner = document.getElementById("review-banner");
  const findings = (state.review && state.review.findings || []).filter(f => !spec || f.specFile === spec.file);
  banner.innerHTML = findings.length ? '<div class="card" style="border-color:var(--warn);"><strong>Pending review (' + findings.length + '):</strong> ' + findings.map(f => f.detail).join(" · ") + '</div>' : '';
  if (!spec) { cards.innerHTML = "<p>No literate specs found.</p>"; editor.value = ""; renderGraph(null); return; }
  editor.value = spec.raw || "";
  cards.innerHTML = "";
  for (const story of spec.stories || []) {
    const sh = document.createElement("div");
    sh.className = "meta";
    sh.innerHTML = "<strong>Story: " + escapeHtml(story.title) + "</strong> " + escapeHtml(story.text || "");
    cards.appendChild(sh);
    for (const rule of story.rules || []) {
      const div = document.createElement("div");
      div.className = "card" + (state.selectedRule === rule.key ? " active" : "");
      div.dataset.ruleKey = rule.key;
      const quint = (rule.quintBlocks || []).map(b => b.code).join("\\n");
      div.innerHTML = "<h3>" + escapeHtml(rule.heading) + "</h3>" +
        (rule.prose ? "<div class='meta'>" + escapeHtml(rule.prose) + "</div>" : "") +
        "<pre>" + escapeHtml(quint) + "</pre>";
      div.onclick = () => { state.selectedRule = rule.key; renderSelected(); };
      cards.appendChild(div);
    }
  }
  renderGraph(spec.graph);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function renderGraph(graph) {
  const svg = document.getElementById("state-svg");
  const meta = document.getElementById("graph-meta");
  svg.innerHTML = "";
  if (!graph) { meta.textContent = ""; return; }
  meta.textContent = graph.moduleName + (graph.stateType ? " : " + graph.stateType : "");
  const nodes = graph.nodes || [];
  const edges = graph.edges || [];
  const pos = new Map();
  const cx = 320, cy = 240, r = 165;
  nodes.forEach((n, i) => {
    const angle = (i / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
    pos.set(n.id, { x: nodes.length === 1 ? cx : cx + Math.cos(angle) * r, y: nodes.length === 1 ? cy : cy + Math.sin(angle) * r });
  });
  const ns = "http://www.w3.org/2000/svg";
  for (const e of edges) {
    const p1 = pos.get(e.from) || { x: cx, y: cy };
    const p2 = pos.get(e.to) || { x: cx, y: cy };
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", String(p1.x)); line.setAttribute("y1", String(p1.y));
    line.setAttribute("x2", String(p2.x)); line.setAttribute("y2", String(p2.y));
    line.setAttribute("stroke", state.selectedRule === e.ruleKey ? "#38bdf8" : "#64748b");
    line.setAttribute("stroke-width", state.selectedRule === e.ruleKey ? "3" : "1.8");
    svg.appendChild(line);
    const lbl = document.createElementNS(ns, "text");
    lbl.setAttribute("x", String((p1.x + p2.x) / 2));
    lbl.setAttribute("y", String((p1.y + p2.y) / 2 - 6));
    lbl.setAttribute("fill", "#cbd5e1");
    lbl.setAttribute("font-size", "11");
    lbl.setAttribute("text-anchor", "middle");
    lbl.textContent = e.label + (e.guard ? " [" + e.guard + "]" : "");
    lbl.style.cursor = "pointer";
    lbl.onclick = () => { state.selectedRule = e.ruleKey; renderSelected(); };
    svg.appendChild(lbl);
  }
  for (const n of nodes) {
    const p = pos.get(n.id);
    const g = document.createElementNS(ns, "g");
    g.style.cursor = "pointer";
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", String(p.x - 64)); rect.setAttribute("y", String(p.y - 18));
    rect.setAttribute("width", "128"); rect.setAttribute("height", "36"); rect.setAttribute("rx", "10");
    rect.setAttribute("fill", n.kind === "initial" ? "#1e3a8a" : n.kind === "goal" ? "#14532d" : "#1e293b");
    rect.setAttribute("stroke", "#38bdf8");
    const txt = document.createElementNS(ns, "text");
    txt.setAttribute("x", String(p.x)); txt.setAttribute("y", String(p.y + 4));
    txt.setAttribute("fill", "#f8fafc"); txt.setAttribute("font-size", "11"); txt.setAttribute("text-anchor", "middle");
    txt.textContent = n.label.slice(0, 20);
    g.appendChild(rect); g.appendChild(txt);
    if (n.ruleKey) g.onclick = () => { state.selectedRule = n.ruleKey; renderSelected(); };
    svg.appendChild(g);
  }
}

async function runCheck() {
  setStatus("Running 10-stage checks...");
  const res = await fetch("/api/check", {
    method: "POST",
    headers: { "Content-Type": "application/json", "${STUDIO_TOKEN_HEADER}": token },
    body: "{}"
  });
  const data = await res.json();
  const container = document.getElementById("stages");
  container.innerHTML = "";
  for (const s of data.stages || []) {
    const span = document.createElement("span");
    span.className = "pill " + s.status;
    span.title = s.reason;
    span.textContent = (s.status === "ok" ? "✓ " : s.status === "error" ? "✗ " : "- ") + s.stage;
    container.appendChild(span);
  }
  setStatus("Checks complete");
}

document.getElementById("spec-select").onchange = (e) => { state.selected = Number(e.target.value); state.selectedRule = null; renderSelected(); };
document.getElementById("run-check").onclick = runCheck;
document.getElementById("save-spec").onclick = async () => {
  const spec = state.specs[state.selected];
  if (!spec) return;
  const res = await fetch("/api/spec/save", {
    method: "POST",
    headers: { "Content-Type": "application/json", "${STUDIO_TOKEN_HEADER}": token },
    body: JSON.stringify({ file: spec.file, content: document.getElementById("spec-editor").value })
  });
  const data = await res.json();
  setStatus(data.ok ? "Saved " + spec.file : "Save failed: " + data.error);
  await loadSpecs();
  await runCheck();
};
document.getElementById("accept-btn").onclick = async () => {
  const res = await fetch("/api/accept", {
    method: "POST",
    headers: { "Content-Type": "application/json", "${STUDIO_TOKEN_HEADER}": token },
    body: "{}"
  });
  const data = await res.json();
  setStatus(data.ok ? "Accepted into " + data.path : "Accept failed: " + data.error);
  await loadSpecs();
  await runCheck();
};
document.getElementById("reload-preview").onclick = () => {
  const frame = document.getElementById("preview-frame");
  frame.style.width = document.getElementById("viewport").value;
  frame.src = document.getElementById("preview-url").value;
};
document.getElementById("viewport").onchange = () => {
  document.getElementById("preview-frame").style.width = document.getElementById("viewport").value;
};

loadSpecs().then(runCheck);
</script>
</body>
</html>`;
}

export function createStudioServer(
  repo: string,
  options: { port?: number; previewUrl?: string; token?: string } = {},
): { server: Server; token: string; start: () => Promise<{ url: string; port: number }> } {
  const token = options.token ?? randomBytes(16).toString("hex");
  const previewUrl = options.previewUrl ?? "http://127.0.0.1:6006";
  let boundPort = options.port ?? 4321;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `127.0.0.1:${boundPort}`}`);
    const refuse = studioRefusal(req.method ?? "GET", url.pathname, req.headers, { port: boundPort, token });
    if (refuse) {
      sendJson(res, refuse.status, { ok: false, error: refuse.message });
      return;
    }

    if (req.method === "GET" && url.pathname === "/") {
      sendHtml(res, renderStudioHtml(token, previewUrl));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/specs") {
      sendJson(res, 200, buildStudioPayload(repo));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/spec/save") {
      try {
        const body = await readJsonBody(req);
        const relFile = typeof body.file === "string" ? posix.normalize(body.file.replace(/\\/gu, "/")) : "";
        const content = typeof body.content === "string" ? body.content : undefined;
        const { config } = loadLiterateSpecs(repo);
        if (!relFile.startsWith(`${config.specDir}/`) || !relFile.endsWith(".md") || content === undefined) {
          sendJson(res, 400, { ok: false, error: `file must be a .md inside ${config.specDir}/` });
          return;
        }
        const resolved = resolveInsideRepo(repo, relFile);
        if ("error" in resolved) {
          sendJson(res, 403, { ok: false, error: resolved.error });
          return;
        }
        mkdirSync(dirname(resolved.real), { recursive: true });
        writeFileSync(resolved.real, content, "utf8");
        sendJson(res, 200, { ok: true, file: relFile });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/check") {
      const pipeline = await runSpecPipeline(repo);
      sendJson(res, 200, { ok: !pipeline.stages.some((s) => s.status === "error"), ...pipeline });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/accept") {
      const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
      const pipeline = await runSpecPipeline(repo);
      if (pipeline.stages.some((s) => s.status === "error")) {
        sendJson(res, 409, { ok: false, error: "cannot accept while check stages fail", stages: pipeline.stages });
        return;
      }
      const saved = writeLockFile(repo, { allowUnproved: body.allowUnproved === true });
      sendJson(res, saved.ok ? 200 : 400, saved);
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  });

  return {
    server,
    token,
    start: () =>
      new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(options.port ?? 4321, "127.0.0.1", () => {
          const addr = server.address();
          boundPort = typeof addr === "object" && addr ? addr.port : boundPort;
          resolveListen({ url: `http://127.0.0.1:${boundPort}`, port: boundPort });
        });
      }),
  };
}
