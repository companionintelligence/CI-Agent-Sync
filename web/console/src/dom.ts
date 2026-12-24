// A small DOM toolkit: elements from plain calls, no framework and no innerHTML for data.

export type Child = Node | string | number | false | null | undefined | Child[];
export type Props = Record<string, unknown> & { class?: string; style?: string };

/**
 * Build an element. `on*` props become listeners; text children are always text nodes. `style`
 * goes through the element's style object: the console's page policy refuses a style attribute.
 */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key.startsWith("on") && typeof value === "function") {
        element.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key === "class") {
        element.className = String(value);
      } else if (key === "style") {
        element.style.cssText = String(value);
      } else if (key === "dataset" && typeof value === "object") {
        for (const [name, data] of Object.entries(value as Record<string, string>)) element.dataset[name] = data;
      } else if (value === true) {
        element.setAttribute(key, "");
      } else {
        element.setAttribute(key, String(value));
      }
    }
  }
  append(element, children);
  return element;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else parent.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** Build an SVG element with attributes. */
export function s(tag: string, attrs: Record<string, string | number | undefined> = {}, ...children: (SVGElement | string)[]): SVGElement {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) if (value !== undefined) element.setAttribute(key, String(value));
  for (const child of children) element.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  return element;
}

/** Replace a container's children. */
export function mount(container: Element, ...children: Child[]): void {
  container.replaceChildren();
  append(container, children);
}

/**
 * What a redraw finds a focused control by: its `data-focus` key, its id, or else its tag,
 * link and label (or text). A control whose text changes, such as a count, carries a key.
 */
function focusKey(element: Element): string {
  const key = element.getAttribute("data-focus");
  if (key) return `key:${key}`;
  if (element.id) return `id:${element.id}`;
  const label = element.getAttribute("aria-label");
  return [element.tagName, element.getAttribute("href") ?? "", label ?? (element.textContent ?? "").trim()].join("\n");
}

/** Whether the element is on the page and neither it nor a part around it is hidden. */
function shown(element: Element): boolean {
  return element.isConnected && !element.closest("[hidden]");
}

/**
 * Note where `active` is inside `root`; the returned function gives it the keyboard, or gives it
 * to the control a redraw put in its place. When that is gone, hidden, or cannot take focus
 * because it is now disabled, the nearest part around it that is still shown and has a tabindex
 * takes it, and failing that `fallback`.
 */
function holdPlace(root: Element, active: Element, fallback: HTMLElement | null): () => void {
  const key = focusKey(active);
  const peers = () => Array.from(root.querySelectorAll<HTMLElement>(active.tagName)).filter((item) => focusKey(item) === key && shown(item));
  const index = peers().indexOf(active as HTMLElement);
  const around: HTMLElement[] = [];
  for (let part = active.parentElement; part && part !== root; part = part.parentElement) around.push(part);
  return () => {
    const found = peers();
    const target = shown(active) ? (active as HTMLElement) : found[Math.min(index, found.length - 1)];
    target?.focus({ preventScroll: true });
    if (target && document.activeElement === target) return;
    (around.find((part) => part.hasAttribute("tabindex") && shown(part)) ?? fallback)?.focus({ preventScroll: true });
  };
}

/**
 * Redraw a container without dropping keyboard focus to the page's body: the control that had
 * focus gets it back once the redraw has replaced it, or a part around it, or else the container
 * (it needs tabindex="-1"), as holdPlace finds it.
 */
export function keepFocus(container: HTMLElement, redraw: () => void): void {
  const active = document.activeElement;
  if (!active || active === container || !container.contains(active)) {
    redraw();
    return;
  }
  const giveBack = holdPlace(container, active, container);
  redraw();
  if (!shown(active)) giveBack();
}

/**
 * Note where the keyboard is as a layer opens over the page; the returned function gives it back
 * as the layer closes: to that control, or what a redraw meanwhile put in its place, as
 * keepFocus does, or else to the page's content.
 */
export function rememberFocus(): () => void {
  const active = document.activeElement;
  const content = document.getElementById("content");
  if (!active || active === document.body) return () => content?.focus({ preventScroll: true });
  return holdPlace(document.body, active, content);
}

/**
 * Take the keyboard where a followed address landed: the place scrolled to, or the part of it,
 * marked data-landing (it needs tabindex="-1" unless it is a control). It stays put when it is
 * in that place already, as after a pick there, and while a dialog or the palette holds it.
 */
