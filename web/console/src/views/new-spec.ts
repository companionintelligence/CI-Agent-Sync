// "New spec": the confirmation that writes a starter spec/<area>/index.md. Home's "Write a
// spec", the left column's New spec link, the palette and a do=new-spec address all open
// this one.

import { confirmDialog, h, toast } from "../dom.ts";
import { api } from "../api.ts";
import { forgetStatus, peekStatus } from "../status.ts";
import { emit, refreshDots, store, track } from "../store.ts";

/** `focusName` puts the keyboard in the name field, for an address that opens the dialog. */
export async function askNewSpec(repo: string = store.repo, options: { focusName?: boolean } = {}): Promise<void> {
  // A read-only repository takes no spec: say why instead of asking.
  const readOnly = peekStatus(repo)?.read_only;
  if (readOnly) {
    toast(readOnly, "warn");
    return;
  }
  const input = h("input", { type: "text", placeholder: "notes or billing/refunds", "aria-label": "Spec area name", autocomplete: "off" }) as HTMLInputElement;
  const answer = confirmDialog("New spec", h("div", null, h("p", null, "Writes a starter ", h("code", null, "spec/<area>/index.md"), " with one story and rule. It never overwrites a file with content."), input), "Create spec");
  if (options.focusName) input.focus();
  if (!(await answer)) return;
  try {
    const result = await track("New spec", () => api.specNew(repo, input.value.trim()), undefined, repo);
    toast(result.message ?? "Created", result.status === "ok" ? "ok" : "error");
    store.specs.delete(repo);
    forgetStatus(repo);
    refreshDots();
    emit();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}
