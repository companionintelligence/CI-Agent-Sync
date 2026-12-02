import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, commandPath, outputResult, parseArgs, parsePayload, printJson, runCommand } from "./core.ts";

type PreflightReport = {
  schema_version: 1;
  status: "ready" | "not_ready" | "error";
  ok: boolean;
  ready: boolean;
  locked: boolean | null;
  capture: string;
  screen_pt: number[] | null;
  not_ready: Array<{ why: string; recover: string }>;
  elapsed_ms?: number;
  detail?: string;
};

const USAGE = `agentctl phone — local iPhone bridge through Turbotap

Usage:
  agentctl phone doctor [--device NAME] [--timeout SECONDS] [--json]
  agentctl phone read [--device NAME]
  agentctl phone flow --allow-mutations [--device NAME] [--timeout SECONDS] STEP...

Notes:
  doctor  read-only WDA readiness and capture preflight; omits endpoint/session IDs
  read    read-only OCR plus the accessibility tree; works with the stop file active
  flow    requires explicit mutation opt-in and preserves Turbotap's local guards
`;

function usage(): void {
  console.log(USAGE);
}

function optionsValid(parsed: ReturnType<typeof parseArgs>, flags: string[], values: string[]): boolean {
  return [...parsed.flags].every((flag) => flags.includes(flag))
    && [...parsed.values.keys()].every((key) => values.includes(key));
}

function deviceArgs(device: string | undefined): string[] {
  return device ? ["--device", device] : [];
}

function executable(): string | null {
  const command = process.env.TURBOTAP_BIN || "turbotap";
  return commandPath(command) ? command : null;
}

function localMutationGuardsConfigured(deviceName?: string): boolean {
  const configuredPath = process.env.WDA_CONFIG;
  const primary = join(HOME, ".config", "turbotap", "config.json");
  const legacy = join(HOME, ".config", "iphone-wda", "config.json");
  const path = configuredPath
    ? configuredPath === "~" ? HOME : configuredPath.startsWith("~/") ? join(HOME, configuredPath.slice(2)) : configuredPath
    : existsSync(primary) ? primary : legacy;
  try {
    const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
    if (!config || typeof config !== "object" || Array.isArray(config)) return false;
    const devices = config.devices && typeof config.devices === "object" && !Array.isArray(config.devices) ? config.devices : {};
    const selected = deviceName || process.env.TURBOTAP_DEVICE || config.default_device || (Object.keys(devices).length === 1 ? Object.keys(devices)[0] : undefined);
    const device = selected && devices[selected] && typeof devices[selected] === "object" ? devices[selected] : {};
    const allowedApps = device.allowed_apps ?? config.allowed_apps;
    const denyAlso = device.deny_also ?? config.deny_also;
    const stopFile = device.stop_file ?? config.stop_file ?? process.env.TURBOTAP_STOP_FILE;
    const nonEmptyList = (value: unknown): boolean => Array.isArray(value)
      ? value.some((item) => typeof item === "string" && item.trim().length > 0)
      : typeof value === "string" && value.trim().length > 0;
    return nonEmptyList(allowedApps) && nonEmptyList(denyAlso) && typeof stopFile === "string" && stopFile.trim().length > 0;
  } catch {
    return false;
  }
}

function preflightReport(result: ReturnType<typeof runCommand>): PreflightReport {
  const payload = parsePayload(result.stdout) as Record<string, unknown> | undefined;
  const notReady = Array.isArray(payload?.not_ready)
    ? payload.not_ready.map((item) => {
      const reason = item && typeof item === "object" ? item as Record<string, unknown> : {};
      return { why: String(reason.why || "not ready"), recover: String(reason.recover || "inspect Turbotap preflight") };
    })
    : [];
  const screen = Array.isArray(payload?.screen_pt) && payload.screen_pt.length === 2
    && payload.screen_pt.every((value) => typeof value === "number" && Number.isFinite(value))
    ? payload.screen_pt as number[]
    : null;
  const ready = result.exitCode === 0 && payload?.ready === true;
  const hasPayload = Boolean(payload && typeof payload === "object");
  return {
    schema_version: 1,
    status: ready ? "ready" : hasPayload ? "not_ready" : "error",
    ok: ready,
    ready: payload?.ready === true,
    locked: typeof payload?.locked === "boolean" ? payload.locked : null,
    capture: typeof payload?.capture === "string" ? payload.capture : "unknown",
    screen_pt: screen,
    not_ready: notReady,
    ...(typeof payload?.elapsed_ms === "number" && Number.isFinite(payload.elapsed_ms) ? { elapsed_ms: payload.elapsed_ms } : {}),
    ...(!hasPayload ? {
      detail: result.timedOut ? "Turbotap preflight timed out" : result.errorCode === "ENOENT"
        ? "Turbotap could not be started"
        : "Turbotap did not return preflight JSON",
    } : {}),
  };
}

