// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Validates and normalizes an exact HTTPS origin (`https://host[:non-default-port]`).
 * Returns null for HTTP, non-HTTPS schemes, wildcards, or embedded credentials.
 */
export function normalizeHttpsOrigin(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("*")) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = (parsed.hostname || "").toLowerCase();
  if (!host) return null;
  const port = parsed.port && parsed.port !== "443" ? `:${parsed.port}` : "";
  return `https://${host}${port}`;
}

/**
 * Self-contained one-shot DOM fill function injected via `chrome.scripting.executeScript`.
 * Must not reference any outer closure variables.
 *
 * Security invariants:
 * - Re-checks exact HTTPS origin inside the live top-level document (navigation race guard).
 * - Fills only visible, enabled, non-readonly top-level inputs.
 * - Refuses ambiguous forms (e.g. multiple visible password fields).
 * - Never auto-submits the form and never echoes secret values back.
 */
export function fillCredentialsInDocument(expectedOrigin, username, password) {
  const currentHref = String(globalThis.location?.href || "");
  let currentParsed;
  try {
    currentParsed = new URL(currentHref);
  } catch {
    return {
      ok: false,
      filledUsername: false,
      filledPassword: false,
      reason: "Invalid page URL.",
    };
  }
  if (currentParsed.protocol !== "https:") {
    return {
      ok: false,
      filledUsername: false,
      filledPassword: false,
      reason: "Refused: only https:// pages can be filled.",
    };
  }
  const host = (currentParsed.hostname || "").toLowerCase();
  const port = currentParsed.port && currentParsed.port !== "443"
    ? `:${currentParsed.port}`
    : "";
  const liveOrigin = `https://${host}${port}`;
  if (liveOrigin !== expectedOrigin) {
    return {
      ok: false,
      filledUsername: false,
      filledPassword: false,
      reason: "Navigation race: current origin does not match approved origin.",
    };
  }

  const doc = globalThis.document;
  if (!doc) {
    return {
      ok: false,
      filledUsername: false,
      filledPassword: false,
      reason: "Document unavailable.",
    };
  }

  const isVisible = (el) => {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.hidden) return false;
    if (typeof el.closest === "function" && el.closest("[hidden]")) {
      return false;
    }
    const type = String(el.type || "").toLowerCase();
    if (type === "hidden") return false;
    if (typeof globalThis.getComputedStyle === "function") {
      const style = globalThis.getComputedStyle(el);
      if (
        style &&
        (style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0")
      ) {
        return false;
      }
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    }
    return true;
  };

  const setNativeValue = (input, value) => {
    const proto = globalThis.HTMLInputElement?.prototype;
    const setter = proto
      ? Object.getOwnPropertyDescriptor(proto, "value")?.set
      : null;
    if (typeof setter === "function") {
      setter.call(input, value);
    } else {
      input.value = value;
    }
    if (typeof globalThis.Event === "function") {
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  };

  const inputs = [...doc.querySelectorAll("input")].filter(isVisible);
  const passwordInputs = inputs.filter(
    (el) => String(el.type || "").toLowerCase() === "password",
  );
  if (passwordInputs.length > 1) {
    return {
      ok: false,
      filledUsername: false,
      filledPassword: false,
      reason:
        "Ambiguous form (multiple visible password fields). Fill manually.",
    };
  }

  const usernameRe = /user|email|login|account|identifier|handle/i;
  const isUsernameCandidate = (el) => {
    const type = String(el.type || "text").toLowerCase();
    if (!["text", "email", "tel", ""].includes(type)) return false;
    const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
    if (ac.includes("username") || ac.includes("email")) return true;
    const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""} ${
      el.getAttribute?.("aria-label") || ""
    }`;
    return type === "email" || usernameRe.test(hint);
  };

  const passwordInput = passwordInputs[0] || null;
  let usernameInput = null;
  if (passwordInput?.form) {
    const formInputs = [...passwordInput.form.querySelectorAll("input")].filter(
      isVisible,
    );
    usernameInput = formInputs.find(isUsernameCandidate) ||
      formInputs.find((el) => {
        const t = String(el.type || "text").toLowerCase();
        return t === "text" || t === "email";
      }) ||
      null;
  }
  if (!usernameInput) {
    const candidates = inputs.filter(isUsernameCandidate);
    if (candidates.length === 1) {
      usernameInput = candidates[0];
    } else if (candidates.length > 1 && passwordInput) {
      const pwIdx = inputs.indexOf(passwordInput);
      const before = candidates.filter((c) => inputs.indexOf(c) < pwIdx);
      usernameInput = before[before.length - 1] || candidates[0];
    }
  }

  let filledUsername = false;
  let filledPassword = false;
  if (usernameInput && typeof username === "string" && username.length > 0) {
    setNativeValue(usernameInput, username);
    filledUsername = true;
  }
  if (passwordInput && typeof password === "string" && password.length > 0) {
    setNativeValue(passwordInput, password);
    filledPassword = true;
  }

  if (!filledUsername && !filledPassword) {
    return {
      ok: false,
      filledUsername: false,
      filledPassword: false,
      reason: "No visible username or password field found on this page.",
    };
  }

  return {
    ok: true,
    filledUsername,
    filledPassword,
  };
}
