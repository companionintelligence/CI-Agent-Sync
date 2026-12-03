// State-machine picture for one literate spec: the initial value feeds the state, each event
// is a labelled loop on the state (with its guard), sum-type modes sit inside the state,
// `sometimes` / `leadsTo` goals hang off it, and invariants are listed as the shield.

import { s } from "./dom.ts";
import type { GraphEdge, StateGraph } from "./api.ts";

const ROW = 30;

function text(x: number, y: number, value: string, cls: string, anchor = "start"): SVGElement {
  return s("text", { x, y, class: cls, "text-anchor": anchor }, value);
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Render the graph as an SVG sized to its content. `onPick` gets the rule a mark belongs to. */
export function stateGraphSvg(graph: StateGraph, onPick: (ruleKey: string) => void): SVGElement {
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

  // initial → state
  const initY = height / 2;
  svg.appendChild(s("circle", { cx: 28, cy: initY, r: 9, class: "node-initial" }));
  svg.appendChild(text(28, initY + 28, "initial", "graph-caption", "middle"));
  const init = graph.edges.find((edge) => edge.from === "initial");
  const initPath = s("path", { d: `M 40 ${initY} L ${stateX - 6} ${initY}`, class: "edge", "marker-end": arrow });
  if (init) initPath.addEventListener("click", () => onPick(init.ruleKey));
  svg.appendChild(initPath);

  // the state, with its modes
  const state = s("g", { class: "node-state" });
  state.appendChild(s("rect", { x: stateX, y: stateY, width: stateW, height: stateH, rx: 8 }));
  state.appendChild(text(stateX + 16, stateY + 26, clip(stateLabel, 24), "node-title"));
  modes.forEach((mode, index) => {
    const y = stateY + 46 + index * 24;
    state.appendChild(s("g", { class: "mode", "data-mode": mode.label }, s("rect", { x: stateX + 14, y: y - 14, width: stateW - 28, height: 20, rx: 4, class: "mode-chip" }), text(stateX + 24, y, clip(mode.label, 26), "mode-label")));
  });
  if (!modes.length) state.appendChild(text(stateX + 16, stateY + 50, "record state", "graph-caption"));
  svg.appendChild(state);

  // events as loops leaving the right edge and returning
  const firstLoopY = height / 2 - (loops.length - 1) * ROW / 2;
  loops.forEach((edge: GraphEdge, index) => {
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
    group.addEventListener("keydown", (event) => { if ((event as KeyboardEvent).key === "Enter") onPick(edge.ruleKey); });
    svg.appendChild(group);
  });
  if (!loops.length) svg.appendChild(text(loopX + 24, height / 2 + 4, "no events declared", "graph-caption"));

  // edges between distinct nodes (rare in literate specs, kept generic)
  links.forEach((edge, index) => {
    const y = stateY + stateH + 18 + index * 18;
    const caption = text(stateX, y, `${edge.from} → ${edge.to}: ${edge.label}`, "graph-caption");
    caption.setAttribute("data-event", edge.label);
    svg.appendChild(caption);
  });

  // goals
  const firstGoalY = height / 2 - (goals.length - 1) * 23;
  goals.forEach((goal, index) => {
    const y = firstGoalY + index * 46;
    const group = s("g", { class: "node-goal", tabindex: "0", role: "button", "aria-label": goal.label, "data-goal": goal.id.replace(/^goal:/u, "") });
    group.appendChild(s("path", { d: `M ${loopX + 4} ${height / 2} C ${goalX - 120} ${height / 2}, ${goalX - 110} ${y}, ${goalX - 4} ${y}`, class: "edge goal-edge" }));
    group.appendChild(s("rect", { x: goalX, y: y - 15, width: 200, height: 30, rx: 15 }));
    const glyph = goal.label.startsWith("leadsTo") ? "↝" : "⚑";
    group.appendChild(text(goalX + 14, y + 4, `${glyph} ${clip(goal.label.replace(/^(sometimes|leadsTo):\s*/u, ""), 24)}`, "goal-label"));
    group.addEventListener("click", () => goal.ruleKey && onPick(goal.ruleKey));
    svg.appendChild(group);
  });
  return svg;
}