function phoneDoctor(args: string[]): number {
  const parsed = parseArgs(args);
  if (!optionsValid(parsed, ["--json"], ["--device", "--timeout"]) || parsed.positional.length) {
    console.error("phone doctor accepts only --device, --timeout, and --json");
    usage();
    return 2;
  }
  const seconds = Number(parsed.values.get("--timeout") || 30);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 300) {
    console.error("--timeout must be between 1 and 300 seconds");
    return 2;
  }
  const command = executable();
  if (!command) {
    const report: PreflightReport = {
      schema_version: 1, status: "error", ok: false, ready: false, locked: null,
      capture: "unknown", screen_pt: null, not_ready: [], detail: "Turbotap is not installed or not on PATH",
    };
    if (parsed.flags.has("--json")) printJson(report);
    else console.error(report.detail);
    return 2;
  }
  const device = parsed.values.get("--device") || process.env.TURBOTAP_DEVICE;
  const result = runCommand(command, [...deviceArgs(device), "preflight", "--require-ready"], {
    timeoutMs: seconds * 1_000,
    maxBuffer: 256 * 1024,
  });
  const report = preflightReport(result);
  if (parsed.flags.has("--json")) printJson(report);
  else {
    console.log(`iPhone preflight: ${report.status}; locked=${report.locked ?? "unknown"}; capture=${report.capture}`);
    if (report.screen_pt) console.log(`Screen points: ${report.screen_pt[0]} × ${report.screen_pt[1]}`);
    for (const item of report.not_ready) console.log(`Not ready: ${item.why}; ${item.recover}`);
    if (report.detail) console.error(report.detail);
  }
  return report.status === "ready" ? 0 : result.exitCode ?? 1;
}

function phoneRead(args: string[]): number {
  const parsed = parseArgs(args);
  if (!optionsValid(parsed, [], ["--device"]) || parsed.positional.length) {
    console.error("phone read accepts only --device");
    usage();
    return 2;
  }
  const command = executable();
  if (!command) { console.error("Turbotap is not installed or not on PATH"); return 2; }
  const device = parsed.values.get("--device") || process.env.TURBOTAP_DEVICE;
  const prefix = deviceArgs(device);
  const preflight = runCommand(command, [...prefix, "preflight", "--require-ready"], { timeoutMs: 30_000, maxBuffer: 256 * 1024 });
  const readiness = preflightReport(preflight);
  if (readiness.status !== "ready") {
    printJson({ schema_version: 1, ok: false, preflight: readiness, ocr: "", accessibility_tree: "" });
    return preflight.exitCode ?? 1;
  }
  const ocr = runCommand(command, [...prefix, "ocr"], { timeoutMs: 30_000, maxBuffer: 2 * 1024 * 1024 });
  const tree = runCommand(command, [...prefix, "tree"], { timeoutMs: 30_000, maxBuffer: 2 * 1024 * 1024 });
  const ok = ocr.exitCode === 0 && tree.exitCode === 0;
  printJson({
    schema_version: 1,
    ok,
    preflight: readiness,
    ocr: ocr.stdout.trim(),
    accessibility_tree: tree.stdout.trim(),
    ...(!ok ? { detail: "Turbotap screen read failed; run agentctl phone doctor" } : {}),
  });
  return ok ? 0 : 1;
}

function phoneFlow(args: string[]): number {
  const parsed = parseArgs(args);
  if (!parsed.flags.has("--allow-mutations")) {
    console.error("phone flow can change the iPhone; add --allow-mutations for this invocation");
    return 2;
  }
  if (!optionsValid(parsed, ["--allow-mutations"], ["--device", "--timeout"])) {
    console.error("phone flow does not accept guard-bypass options; app allowlists, deny rules, and stop files remain enforced by Turbotap");
    return 2;
  }
  if (!parsed.positional.length) { console.error("phone flow needs at least one Turbotap step"); usage(); return 2; }
  const perWaitSeconds = Number(parsed.values.get("--timeout") || 8);
  if (!Number.isFinite(perWaitSeconds) || perWaitSeconds < 1 || perWaitSeconds > 300) {
    console.error("--timeout must be between 1 and 300 seconds");
    return 2;
  }
  const command = executable();
  if (!command) { console.error("Turbotap is not installed or not on PATH"); return 2; }
  const device = parsed.values.get("--device") || process.env.TURBOTAP_DEVICE;
  if (!localMutationGuardsConfigured(device)) {
    console.error("phone flow requires a local Turbotap config with non-empty allowed_apps, deny_also, and stop_file settings");
    return 2;
  }
  const flowArgs = [...deviceArgs(device), "flow", "--timeout", String(perWaitSeconds), ...parsed.positional];
  const timeoutMs = Math.min(300_000, Math.max(30_000, (perWaitSeconds * parsed.positional.length + 20) * 1_000));
  return outputResult(runCommand(command, flowArgs, { timeoutMs, maxBuffer: 2 * 1024 * 1024 }));
}

export function phoneCommand(args: string[]): number {
  const target = args.shift() || "help";
  if (target === "help" || target === "--help" || target === "-h") { usage(); return 0; }
  if (target === "doctor" || target === "preflight") return phoneDoctor(args);
  if (target === "read") return phoneRead(args);
  if (target === "flow") return phoneFlow(args);
  console.error(`unknown phone command: ${target}`);
  usage();
  return 2;
}
