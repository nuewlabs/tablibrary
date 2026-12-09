// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

export const INHERIT_TARGET_VALUE = "inherit";
export const SYSTEM_TARGET_VALUE = "system";

const SUPPORTED_BROWSERS = new Set(["chrome", "edge", "safari"]);
const PROFILE_PALETTE = [
  "#2f6fde",
  "#2f9e6e",
  "#8a5cd6",
  "#d96b38",
  "#c94f82",
  "#1e8fa3",
  "#a68524",
];

export function normalizeOpenTarget(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const browserId = typeof raw.browserId === "string"
    ? raw.browserId.trim()
    : "";
  if (!SUPPORTED_BROWSERS.has(browserId)) return null;
  const profileId = browserId !== "safari" &&
      typeof raw.profileId === "string" &&
      raw.profileId.trim()
    ? raw.profileId.trim()
    : null;
  const workspaceId = browserId === "edge" &&
      typeof raw.workspaceId === "string" &&
      raw.workspaceId.trim()
    ? raw.workspaceId.trim()
    : null;
  return {
    browserId,
    ...(profileId ? { profileId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

/**
 * Normalizes a stored override on a category or page.
 * Returns null for inherit, "system" for explicit System default, or an OpenTarget object.
 */
export function normalizeOpenSetting(raw) {
  if (raw === SYSTEM_TARGET_VALUE) return SYSTEM_TARGET_VALUE;
  return normalizeOpenTarget(raw);
}

export function encodeOpenTarget(target) {
  const norm = normalizeOpenTarget(target);
  return norm ? JSON.stringify(norm) : "";
}

export function decodeOpenTarget(encoded) {
  if (
    !encoded || encoded === SYSTEM_TARGET_VALUE ||
    encoded === INHERIT_TARGET_VALUE
  ) {
    return null;
  }
  try {
    return normalizeOpenTarget(JSON.parse(encoded));
  } catch {
    return null;
  }
}

export function encodeOpenSetting(setting) {
  const norm = normalizeOpenSetting(setting);
  if (norm === null) return INHERIT_TARGET_VALUE;
  if (norm === SYSTEM_TARGET_VALUE) return SYSTEM_TARGET_VALUE;
  return JSON.stringify(norm);
}

export function decodeOpenSetting(encoded) {
  if (!encoded || encoded === INHERIT_TARGET_VALUE) return null;
  if (encoded === SYSTEM_TARGET_VALUE) return SYSTEM_TARGET_VALUE;
  return decodeOpenTarget(encoded);
}

export function targetKey(target) {
  const norm = normalizeOpenTarget(target);
  return norm ? JSON.stringify(norm) : SYSTEM_TARGET_VALUE;
}

export function sameOpenTarget(a, b) {
  const na = normalizeOpenTarget(a);
  const nb = normalizeOpenTarget(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return (
    na.browserId === nb.browserId &&
    (na.profileId || "") === (nb.profileId || "") &&
    (na.workspaceId || "") === (nb.workspaceId || "")
  );
}

function fallbackBrowserName(id) {
  if (id === "chrome") return "Google Chrome";
  if (id === "edge") return "Microsoft Edge";
  if (id === "safari") return "Safari";
  return id;
}

function shortBrowserName(id, browsers = []) {
  const browser = browsers.find((b) => b.id === id);
  if (browser?.name) {
    return browser.name
      .replace(/^Google\s+/i, "")
      .replace(/^Microsoft\s+/i, "");
  }
  if (id === "chrome") return "Chrome";
  if (id === "edge") return "Edge";
  if (id === "safari") return "Safari";
  return id;
}

export function openTargetColor(raw) {
  const target = normalizeOpenTarget(raw);
  if (!target) return "";
  const seed = `${target.browserId}/${target.profileId || ""}`;
  let hash = 0;
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PROFILE_PALETTE[hash % PROFILE_PALETTE.length];
}

export function isOpenTargetAvailable(
  raw,
  browsers = [],
  browsersLoaded = true,
) {
  const target = normalizeOpenTarget(raw);
  if (!target || !browsersLoaded) return true;
  const browser = browsers.find((b) => b.id === target.browserId);
  if (!browser) return false;
  if (
    target.browserId === "safari" || (!target.profileId && !target.workspaceId)
  ) {
    return true;
  }
  const profile = browser.profiles?.find((p) => p.id === target.profileId);
  if (!profile) return false;
  if (target.workspaceId) {
    return Boolean(
      profile.workspaces?.some((w) => w.id === target.workspaceId),
    );
  }
  return true;
}

export function formatOpenTarget(raw, browsers = []) {
  const target = normalizeOpenTarget(raw);
  if (!target) return "System default";
  const browser = browsers.find((b) => b.id === target.browserId);
  const browserName = browser?.name || fallbackBrowserName(target.browserId);
  if (
    target.browserId === "safari" || (!target.profileId && !target.workspaceId)
  ) {
    return browserName;
  }
  const profile = browser?.profiles?.find((p) => p.id === target.profileId) ||
    (!target.profileId
      ? browser?.profiles?.find((p) => p.id === "Default")
      : null);
  const profileName = profile?.name || target.profileId || "Default";
  if (target.workspaceId) {
    const ws = profile?.workspaces?.find((w) => w.id === target.workspaceId);
    return `${browserName} · ${profileName} · ${
      ws?.name || target.workspaceId
    }`;
  }
  return `${browserName} · ${profileName}`;
}

/**
 * Splits a target into display parts. `profile` is empty when the target has
 * no profile (System default, Safari, or a browser without a chosen profile).
 */
export function openTargetLabelParts(raw, browsers = []) {
  const target = normalizeOpenTarget(raw);
  if (!target) return { profile: "", browser: "System default" };
  const browserName = shortBrowserName(target.browserId, browsers);
  if (
    target.browserId === "safari" || (!target.profileId && !target.workspaceId)
  ) {
    return { profile: "", browser: browserName };
  }
  const browser = browsers.find((b) => b.id === target.browserId);
  const profile = browser?.profiles?.find((p) => p.id === target.profileId) ||
    (!target.profileId
      ? browser?.profiles?.find((p) => p.id === "Default")
      : null);
  const profileName = profile?.name || target.profileId || "Default";
  if (target.workspaceId) {
    const ws = profile?.workspaces?.find((w) => w.id === target.workspaceId);
    return {
      profile: `${profileName} › ${ws?.name || target.workspaceId}`,
      browser: browserName,
    };
  }
  return { profile: profileName, browser: browserName };
}

export function formatOpenTargetShort(raw, browsers = []) {
  const { profile, browser } = openTargetLabelParts(raw, browsers);
  return profile || browser;
}

export function getCategoryOpenSetting(workspace, categoryName) {
  const map = workspace?.categoryOpenTargets;
  if (!map || typeof map !== "object" || Array.isArray(map) || !categoryName) {
    return null;
  }
  return normalizeOpenSetting(map[categoryName]);
}

export function setCategoryOpenSetting(workspace, categoryName, setting) {
  if (!workspace || !categoryName) return;
  const norm = normalizeOpenSetting(setting);
  if (norm === null) {
    if (
      workspace.categoryOpenTargets &&
      typeof workspace.categoryOpenTargets === "object"
    ) {
      delete workspace.categoryOpenTargets[categoryName];
      if (!Object.keys(workspace.categoryOpenTargets).length) {
        delete workspace.categoryOpenTargets;
      }
    }
    return;
  }
  if (
    !workspace.categoryOpenTargets ||
    typeof workspace.categoryOpenTargets !== "object" ||
    Array.isArray(workspace.categoryOpenTargets)
  ) {
    workspace.categoryOpenTargets = {};
  }
  workspace.categoryOpenTargets[categoryName] = norm;
}

export function resolveLibraryOpenTarget(workspace) {
  return {
    target: normalizeOpenTarget(workspace?.openTarget),
    from: "library",
    own: true,
    sourceName: workspace?.name || "",
  };
}

export function resolveCategoryOpenTarget(workspace, categoryName) {
  const ownSetting = getCategoryOpenSetting(workspace, categoryName);
  if (ownSetting !== null) {
    return {
      target: ownSetting === SYSTEM_TARGET_VALUE ? null : ownSetting,
      from: "category",
      own: true,
      sourceName: categoryName || "",
    };
  }
  return {
    target: normalizeOpenTarget(workspace?.openTarget),
    from: "library",
    own: false,
    sourceName: workspace?.name || "",
  };
}

export function resolvePageOpenTarget(tab, workspace) {
  const ownSetting = normalizeOpenSetting(tab?.openTarget);
  if (ownSetting !== null) {
    return {
      target: ownSetting === SYSTEM_TARGET_VALUE ? null : ownSetting,
      from: "page",
      own: true,
      sourceName: tab?.title || tab?.url || "",
    };
  }
  return {
    ...resolveCategoryOpenTarget(workspace, tab?.category),
    own: false,
  };
}

/**
 * Resolves the first available opening target along Page -> Category -> Library -> System default.
 * Any unavailable saved profile falls through to the next available parent level.
 */
export function resolveEffectiveOpenTarget(
  tab,
  workspace,
  browsers = [],
  browsersLoaded = true,
) {
  const pageSetting = normalizeOpenSetting(tab?.openTarget);
  if (pageSetting === SYSTEM_TARGET_VALUE) return null;
  if (
    pageSetting !== null &&
    isOpenTargetAvailable(pageSetting, browsers, browsersLoaded)
  ) {
    return pageSetting;
  }

  const catSetting = getCategoryOpenSetting(workspace, tab?.category);
  if (catSetting === SYSTEM_TARGET_VALUE) return null;
  if (
    catSetting !== null &&
    isOpenTargetAvailable(catSetting, browsers, browsersLoaded)
  ) {
    return catSetting;
  }

  const libTarget = normalizeOpenTarget(workspace?.openTarget);
  if (
    libTarget !== null &&
    isOpenTargetAvailable(libTarget, browsers, browsersLoaded)
  ) {
    return libTarget;
  }

  return null;
}

/**
 * Updates categoryOpenTargets when renaming, moving, or merging a category.
 * Merging into an existing destination category preserves the destination's setting.
 */
export function transferCategoryOpenTarget(
  srcWorkspace,
  dstWorkspace,
  fromName,
  toName,
  { mergedIntoExisting = false, nextSetting = null } = {},
) {
  setCategoryOpenSetting(srcWorkspace, fromName, null);
  if (!mergedIntoExisting && dstWorkspace) {
    setCategoryOpenSetting(dstWorkspace, toName, nextSetting);
  }
}

/**
 * Merges categoryOpenTargets from source workspaces into a destination workspace,
 * preserving existing entries in the destination on collision.
 */
export function mergeWorkspaceCategoryOpenTargets(
  sourceWorkspaces,
  destWorkspace,
) {
  if (!destWorkspace) return;
  for (const src of sourceWorkspaces || []) {
    if (!src || src === destWorkspace) continue;
    const map = src.categoryOpenTargets;
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [catName, rawVal] of Object.entries(map)) {
      if (getCategoryOpenSetting(destWorkspace, catName) !== null) continue;
      const norm = normalizeOpenSetting(rawVal);
      if (norm !== null) setCategoryOpenSetting(destWorkspace, catName, norm);
    }
  }
}

/**
 * Groups openable tabs by effective available target while deduplicating URLs in order.
 */
export function groupTabsByResolvedTarget(
  tabs,
  workspaceLookup,
  { maxUrls = Infinity, browsers = [], browsersLoaded = false } = {},
) {
  const seenUrls = new Set();
  const byKey = new Map();
  let total = 0;
  for (const tab of tabs) {
    if (!tab?.url || seenUrls.has(tab.url)) continue;
    if (total >= maxUrls) break;
    seenUrls.add(tab.url);
    total++;
    const ws = typeof workspaceLookup === "function"
      ? workspaceLookup(tab.workspaceId)
      : null;
    const target = browsersLoaded
      ? resolveEffectiveOpenTarget(tab, ws, browsers, browsersLoaded)
      : resolvePageOpenTarget(tab, ws).target;
    const key = targetKey(target);
    let group = byKey.get(key);
    if (!group) {
      group = { key, target, tabs: [] };
      byKey.set(key, group);
    }
    group.tabs.push(tab);
  }
  return [...byKey.values()];
}
