// The rule editor, review diff and prototype routes over HTTP, against a console started on
// port 0 with a scratch workspace: what each serves, the sandbox headers on a prototype, and
// that both new actions keep the token, confirmation and same-origin guards.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TOKEN_HEADER } from "./atlas-web.ts";
import { ROOT, commandPath } from "./core.ts";
import { serializeNotes } from "./prototype-notes.ts";
import { sectionHash, sectionText } from "./spec-sections.ts";
import { ADD_RULE, NOTES_SPEC } from "./spec-rule-edit.test.ts";
import { FLOW_HTML, sampleNote } from "./prototypes.test.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function writeRel(root: string, rel: string, data: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
}

type Answer = { status: number; headers: Record<string, string | string[] | undefined>; text: string };

// node:http, not fetch: a test must be able to send any Origin and read every body to the end.
function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return new Promise((resolveAnswer, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }), ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolveAnswer({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

function startConsole(workspace: string): Promise<{ port: number; stop: () => void }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", "--port", "0"], { cwd: ROOT, env: { ...process.env, CI_ROOT: workspace }, stdio: ["ignore", "pipe", "pipe"] });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  return new Promise((resolveStart, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`the console did not start within 10 seconds: ${output}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(output);
      if (match) {
        clearTimeout(timer);
        resolveStart({ port: Number(match[1]), stop });
      }
    });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function json(answer: Answer): Record<string, any> {
  try {
    return JSON.parse(answer.text);
  } catch {
    throw new Error(`expected JSON, got ${answer.status}: ${answer.text.slice(0, 200)}`);
  }
}

