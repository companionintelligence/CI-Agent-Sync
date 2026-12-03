// The pairing rules, written to spec/pairing/index.md. Pure: the time and the randomness come
// in as arguments, so the tests drive every case without waiting or guessing, and the same
// rules port line for line to Dart for a Flutter client (see README.md).

export type Device = { readonly id: number; readonly label: string; readonly keyHash: string; readonly pairedAt: string };
export type Offer = { readonly code: string; readonly expiresAt: number; readonly misses: number };
/** The offer lives in memory only; devices are stored. */
export type Pairing = { readonly offer: Offer | null; readonly devices: ReadonlyArray<Device>; readonly nextId: number };
export type Limits = { readonly codeTtlMs: number; readonly maxMisses: number; readonly maxDevices: number };
export type Refusal = "no-code" | "wrong-code" | "withdrawn" | "full";

export const LIMITS: Limits = { codeTtlMs: 120_000, maxMisses: 5, maxDevices: 5 };
export const MAX_LABEL = 40;
export const initial: Pairing = { offer: null, devices: [], nextId: 1 };

/** A six-digit code. `below(n)` must return a uniform whole number from 0 to n - 1 (crypto.randomInt). */
export function newCode(below: (n: number) => number): string {
  return String(below(1_000_000)).padStart(6, "0");
}

export function canOffer(state: Pairing, limits: Limits): boolean {
  return state.devices.length < limits.maxDevices;
}

/** Offer a code until now plus the code's lifetime. A new offer replaces the one before it. */
export function offer(state: Pairing, code: string, now: number, limits: Limits): Pairing | undefined {
  if (!canOffer(state, limits) || !/^\d{6}$/u.test(code)) return undefined;
  return { ...state, offer: { code, expiresAt: now + limits.codeTtlMs, misses: 0 } };
}

/** Drop an offer whose time is up (the model's tick past the lifetime). */
export function expire(state: Pairing, now: number): Pairing {
  return state.offer && now >= state.offer.expiresAt ? { ...state, offer: null } : state;
}

/** Compare two codes in time that does not depend on where they differ. */
function sameCode(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

export type ClaimInput = { readonly code: string; readonly label: string; readonly keyHash: string; readonly now: number; readonly at: string };
export type ClaimResult = { readonly state: Pairing; readonly device?: Device; readonly refusal?: Refusal };

/** Pair a device with the live code. The code is used up by success and withdrawn by too many misses. */
export function claim(state: Pairing, input: ClaimInput, limits: Limits): ClaimResult {
  const current = expire(state, input.now);
  const live = current.offer;
  if (!live) return { state: current, refusal: "no-code" };
  if (current.devices.length >= limits.maxDevices) return { state: { ...current, offer: null }, refusal: "full" };
  if (!sameCode(live.code, input.code)) {
    const misses = live.misses + 1;
    return misses >= limits.maxMisses
      ? { state: { ...current, offer: null }, refusal: "withdrawn" }
      : { state: { ...current, offer: { ...live, misses } }, refusal: "wrong-code" };
  }
  const device: Device = { id: current.nextId, label: input.label, keyHash: input.keyHash, pairedAt: input.at };
  return { state: { offer: null, devices: [...current.devices, device], nextId: current.nextId + 1 }, device };
}

export function canRevoke(state: Pairing, id: number): boolean {
  return state.devices.some((device) => device.id === id);
}

export function revoke(state: Pairing, id: number): Pairing | undefined {
  if (!canRevoke(state, id)) return undefined;
  return { ...state, devices: state.devices.filter((device) => device.id !== id) };
}

export function deviceForKey(state: Pairing, keyHash: string): Device | undefined {
  return state.devices.find((device) => device.keyHash === keyHash);
}

export function alwaysBounded(state: Pairing, limits: Limits): boolean {
  return state.devices.length <= limits.maxDevices;
}

export function alwaysIdsIssued(state: Pairing): boolean {
  const ids = state.devices.map((device) => device.id);
  return ids.every((id) => id < state.nextId) && new Set(ids).size === ids.length;
}

export function alwaysMissesBounded(state: Pairing, limits: Limits): boolean {
  return !state.offer || state.offer.misses < limits.maxMisses;
}

/** Decode a pairing request: exactly `code` (six digits) and `label` (1 to 40 characters). */
export function decodeClaim(raw: unknown): { code: string; label: string } | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "expected a JSON object";
  const unknown = Object.keys(raw).filter((key) => key !== "code" && key !== "label");
  if (unknown.length) return `unknown field: ${unknown[0]}`;
  const { code, label } = raw as { code?: unknown; label?: unknown };
  if (typeof code !== "string" || !/^\d{6}$/u.test(code)) return "code must be six digits";
  if (typeof label !== "string" || label.trim().length === 0 || label.trim().length > MAX_LABEL || /[\u0000-\u001f\u007f]/u.test(label)) return `label must be 1 to ${MAX_LABEL} printable characters`;
  return { code, label: label.trim() };
}

/** Decode the stored devices. Anything malformed is refused whole; an offer is never stored. */
export function parsePairing(raw: unknown): Pairing | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as { devices?: unknown; nextId?: unknown };
  if (!Array.isArray(value.devices) || !Number.isInteger(value.nextId)) return undefined;
  const devices: Device[] = [];
  for (const entry of value.devices) {
    const device = entry as Partial<Device>;
    if (!Number.isInteger(device.id) || typeof device.label !== "string" || typeof device.keyHash !== "string" || !/^[0-9a-f]{64}$/u.test(device.keyHash) || typeof device.pairedAt !== "string") return undefined;
    devices.push({ id: device.id as number, label: device.label, keyHash: device.keyHash, pairedAt: device.pairedAt });
  }
  const state: Pairing = { offer: null, devices, nextId: value.nextId as number };
  return alwaysIdsIssued(state) ? state : undefined;
}

const HELP = ["Commands: pair (show a pairing code), devices (list paired phones), revoke <id> (unpair one), help."];

/** The owner's terminal commands. Only the owner sees a code: it is printed there and nowhere else. */
export function ownerCommand(state: Pairing, line: string, context: { now: number; below: (n: number) => number }, limits: Limits): { state: Pairing; lines: string[] } {
  const [command = "", argument, extra] = line.trim().split(/\s+/u);
  if (command === "pair" && argument === undefined) {
    const next = offer(state, newCode(context.below), context.now, limits);
    if (!next) return { state, lines: [`No room for another device (${limits.maxDevices} paired). Revoke one first: devices, then revoke <id>.`] };
    const code = next.offer!.code;
    return { state: next, lines: [`Pairing code: ${code.slice(0, 3)} ${code.slice(3)}`, `Type it on the phone within ${Math.round(limits.codeTtlMs / 1000)} seconds. It works once; ${limits.maxMisses} wrong tries withdraw it.`] };
  }
  if (command === "devices" && argument === undefined) {
    if (!state.devices.length) return { state, lines: ["No phones paired."] };
    return { state, lines: state.devices.map((device) => `#${device.id} ${device.label} (paired ${device.pairedAt})`) };
  }
  if (command === "revoke" && argument !== undefined && extra === undefined) {
    const id = /^\d+$/u.test(argument) ? Number(argument) : Number.NaN;
    const device = state.devices.find((item) => item.id === id);
    const next = revoke(state, id);
    return next && device ? { state: next, lines: [`Revoked #${device.id} ${device.label}; its key no longer works.`] } : { state, lines: [`No paired phone #${argument}.`] };
  }
  if (command === "" || command === "help") return { state, lines: HELP };
  return { state, lines: [`Unknown command: ${line.trim()}`, ...HELP] };
}