export function takeLanding(place: Element | null | undefined): void {
  const landing = place?.hasAttribute("data-landing") ? place : place?.querySelector("[data-landing]");
  if (!place || !landing || place.contains(document.activeElement) || document.querySelector(".dialog-backdrop, .palette-backdrop")) return;
  (landing as HTMLElement).focus({ preventScroll: true });
}

/** Inline `code` spans inside otherwise plain text, safely. */
export function prose(text: string): Child[] {
  return text.split(/(`[^`]+`)/u).filter(Boolean).map((part) => (part.startsWith("`") && part.endsWith("`") ? h("code", null, part.slice(1, -1)) : part));
}

/** Copy text and flash the button's label. */
export async function copy(text: string, button?: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    if (button) flash(button, "Copied");
  } catch {
    if (button) flash(button, "Select and copy");
  }
}

function flash(button: HTMLElement, label: string): void {
  const before = button.textContent;
  button.textContent = label;
  button.setAttribute("data-flash", "");
  window.setTimeout(() => {
    button.textContent = before;
    button.removeAttribute("data-flash");
  }, 1400);
}

/** A command block with a copy button. */
export function commandBlock(command: string, label = "Run in Terminal"): HTMLElement {
  // The key finds this button again after a redraw, even while its label flashes "Copied".
  const button = h("button", { class: "copy", type: "button", "data-focus": `copy:${label}`, onclick: () => copy(command, button) }, "Copy");
  return h("div", { class: "command" }, h("div", { class: "command-head" }, h("span", null, label), button), h("pre", null, h("code", null, command)));
}

/** A one-line command with an inline copy affordance. */
export function commandLine(command: string): HTMLElement {
  const button = h("button", { class: "copy inline", type: "button", "aria-label": `Copy ${command}`, onclick: () => copy(command, button) }, "Copy");
  return h("div", { class: "command-line" }, h("code", null, command), button);
}

export type Tone = "ok" | "warn" | "error" | "info" | "muted" | "accent";

export function pill(label: string, tone: Tone = "muted", title?: string): HTMLElement {
  return h("span", { class: `pill tone-${tone}`, title }, label);
}

export function statusTone(status: string | undefined): Tone {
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

export function emptyState(title: string, body: Child, action?: Child): HTMLElement {
  return h("div", { class: "empty" }, h("strong", null, title), h("p", null, body), action);
}

export function section(title: string, kicker: string | null, ...children: Child[]): HTMLElement {
  return h("section", { class: "panel" }, h("header", { class: "panel-head" }, kicker ? h("span", { class: "kicker" }, kicker) : null, h("h2", null, title)), ...children);
}

/**
 * An in-page confirmation (no native dialog), resolved true only by the confirm button. As it
 * closes, before the answer is acted on, the keyboard goes back to what asked (rememberFocus).
 */
export function confirmDialog(title: string, body: Child, confirmLabel = "Confirm", tone: "primary" | "danger" = "primary"): Promise<boolean> {
  return new Promise((resolveChoice) => {
    const giveBack = rememberFocus();
    const finish = (value: boolean) => {
      backdrop.remove();
      window.removeEventListener("keydown", onKey);
      giveBack();
      resolveChoice(value);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") finish(false);
    };
    const confirmButton = h("button", { class: tone === "danger" ? "danger-button" : "primary-button", type: "button", onclick: () => finish(true) }, confirmLabel);
    const backdrop = h(
      "div",
      { class: "dialog-backdrop", onclick: (event: Event) => { if (event.target === backdrop) finish(false); } },
      h(
        "div",
        { class: "dialog", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "dialog-title" },
        h("h2", { id: "dialog-title" }, title),
        h("div", { class: "dialog-body" }, body),
        h("footer", null, h("button", { class: "secondary-button", type: "button", onclick: () => finish(false) }, "Cancel"), confirmButton),
      ),
    );
    window.addEventListener("keydown", onKey);
    document.body.appendChild(backdrop);
    confirmButton.focus();
  });
}

/** A transient message in the corner. */
export function toast(message: string, tone: Tone = "info"): void {
  let host = document.getElementById("toasts");
  if (!host) {
    host = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
    document.body.appendChild(host);
  }
  const item = h("div", { class: `toast tone-${tone}` }, message);
  host.appendChild(item);
  window.setTimeout(() => item.remove(), 5200);
}