export async function specConsoleRouteChecks(): Promise<void> {
  // The console never frames a prototype with the console's own origin.
  for (const file of ["web/console/src/views/prototypes.ts", "web/console/console.js"]) {
    const source = readFileSync(join(ROOT, file), "utf8");
    assert(source.includes("allow-scripts") && !source.includes("allow-same-origin"), `${file} does not frame prototypes with sandbox="allow-scripts" alone`);
  }

  const workspace = mkdtempSync(join(tmpdir(), "ci-console-routes-"));
  const demo = join(workspace, "demo");
  writeRel(demo, "spec/notes.md", NOTES_SPEC);
  writeRel(demo, "prototype/flow.html", FLOW_HTML);
  writeRel(demo, "prototype/plain.txt", "not a page\n");
  writeRel(workspace, "secret.html", "<p>TOP SECRET outside the repo</p>\n");
  symlinkSync(join(workspace, "secret.html"), join(demo, "prototype", "escape.html"));
  const git = commandPath("git");
  if (git) spawnSync(git, ["init", "-q", demo], { stdio: "ignore", timeout: 10_000 });
  else mkdirSync(join(demo, ".git"));
  // A second checkout whose prototype folder is a link out of it.
  const linked = join(workspace, "linked");
  mkdirSync(join(linked, ".git"), { recursive: true });
  writeRel(workspace, "elsewhere/flow.html", FLOW_HTML);
  symlinkSync(join(workspace, "elsewhere"), join(linked, "prototype"));

  const server = await startConsole(workspace);
  const { port } = server;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const page = await call(port, "GET", "/");
    const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/u.exec(page.text)?.[1] ?? "";
    assert(token !== "", "the console page carries no token");
    const read = (path: string, headers: Record<string, string> = {}) => call(port, "GET", path, headers);
    const fromPage = { "content-type": "application/json", origin, [TOKEN_HEADER]: token };
    const post = (name: string, body: unknown, headers: Record<string, string> = fromPage) => call(port, "POST", `/api/action/${name}`, headers, typeof body === "string" ? body : JSON.stringify(body));

    // ---- prototypes ----
    const listed = await read("/api/console/prototypes?repo=demo");
    const list = json(listed);
    assert(listed.status === 200 && list.folder === true && JSON.stringify(list.prototypes.map((item: { name: string }) => item.name)) === JSON.stringify(["flow"]) && list.skipped === 1, `the prototype list is wrong: ${listed.text}`);

    const served = await read("/api/console/prototype?repo=demo&name=flow", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" });
    const csp = String(served.headers["content-security-policy"] ?? "");
    for (const directive of ["sandbox allow-scripts", "default-src 'none'", "style-src 'unsafe-inline'", "script-src 'unsafe-inline'", "img-src data:"]) {
      assert(csp.split(";").map((part) => part.trim()).includes(directive), `the prototype CSP lacks ${directive}: ${csp}`);
    }
    const directives = csp.split(";").map((part) => part.trim());
    assert(!csp.includes("allow-same-origin") && !csp.includes("connect-src") && directives.filter((part) => !part.startsWith("frame-ancestors ")).every((part) => !/https?:/u.test(part)), `the prototype CSP lets the page out of its sandbox: ${csp}`);
    assert(served.status === 200 && String(served.headers["content-type"]).startsWith("text/html") && served.headers["x-content-type-options"] === "nosniff", "a prototype is not served as nosniff HTML");
    // Only the console's own origin may frame a prototype.
    assert(served.headers["x-frame-options"] === "SAMEORIGIN" && directives.includes(`frame-ancestors 'self' ${origin}`), `the console cannot frame a prototype, or another page can: ${csp}`);
    assert(served.text.includes("<title>Save flow</title>") && served.text.includes('<script data-agent-atlas="comment-mode">') && served.text.includes(JSON.stringify(origin)), "the served prototype lost its content or its comment script");
    assert(!served.text.includes(token) && !served.text.includes("agent-atlas-token"), "a prototype was served with the console's token");

    for (const [name, status] of [["../secret", 400], ["..", 400], ["a/b", 400], ["a%2Fb", 400], ["%2e%2e", 400], ["flow.html", 400], ["", 400], ["escape", 403], ["plain", 404], ["missing", 404]] as const) {
      const answer = await read(`/api/console/prototype?repo=demo&name=${name}`);
      assert(answer.status === status && !answer.text.includes("TOP SECRET") && String(answer.headers["content-security-policy"]).startsWith("sandbox allow-scripts"), `prototype ${name} answered ${answer.status}, not ${status}`);
    }
    for (const [path, status] of [["/api/console/prototype?repo=linked&name=flow", 403], ["/api/console/prototypes?repo=linked", 403], ["/api/console/prototype?repo=..%2Fdemo&name=flow", 404], ["/api/console/prototypes?repo=nothing", 404]] as const) {
      const answer = await read(path);
      assert(answer.status === status, `${path} answered ${answer.status}, not ${status}`);
    }
    assert((await read("/api/console/prototype?repo=demo&name=flow", { "sec-fetch-site": "cross-site" })).status === 403, "another site could load a prototype through the console");

    // ---- prototype notes ----
    const note = sampleNote();
    for (const [label, headers, body, status] of [
      ["without the token", { "content-type": "application/json", origin }, { repo: "demo", notes: [note], base: "", confirm: true }, 403],
      ["without confirmation", fromPage, { repo: "demo", notes: [note], base: "" }, 400],
      ["from another origin", { ...fromPage, origin: "http://attacker.test" }, { repo: "demo", notes: [note], base: "", confirm: true }, 403],
      ["as text/plain", { ...fromPage, "content-type": "text/plain" }, { repo: "demo", notes: [note], base: "", confirm: true }, 415],
      ["with an unknown field", fromPage, { repo: "demo", notes: [{ ...note, html: "<b>" }], base: "", confirm: true }, 400],
      ["with too many notes", fromPage, { repo: "demo", notes: Array.from({ length: 501 }, (_, index) => ({ ...note, id: `n${index}` })), base: "", confirm: true }, 400],
      ["over 128 KB as a file", fromPage, { repo: "demo", notes: Array.from({ length: 70 }, (_, index) => ({ ...note, id: `n${index}`, comment: "x".repeat(2_000) })), base: "", confirm: true }, 400],
      ["for a repo outside the workspace", fromPage, { repo: "../demo", notes: [note], base: "", confirm: true }, 404],
    ] as const) {
      const answer = await post("prototype-notes", body, headers);
      assert(answer.status === status, `prototype-notes ${label} answered ${answer.status}, not ${status}: ${answer.text.slice(0, 200)}`);
    }
    // fetch, because it reads an early 413 while the body is still being sent; every body is read.
    const oversized = await fetch(`${origin}/api/action/prototype-notes`, { method: "POST", headers: fromPage, body: JSON.stringify({ repo: "demo", notes: [note], base: "", padding: "x".repeat(300_000), confirm: true }) });
    const oversizedText = await oversized.text();
    assert(oversized.status === 413, `an oversized notes body answered ${oversized.status}: ${oversizedText.slice(0, 200)}`);
    const notesPath = join(demo, "prototype", "notes.json");
    let missing = false;
    try {
      readFileSync(notesPath);
    } catch {
      missing = true;
    }
    assert(missing, "a refused notes save wrote prototype/notes.json");

    const saved = await post("prototype-notes", { repo: "demo", notes: [note], base: "", confirm: true });
    const savedBody = json(saved);
    assert(saved.status === 200 && savedBody.status === "ok" && readFileSync(notesPath, "utf8") === serializeNotes([note]), `notes were not saved: ${saved.text}`);
    const stale = await post("prototype-notes", { repo: "demo", notes: [], base: "", confirm: true });
    assert(stale.status === 409 && readFileSync(notesPath, "utf8") === serializeNotes([note]), "a stale notes save overwrote the file");
    const relisted = json(await read("/api/console/prototypes?repo=demo"));
    assert(relisted.base === savedBody.base && relisted.notes.length === 1 && relisted.notes[0].id === note.id, "the saved notes are not listed with their hash");

    // ---- one rule's section ----
    const specPath = join(demo, "spec", "notes.md");
    const ruleQuery = `/api/console/spec-rule?repo=demo&file=${encodeURIComponent("spec/notes.md")}&rule=${encodeURIComponent(ADD_RULE)}`;
    const rule = await read(ruleQuery);
    const ruleBody = json(rule);
    assert(rule.status === 200 && ruleBody.content.startsWith("### Adding a note counts it") && ruleBody.base === sectionHash(sectionText(NOTES_SPEC, ADD_RULE) ?? "") && ruleBody.eol === "lf", `the rule source is wrong: ${rule.text.slice(0, 300)}`);
    for (const path of ["/api/console/spec-rule?repo=demo&file=..%2Fpackage.json&rule=x", `/api/console/spec-rule?repo=demo&file=spec%2Fnotes.md&rule=${encodeURIComponent("Story: Writing notes / Nothing")}`]) {
      assert((await read(path)).status === 404, `${path} did not 404`);
    }
    const edited = ruleBody.content.replace("grows the count by one", "grows the count by exactly one");
    const ruleSave = (extra: Record<string, unknown>) => ({ repo: "demo", file: "spec/notes.md", rule: ADD_RULE, base: ruleBody.base, content: edited, confirm: true, ...extra });
    const before = readFileSync(specPath, "utf8");
    for (const [label, headers, body, status] of [
      ["without the token", { "content-type": "application/json", origin }, ruleSave({}), 403],
      ["with a wrong token", { ...fromPage, [TOKEN_HEADER]: "0".repeat(43) }, ruleSave({}), 403],
      ["without confirmation", fromPage, ruleSave({ confirm: undefined }), 400],
      ["from another origin", { ...fromPage, origin: "http://attacker.test" }, ruleSave({}), 403],
      ["from another site", { "content-type": "application/json", "sec-fetch-site": "cross-site", [TOKEN_HEADER]: token }, ruleSave({}), 403],
      ["for a file outside the specs", fromPage, ruleSave({ file: "../package.json" }), 404],
      ["that would not parse", fromPage, ruleSave({ content: "### Adding a note counts it\n\nNo model any more.\n" }), 400],
      ["that adds a story", fromPage, ruleSave({ content: `${edited}\n## Story: Sneaked in\n` }), 400],
    ] as const) {
      const answer = await post("spec-rule-save", body, headers);
      assert(answer.status === status, `spec-rule-save ${label} answered ${answer.status}, not ${status}: ${answer.text.slice(0, 200)}`);
    }
    const tooLarge = await fetch(`${origin}/api/action/spec-rule-save`, { method: "POST", headers: fromPage, body: JSON.stringify(ruleSave({ content: "x".repeat(300_000) })) });
    const tooLargeText = await tooLarge.text();
    assert(tooLarge.status === 413, `an oversized rule body answered ${tooLarge.status}: ${tooLargeText.slice(0, 200)}`);
    assert(readFileSync(specPath, "utf8") === before, "a refused rule save changed the spec");

    const ruleSaved = await post("spec-rule-save", ruleSave({}));
    const ruleSavedBody = json(ruleSaved);
    const after = readFileSync(specPath, "utf8");
    assert(ruleSaved.status === 200 && after === before.replace("grows the count by one", "grows the count by exactly one"), `a rule save changed more than its section: ${ruleSaved.text}`);
    assert(ruleSavedBody.base === sectionHash(sectionText(after, ADD_RULE) ?? "") && json(await read(ruleQuery)).base === ruleSavedBody.base, "the saved rule's hash differs from the file's");
    const conflict = await post("spec-rule-save", ruleSave({ content: ruleBody.content }));
    assert(conflict.status === 409 && readFileSync(specPath, "utf8") === after, "a save from a stale hash overwrote the rule");

    // ---- review diffs ----
    const review = await read("/api/console/review-diff?repo=demo");
    const reviewBody = json(review);
    assert(review.status === 200 && reviewBody.status === "ok" && typeof reviewBody.reason === "string" && reviewBody.reason.includes("no spec/lock.json") && Array.isArray(reviewBody.diffs) && reviewBody.diffs.length > 0, `the review diff payload is wrong: ${review.text.slice(0, 300)}`);
    assert(reviewBody.diffs.every((diff: { removed: number; added: number }) => diff.removed === 0 && diff.added > 0), "an unsigned spec did not show as all added");
    assert((await read("/api/console/review-diff?repo=..%2Fdemo")).status === 404 && (await read("/api/console/review-diff?repo=demo", { "sec-fetch-site": "cross-site" })).status === 403, "review diffs answered for a bad repo or another site");
  } finally {
    server.stop();
    rmSync(workspace, { recursive: true, force: true });
  }
}
