// The old Specs view's entry, kept so the shell builds while the Spec screen lands.
// MERGE: delete this file once main.ts imports specView from ./spec-screen.ts.
import { fromLegacy, specView } from "./spec-screen.ts";
export const specsView = (params: URLSearchParams) => specView(fromLegacy(params));
