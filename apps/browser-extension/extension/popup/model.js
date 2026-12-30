// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Popup decisions as pure functions of vault and tab data, with no DOM or
// extension APIs, so they can be tested directly.

import {
  classifyEntryForUrl,
  normalizeHttpsOrigin,
  normalizePathPrefix,
} from "../autofill.js";

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export function isWebUrl(url) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** The key pending page links are stored under: the URL without its fragment. */
export function pageUrlKey(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return String(url || "");
  }
}

/** The page address without query or fragment, which often carry tracking. */
export function signInPageUrl(tabUrl, httpsOrigin) {
  try {
    const parsed = new URL(tabUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return httpsOrigin || "";
  }
}

export function defaultLoginLabel(loginUrl, { httpsOrigin, pageTitle }) {
  const origin = normalizeHttpsOrigin(loginUrl);
  if (origin && origin === httpsOrigin) return pageTitle.slice(0, 160);
  return hostOf(origin || "") || "Login";
}

/**
 * Where the vault stands for this browser profile: `permissions`, `host`,
 * `create`, `pair`, `locked`, `unlocked`, or `unavailable` without a status.
 */
export function vaultStage(status) {
  if (!status) return "unavailable";
  if (!status.permissionsGranted) return "permissions";
  if (!status.hostConnected) return "host";
  if (!status.broker?.initialized) return "create";
  if (!status.paired) return "pair";
  return status.broker.locked ? "locked" : "unlocked";
}

/** The header's lock button, or null until this browser can use the vault. */
export function vaultLockButton(stage) {
  if (stage === "unlocked") {
    return { label: "Lock vault", icon: "lock-open", unlocked: true };
  }
  if (stage === "locked") {
    return { label: "Unlock vault", icon: "lock", unlocked: false };
  }
  return null;
}

/**
 * The Fill button's tip naming the shortcut. Empty when the browser has no key
 * set, or when several logins match and the shortcut only opens the popup.
 */
export function fillTip(logins, shortcut) {
  const matches = logins.filter((login) => login.tier === "exact").length;
  return shortcut && matches === 1 ? `Fill · ${shortcut}` : "";
}

export function vaultStateLabel(stage) {
  if (stage === "unlocked") return "Unlocked";
  if (stage === "locked") return "Locked";
  if (stage === "pair") return "Not paired";
  return "Not set up";
}

/** Logins that match or are linked to the page, exact matches first, and its secure notes. */
export function pageEntries(entries, { pageId = null, tabUrl }) {
  const pageIds = pageId ? [pageId] : [];
  const logins = [];
  const notes = [];
  for (const entry of entries) {
    const linked = Boolean(pageId) &&
      (entry.linkedPageIds || []).includes(pageId);
    if (entry.kind === "sensitive-note") {
      if (linked) notes.push(entry);
      continue;
    }
    const match = classifyEntryForUrl(entry, tabUrl, pageIds);
    if (match) {
      logins.push({ entry, tier: match.tier, reason: match.reason });
    } else if (linked) {
      logins.push({ entry, tier: "related", reason: "Linked to this page" });
    }
  }
  logins.sort((a, b) =>
    (a.tier === "exact" ? 0 : 1) - (b.tier === "exact" ? 0 : 1)
  );
  notes.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { logins, notes };
}

function isRedundantLabel(label, ...names) {
  const norm = label.toLowerCase();
  return names.some((name) =>
    name && norm === String(name).trim().toLowerCase()
  );
}

/**
 * What a login row shows and which fill action it offers: `fill` on an exact
 * match, `trust` when the page has a login form the entry is not yet approved
 * for, otherwise none.
 */
export function describeLoginRow(
  { entry, tier, reason },
  { tabUrl, pageTitle, httpsOrigin, detection },
) {
  const pageHost = hostOf(tabUrl);
  const loginHost = hostOf(entry.loginUrl || entry.approvedOrigins?.[0] || "");
  const username = String(entry.username || "").trim();
  const rawLabel = String(entry.label || "").trim();
  const customLabel = rawLabel && rawLabel !== username &&
      !isRedundantLabel(rawLabel, pageTitle, pageHost, loginHost)
    ? rawLabel
    : "";
  const otherHost = loginHost &&
      loginHost.toLowerCase() !== pageHost.toLowerCase()
    ? loginHost
    : "";
  const exact = tier === "exact";
  let action = null;
  if (httpsOrigin && exact) action = "fill";
  else if (
    httpsOrigin && detection?.hasLoginForm &&
    !(entry.approvedOrigins || []).includes(httpsOrigin)
  ) action = "trust";
  return {
    title: username || customLabel ||
      (entry.kind === "sso" ? "SSO login" : "Saved login"),
    subtitle: [
      username ? customLabel : "",
      exact ? otherHost : "",
      exact ? (entry.matchPathPrefix || "") : reason,
    ].filter(Boolean).join(" · "),
    sso: entry.kind === "sso",
    action,
    copyUsername: Boolean(entry.username),
    copyPassword: entry.kind === "login",
    copyTotp: entry.kind !== "sensitive-note" && Boolean(entry.hasTotp),
  };
}

export function secureNoteSubtitle(entry) {
  const updated = String(entry.updatedAt || "");
  return /^\d{4}-\d{2}-\d{2}/.test(updated)
    ? `Encrypted · edited ${updated.slice(0, 10)}`
    : "Encrypted";
}

export function lockedSummary({ hasCapture, pageContext, isWebPage = true }) {
  if (!isWebPage) return "Unlock your vault";
  if (hasCapture) return "Unlock to save the sign-in you just used.";
  const count = Number(pageContext?.loginCount || 0);
  const note = Boolean(pageContext?.hasSecureNote);
  const logins = count === 1 ? "1 login" : `${count} logins`;
  if (count && note) return `${logins} and a secure note on this page`;
  if (count) return `${logins} on this page`;
  if (note) return "A secure note on this page";
  return "Unlock to fill logins on this page";
}

/** Which unlock controls the locked vault offers. */
export function unlockOptions(
  broker,
  { preferPassphrase, usingRecoveryKey, now = Date.now() },
) {
  return {
    quick: Boolean(
      broker.touchIdEnabled && broker.quickUnlockExpiresAt &&
        Number(broker.quickUnlockExpiresAt) * 1000 > now &&
        !preferPassphrase && !usingRecoveryKey,
    ),
    totp: Boolean(broker.totpEnabled) && !usingRecoveryKey,
    presenceHint: Boolean(broker.totpEnabled && broker.touchIdEnabled) &&
      !usingRecoveryKey,
  };
}

/**
 * The unlock request a submitted form makes, as `{ fields, presence }`, or
 * `{ focus }` naming the input that still needs a value.
 */
export function unlockRequest(
  { usingRecoveryKey, recoveryKey, passphrase, totpCode },
  broker = {},
) {
  if (usingRecoveryKey) {
    return recoveryKey.trim()
      ? { fields: { recoveryKey }, presence: false }
      : { focus: "unlock-recovery" };
  }
  if (!passphrase) return { focus: "unlock-pass" };
  const code = totpCode.trim();
  if (broker.totpEnabled && !code) {
    return broker.touchIdEnabled
      ? { fields: { passphrase, userPresence: true }, presence: true }
      : { focus: "unlock-totp" };
  }
  if (broker.totpEnabled && !/^\d{6}$/.test(code)) {
    return { focus: "unlock-totp" };
  }
  return { fields: { passphrase, totpCode: code }, presence: false };
}

/** Reads a login-detection reply into the sign-in to offer saving. */
export function captureFromDetection(reply, { httpsOrigin, tabUrl, tabTitle }) {
  const detection = reply?.detected || null;
  if (reply?.pendingCapture?.password) {
    return { detection, capture: reply.pendingCapture };
  }
  if (detection?.typedPassword) {
    return {
      detection,
      capture: {
        origin: httpsOrigin,
        loginUrl: tabUrl || httpsOrigin,
        title: tabTitle || httpsOrigin,
        username: detection.typedUsername || "",
        password: detection.typedPassword,
        isPasswordChange: Boolean(detection.isPasswordChange),
      },
    };
  }
  return { detection, capture: null };
}

export function captureBannerText(capture, updateTarget) {
  const host = hostOf(capture.origin) || capture.origin;
  if (updateTarget) {
    const who = updateTarget.username || capture.username ||
      updateTarget.label;
    return {
      title: `Update the password for ${who}?`,
      subtitle: `A new password was used on ${host}.`,
      action: "Update password",
    };
  }
  return {
    title: "Save this sign-in?",
    subtitle: [capture.username, host].filter(Boolean).join(" · "),
    action: "Save login",
  };
}

/** Vault changes that save a captured sign-in, updating `target` when given. */
export function captureEntry(capture, { target = null, newId }) {
  const origin = normalizeHttpsOrigin(capture.origin);
  if (!origin) throw new Error("The sign-in was not on an https:// page.");
  if (target) {
    return {
      id: target.id,
      kind: "login",
      username: capture.username || target.username || null,
      password: capture.password,
      ...(target.loginUrl ? {} : { loginUrl: capture.loginUrl || origin }),
      approvedOrigins: [
        ...new Set([...(target.approvedOrigins || []), origin]),
      ],
    };
  }
  return {
    id: newId,
    kind: "login",
    label: capture.title || hostOf(origin),
    username: capture.username || null,
    password: capture.password,
    loginUrl: capture.loginUrl || origin,
    approvedOrigins: [origin],
  };
}

/**
 * Vault changes from the login form, or `{ error, field }` naming the input to
 * fix. Edits keep every origin the entry was already approved for.
 */
export function loginFormEntry(
  form,
  { id, existing = null, httpsOrigin, tabUrl, pageTitle },
) {
  const loginUrl = form.loginUrl.trim() || signInPageUrl(tabUrl, httpsOrigin);
  const origin = normalizeHttpsOrigin(loginUrl);
  if (!origin) {
    return {
      error: "Sign-in page must be an https:// address.",
      field: "login-url",
    };
  }
  const rawPath = form.path.trim();
  const matchPathPrefix = rawPath ? normalizePathPrefix(rawPath) : null;
  if (rawPath && !matchPathPrefix) {
    return {
      error: "Path must start with / and can't contain ?, #, or ..",
      field: "login-path",
    };
  }
  const kind = form.sso ? "sso" : "login";
  return {
    entry: {
      id,
      kind,
      label: form.label.trim() ||
        defaultLoginLabel(loginUrl, { httpsOrigin, pageTitle }),
      username: form.username.trim() || null,
      password: kind === "sso" ? null : (form.password || null),
      loginUrl,
      approvedOrigins: [
        ...new Set([...(existing?.approvedOrigins || []), origin]),
      ],
      matchPathPrefix,
    },
  };
}

export function secureNoteEntry(text, { entry = null, newId, pageTitle }) {
  return {
    id: entry?.id || newId,
    kind: "sensitive-note",
    label: entry?.label || `Secure note — ${pageTitle.slice(0, 120)}`,
    secureNote: text,
  };
}

/** Pending link IDs still to bind: present in the vault and not yet linked. */
export function unboundEntryIds(ids, entries, pageId) {
  return ids.filter((entryId) => {
    const entry = entries.find((e) => e.id === entryId);
    return entry && !entry.linkedPageIds?.includes(pageId);
  });
}

/**
 * The pending links after an attempt: IDs queued meanwhile are kept, and
 * attempted IDs are dropped unless their link failed.
 */
export function remainingPendingBinds(latest, key, attempted, failed) {
  const remaining = [
    ...new Set([
      ...(latest[key] || []).filter((id) => !attempted.includes(id)),
      ...failed,
    ]),
  ];
  const next = { ...latest };
  if (remaining.length) next[key] = remaining;
  else delete next[key];
  return next;
}

export function countWebTabs(tabs) {
  return tabs.filter((tab) => isWebUrl(tab.url || tab.pendingUrl || ""))
    .length;
}

/** Keeps at most six digits of a typed authenticator code. */
export function totpDigits(value) {
  return value.replace(/\D/g, "").slice(0, 6);
}
