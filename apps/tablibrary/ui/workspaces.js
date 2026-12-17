// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Workspace lookup, colors, and handles.

import { categoriesFor } from "./categories.js";
import { el, hue } from "./dom.js";
import { PALETTE } from "./palette.js";
import { ALL_WORKSPACES, state } from "./state.js";

export function categories() {
  return categoriesFor(state.tabs);
}

export function activeWorkspaces() {
  return state.workspaces;
}

export function workspaceById(id) {
  return state.workspaces.find((ws) => ws.id === id) || null;
}

export function currentWorkspace() {
  return state.workspaceId === ALL_WORKSPACES
    ? null
    : workspaceById(state.workspaceId);
}

export function defaultTargetWorkspaceId() {
  const current = currentWorkspace();
  if (current) return current.id;
  return state.workspaces[0]?.id ?? "default";
}

export function workspaceHue(ws) {
  if (!ws) return 252;
  if (typeof ws.color === "number") return ws.color;
  const index = state.workspaces.findIndex((item) => item.id === ws.id);
  return index < 0 ? hue(ws.name) : PALETTE[index % PALETTE.length];
}

export function workspaceDot(ws) {
  const node = el("span", "dot");
  node.style.setProperty("--h", String(workspaceHue(ws)));
  return node;
}

export function slugifyWorkspaceId(name, existingIds) {
  let base = (
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
    "workspace"
  )
    .slice(0, 58)
    .replace(/-+$/g, "") || "workspace";
  if (base === "all") base = "all-ws";
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}
