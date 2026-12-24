import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);

function endpoint(raw) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/mcp" || url.search || url.hash) {
    throw new Error("Use an HTTP(S) Android MCP URL ending in /mcp.");
  }
  return url.href;
}

function remoteProgram() {
  return fileURLToPath(new URL("dist/proxy.js", import.meta.resolve("mcp-remote/package.json")));
}

function configure(path, op, fields) {
  // Resolve the pinned bridge before replacing an existing connector.
  remoteProgram();
  let before;
  try {
    before = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const config = before === undefined ? {} : JSON.parse(before);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid Claude MCP config.");
  const servers = config.mcpServers ??= {};
  if (typeof servers !== "object" || Array.isArray(servers)) throw new Error("Invalid Claude MCP server table.");

  let changed = false;
  for (let index = 0; index < fields.length; index += 4) {
    const [name, url, reference, replaceUrl] = fields.slice(index, index + 4);
    if (!/^android-[a-z0-9-]+$/.test(name) || !/^op:\/\/[^\r\n]+\/credential$/.test(reference)) {
      throw new Error("Invalid Android connector name or 1Password reference.");
    }
    const old = Object.hasOwn(servers, name) ? servers[name] : undefined;
    const oldUrl = old?.url || (old?.args?.[0] === script && old.args[1] === "launch" ? old.args[3] : undefined);
    const target = endpoint(replaceUrl === "yes" ? url : oldUrl || url);
    const entry = { type: "stdio", command: process.execPath, args: [script, "launch", op, target, reference] };
    if (JSON.stringify(old) !== JSON.stringify(entry)) {
      servers[name] = entry;
      changed = true;
    }
  }
  if (!changed) return;

  const temp = mkdtempSync(join(dirname(path), ".android-mcp-"));
  chmodSync(temp, 0o700);
  try {
    const updated = join(temp, "config.json");
    writeFileSync(updated, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    let current;
    try {
      current = readFileSync(path, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (before !== current) throw new Error("Claude config changed during migration. Retry the install.");
    renameSync(updated, path);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function launch(op, url, reference) {
  const child = spawn(op, [
    "run", "--", process.execPath, remoteProgram(), endpoint(url), "--allow-http",
    "--transport", "http-only", "--header", 'Authorization: Bearer ${ANDROID_MCP_RUNTIME_TOKEN}',
  ], {
    stdio: "inherit",
    env: { ...process.env, ANDROID_MCP_RUNTIME_TOKEN: reference },
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  child.once("error", () => {
    console.error("Could not start the Android MCP connector through 1Password.");
    process.exitCode = 1;
  });
  child.once("exit", (code) => { process.exitCode = code ?? 1; });
}

const [mode, ...args] = process.argv.slice(2);
try {
  if (mode === "configure" && args.length >= 6 && (args.length - 2) % 4 === 0) {
    configure(args[0], args[1], args.slice(2));
  } else if (mode === "launch" && args.length === 3 && /^op:\/\/[^\r\n]+\/credential$/.test(args[2])) {
    launch(...args);
  } else {
    throw new Error("Invalid Android MCP helper arguments.");
  }
} catch {
  // Parse errors can quote config data. Keep errors here free of config values.
  console.error("Android MCP setup failed. Check the config, bridge dependency, and concurrent Claude config writes.");
  process.exitCode = 1;
}
