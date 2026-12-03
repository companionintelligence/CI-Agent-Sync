// The account store, written to the rules in spec/accounts/index.md. It is pure: the shell in
// src/server.ts owns HTTP, keys, the data file and the audit log, and every change goes
// through these functions, so the spec's guards hold for every request.

export type Item = { readonly id: number; readonly owner: number; readonly text: string; readonly createdAt: string };
/** An account holds the sha256 of its key, never the key itself. */
export type Account = { readonly id: number; readonly keyHash: string; readonly createdAt: string };
export type Store = { readonly accounts: ReadonlyArray<Account>; readonly items: ReadonlyArray<Item>; readonly nextAccount: number; readonly nextItem: number };
export type Limits = { readonly maxAccounts: number; readonly quota: number };

export const MAX_TEXT = 500;
export const initial: Store = { accounts: [], items: [], nextAccount: 1, nextItem: 1 };

export function isOpen(store: Store, owner: number): boolean {
  return store.accounts.some((account) => account.id === owner);
}

export function holds(store: Store, owner: number): number {
  return store.items.filter((item) => item.owner === owner).length;
}

export function canOpenAccount(store: Store, limits: Limits): boolean {
  return store.accounts.length < limits.maxAccounts;
}

/** Open an account for a key the shell made and hashed; undefined when there is no room. */
export function openAccount(store: Store, keyHash: string, at: string, limits: Limits): { store: Store; account: Account } | undefined {
  if (!canOpenAccount(store, limits) || !/^[0-9a-f]{64}$/u.test(keyHash) || store.accounts.some((account) => account.keyHash === keyHash)) return undefined;
  const account: Account = { id: store.nextAccount, keyHash, createdAt: at };
  return { store: { ...store, accounts: [...store.accounts, account], nextAccount: store.nextAccount + 1 }, account };
}

export function canAddItem(store: Store, owner: number, limits: Limits): boolean {
  return isOpen(store, owner) && holds(store, owner) < limits.quota;
}

export function addItem(store: Store, owner: number, text: string, at: string, limits: Limits): { store: Store; item: Item } | undefined {
  if (!canAddItem(store, owner, limits)) return undefined;
  const item: Item = { id: store.nextItem, owner, text, createdAt: at };
  return { store: { ...store, items: [...store.items, item], nextItem: store.nextItem + 1 }, item };
}

/** Everything an account may take away: its id, when it was opened, and its items. */
export function exportFor(store: Store, owner: number): { account: { id: number; createdAt: string }; items: Item[] } | undefined {
  const account = store.accounts.find((candidate) => candidate.id === owner);
  if (!account) return undefined;
  return { account: { id: account.id, createdAt: account.createdAt }, items: store.items.filter((item) => item.owner === owner) };
}

export function canEraseAccount(store: Store, owner: number): boolean {
  return isOpen(store, owner);
}

/** Remove the account and everything it holds. Ids are not reused afterwards. */
export function eraseAccount(store: Store, owner: number): { store: Store; erasedItems: number } | undefined {
  if (!canEraseAccount(store, owner)) return undefined;
  return {
    store: { ...store, accounts: store.accounts.filter((account) => account.id !== owner), items: store.items.filter((item) => item.owner !== owner) },
    erasedItems: holds(store, owner),
  };
}

export function accountForKey(store: Store, keyHash: string): Account | undefined {
  return store.accounts.find((account) => account.keyHash === keyHash);
}

export function alwaysWithinQuota(store: Store, limits: Limits): boolean {
  return store.accounts.every((account) => holds(store, account.id) <= limits.quota);
}

export function alwaysNoOrphans(store: Store): boolean {
  return store.items.every((item) => isOpen(store, item.owner));
}

export function alwaysIdsIssued(store: Store): boolean {
  return store.items.every((item) => item.id < store.nextItem) && store.accounts.every((account) => account.id < store.nextAccount);
}

/** Decode a new item from a request body: exactly one field, `text`, 1 to 500 characters. */
export function decodeNewItem(raw: unknown): { text: string } | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "expected a JSON object";
  const unknown = Object.keys(raw).filter((key) => key !== "text");
  if (unknown.length) return `unknown field: ${unknown[0]}`;
  const text = (raw as { text?: unknown }).text;
  if (typeof text !== "string") return "text must be a string";
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TEXT) return `text must be 1 to ${MAX_TEXT} characters`;
  return { text: trimmed };
}

/** Decode the stored file. Anything malformed or breaking a rule is refused whole, never half-read. */
export function parseStore(raw: unknown): Store | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Partial<Record<keyof Store, unknown>>;
  if (!Array.isArray(value.accounts) || !Array.isArray(value.items) || !Number.isInteger(value.nextAccount) || !Number.isInteger(value.nextItem)) return undefined;
  const accounts: Account[] = [];
  for (const entry of value.accounts) {
    const account = entry as Partial<Account>;
    if (!Number.isInteger(account.id) || typeof account.keyHash !== "string" || !/^[0-9a-f]{64}$/u.test(account.keyHash) || typeof account.createdAt !== "string") return undefined;
    accounts.push({ id: account.id as number, keyHash: account.keyHash, createdAt: account.createdAt });
  }
  const items: Item[] = [];
  for (const entry of value.items) {
    const item = entry as Partial<Item>;
    if (!Number.isInteger(item.id) || !Number.isInteger(item.owner) || typeof item.text !== "string" || typeof item.createdAt !== "string") return undefined;
    items.push({ id: item.id as number, owner: item.owner as number, text: item.text, createdAt: item.createdAt });
  }
  const store: Store = { accounts, items, nextAccount: value.nextAccount as number, nextItem: value.nextItem as number };
  return alwaysNoOrphans(store) && alwaysIdsIssued(store) ? store : undefined;
}
