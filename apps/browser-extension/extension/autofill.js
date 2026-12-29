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

const MULTI_PART_SUFFIXES = new Set([
  // Common public country-code 2nd-level domains
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "net.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "co.nz",
  "org.nz",
  "net.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "go.jp",
  "com.br",
  "net.br",
  "org.br",
  "com.mx",
  "com.cn",
  "com.sg",
  "com.hk",
  "com.tw",
  "co.in",
  "co.za",
  "co.kr",
  "com.tr",
  "com.ar",
  // Shared multi-tenant hosting suffixes: sibling subdomains are DIFFERENT apps/tenants
  "github.io",
  "gitlab.io",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "appspot.com",
  "web.app",
  "firebaseapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "s3.amazonaws.com",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "workers.dev",
  "deno.dev",
  "run.app",
  "replit.app",
  "supabase.co",
  "myshopify.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "medium.com",
  "notion.site",
  "force.com",
  "sharepoint.com",
]);

/**
 * Returns the registrable domain (eTLD+1) for site-level discovery/recognition
 * while refusing to group multi-tenant shared hosting suffixes, IPs, or localhost.
 */
export function registrableDomain(hostnameOrUrl) {
  let host = String(hostnameOrUrl || "").trim().toLowerCase();
  if (!host) return null;
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  host = host.replace(/\.+$/, "");
  if (!host) return null;
  if (
    host === "localhost" ||
    host.includes(":") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  ) {
    return host;
  }
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const lastThree = labels.slice(-3).join(".");
  if (MULTI_PART_SUFFIXES.has(lastThree)) {
    return labels.length >= 4 ? labels.slice(-4).join(".") : host;
  }
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_PART_SUFFIXES.has(lastTwo)) {
    return labels.slice(-3).join(".");
  }
  return lastTwo;
}

/**
 * Normalizes an optional virtual path prefix (for example `/portal/hr`).
 * Returns null if blank or invalid.
 */
export function normalizePathPrefix(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed)) return null;
  if (
    !trimmed.startsWith("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("..")
  ) {
    return null;
  }
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || "/";
}

/**
 * Checks whether `pageUrl` matches an optional virtual path prefix on a segment boundary.
 */
export function pathMatchesPrefix(pageUrl, prefix) {
  if (!prefix) return true;
  const norm = normalizePathPrefix(prefix);
  if (!norm) return false;
  if (norm === "/") return true;
  let pathname = "";
  try {
    pathname = new URL(pageUrl).pathname || "/";
  } catch {
    return false;
  }
  return pathname === norm || pathname.startsWith(`${norm}/`);
}

/**
 * Classifies how a vault entry relates to the current HTTPS page URL and any
 * saved TabLibrary page IDs matching that URL:
 * - "exact": approved HTTPS origin (+ optional path prefix) — eligible for Fill.
 * - "linked-note": sensitive note linked to this saved page — shown with Reveal.
 * - "related": linked to this saved page OR same registrable domain (eTLD+1) OR
 *   same origin with a different path prefix — shown for discovery/Open/Copy,
 *   requiring explicit host approval before Fill on a sibling subdomain.
 */
export function classifyEntryForUrl(entry, pageUrl, currentPageIds = []) {
  const origin = normalizeHttpsOrigin(pageUrl);
  const pageIdSet = currentPageIds instanceof Set
    ? currentPageIds
    : new Set(Array.isArray(currentPageIds) ? currentPageIds : []);
  const isLinkedToPage = Array.isArray(entry?.linkedPageIds) &&
    entry.linkedPageIds.some((id) => pageIdSet.has(id));

  if (entry?.kind === "api-token" || entry?.kind === "ssh-key") return null;
  if (entry?.kind === "sensitive-note") {
    return isLinkedToPage
      ? { tier: "linked-note", reason: "Linked to this saved page" }
      : null;
  }
  if (!origin) return null;

  const approvedOrigins = Array.isArray(entry?.approvedOrigins)
    ? entry.approvedOrigins
    : [];
  const originApproved = approvedOrigins.includes(origin);
  if (originApproved && pathMatchesPrefix(pageUrl, entry?.matchPathPrefix)) {
    return { tier: "exact", reason: "Approved origin" };
  }
  if (isLinkedToPage) {
    return { tier: "related", reason: "Linked to this saved page" };
  }
  if (originApproved) {
    return {
      tier: "related",
      reason: `Path scope ${entry.matchPathPrefix}`,
    };
  }
  const currentSite = registrableDomain(origin);
  if (!currentSite) return null;
  const candidateOrigins = [...approvedOrigins];
  if (entry?.loginUrl) {
    const loginOrigin = normalizeHttpsOrigin(entry.loginUrl);
    if (loginOrigin) candidateOrigins.push(loginOrigin);
  }
  for (const cand of candidateOrigins) {
    if (registrableDomain(cand) === currentSite) {
      return { tier: "related", reason: `Same site · ${currentSite}` };
    }
  }
  return null;
}

/**
 * Matches a captured credential (login submit or password-change form) against
 * existing saved login entries so password changes reliably trigger an in-place
 * update prompt instead of creating duplicates or being missed.
 */
export function findMatchingLoginForCapture(
  entries,
  originUrl,
  username = "",
  isPasswordChange = false,
) {
  const origin = normalizeHttpsOrigin(originUrl);
  if (!origin || !Array.isArray(entries)) return null;
  const logins = entries.filter((e) => e?.kind === "login");
  if (!logins.length) return null;

  const cleanUser = String(username || "").trim().toLowerCase();
  const sameOrigin = logins.filter((e) =>
    (e.approvedOrigins || []).includes(origin)
  );
  if (sameOrigin.length) {
    if (cleanUser) {
      const exactUser = sameOrigin.find((e) =>
        String(e.username || "").trim().toLowerCase() === cleanUser
      );
      if (exactUser) return exactUser;
    }
    if (
      sameOrigin.length === 1 &&
      (!cleanUser || isPasswordChange || !sameOrigin[0].username)
    ) {
      return sameOrigin[0];
    }
  }

  const site = registrableDomain(origin);
  if (!site) return null;
  const sameSite = logins.filter((e) =>
    (e.approvedOrigins || []).some((o) => registrableDomain(o) === site) ||
    (e.loginUrl &&
      registrableDomain(normalizeHttpsOrigin(e.loginUrl) || "") === site)
  );
  if (!sameSite.length) return null;
  if (cleanUser) {
    const exactSiteUser = sameSite.find((e) =>
      String(e.username || "").trim().toLowerCase() === cleanUser
    );
    if (exactSiteUser) return exactSiteUser;
  }
  if (
    sameSite.length === 1 &&
    (!cleanUser || isPasswordChange || !sameSite[0].username)
  ) {
    return sameSite[0];
  }
  return null;
}

/**
 * Self-contained one-shot DOM fill function injected via `chrome.scripting.executeScript`.
 * Must not reference any outer closure variables.
 *
 * Security invariants:
 * - Re-checks exact HTTPS origin inside the live top-level document (navigation race guard).
 * - Fills only visible, enabled, non-readonly top-level inputs.
 * - Refuses ambiguous forms (e.g. multiple visible password fields).
 * - Never submits the form and never echoes secret values back; agent
 *   sign-in submits separately with `submitLoginFormInDocument`.
 */
export function fillCredentialsInDocument(
  expectedOrigin,
  username,
  password,
  page = globalThis,
) {
  const currentHref = String(page.location?.href || "");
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

  const doc = page.document;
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
    if (typeof page.getComputedStyle === "function") {
      const style = page.getComputedStyle(el);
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

  const collectInputsDeep = (root) => {
    const out = [];
    const walk = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      for (const el of node.querySelectorAll("input")) out.push(el);
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  };

  const setNativeValue = (input, value) => {
    try {
      input.focus?.();
    } catch {
      // Ignore focus failures in non-focused documents.
    }
    const lastValue = input.value;
    const proto = page.HTMLInputElement?.prototype;
    const setter = proto
      ? Object.getOwnPropertyDescriptor(proto, "value")?.set
      : null;
    if (typeof setter === "function") {
      setter.call(input, value);
    } else {
      input.value = value;
    }
    if (
      input._valueTracker && typeof input._valueTracker.setValue === "function"
    ) {
      input._valueTracker.setValue(lastValue);
    }
    const EventCtor = page.InputEvent || page.Event;
    if (typeof EventCtor === "function") {
      input.dispatchEvent(
        new EventCtor("input", { bubbles: true, composed: true }),
      );
    }
    if (typeof page.Event === "function") {
      input.dispatchEvent(
        new page.Event("change", { bubbles: true, composed: true }),
      );
    }
  };

  const inputs = collectInputsDeep(doc).filter(isVisible);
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

  const usernameRe = /user|email|login|account|identifier|handle|phone|member/i;
  const excludeRe = /search|query|filter|captcha|otp|code|totp|2fa/i;
  const isTextLike = (el) => {
    const type = String(el.type || "text").toLowerCase();
    return ["text", "email", "tel", ""].includes(type);
  };
  const isUsernameCandidate = (el) => {
    if (!isTextLike(el)) return false;
    const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
    if (ac.includes("username") || ac.includes("email")) return true;
    const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""} ${
      el.getAttribute?.("aria-label") || ""
    }`;
    if (excludeRe.test(hint)) return false;
    return String(el.type || "").toLowerCase() === "email" ||
      usernameRe.test(hint);
  };

  const passwordInput = passwordInputs[0] || null;
  let usernameInput = null;
  if (passwordInput?.form) {
    const formInputs = collectInputsDeep(passwordInput.form).filter(isVisible);
    usernameInput = formInputs.find(isUsernameCandidate) ||
      formInputs.find((el) => {
        if (!isTextLike(el)) return false;
        const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""}`;
        return !excludeRe.test(hint);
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
  // Fallback for non-<form> SPAs where the username input precedes the password input.
  if (!usernameInput && passwordInput) {
    const pwIdx = inputs.indexOf(passwordInput);
    for (let i = pwIdx - 1; i >= 0; i--) {
      const el = inputs[i];
      if (!isTextLike(el)) continue;
      const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""}`;
      if (!excludeRe.test(hint)) {
        usernameInput = el;
        break;
      }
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

/**
 * Self-contained submit step for agent sign-in, injected right after
 * `fillCredentialsInDocument` once the user approved the request. Re-checks
 * the origin, then submits the form holding the focused field: its submit
 * button, else `requestSubmit()`. Outside a form it clicks the one visible
 * sign-in or next button.
 */
export function submitLoginFormInDocument(expectedOrigin, page = globalThis) {
  let parsed;
  try {
    parsed = new URL(String(page.location?.href || ""));
  } catch {
    return { ok: false, reason: "Invalid page URL." };
  }
  const port = parsed.port && parsed.port !== "443" ? `:${parsed.port}` : "";
  if (
    parsed.protocol !== "https:" ||
    `https://${parsed.hostname.toLowerCase()}${port}` !== expectedOrigin
  ) {
    return {
      ok: false,
      reason: "Navigation race: current origin does not match approved origin.",
    };
  }
  const doc = page.document;
  if (!doc) return { ok: false, reason: "Document unavailable." };

  const isVisible = (el) => {
    if (!el || el.disabled || el.hidden) return false;
    if (typeof page.getComputedStyle === "function") {
      const style = page.getComputedStyle(el);
      if (
        style && (style.display === "none" || style.visibility === "hidden")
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
  const isSubmitControl = (el) => {
    const tag = String(el.tagName || "").toLowerCase();
    const type = String(el.getAttribute?.("type") || el.type || "")
      .toLowerCase();
    return (tag === "button" && (type === "" || type === "submit")) ||
      (tag === "input" && (type === "submit" || type === "image"));
  };

  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const form = active?.form || null;
  if (form) {
    const submitter = Array.from(form.querySelectorAll("button, input"))
      .find((el) => isSubmitControl(el) && isVisible(el));
    if (submitter) {
      submitter.click();
    } else if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
    } else {
      return { ok: false, reason: "The sign-in form has no submit button." };
    }
    return { ok: true };
  }

  const labelRe = /^\s*(sign ?in|log ?in|next|continue|submit)\b/i;
  const buttons = [];
  const walk = (root) => {
    if (!root || typeof root.querySelectorAll !== "function") return;
    for (const el of root.querySelectorAll("button, input, [role='button']")) {
      buttons.push(el);
    }
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(doc);
  const matches = buttons.filter((el) =>
    isVisible(el) &&
    labelRe.test(
      String(
        el.textContent || el.value || el.getAttribute?.("aria-label") || "",
      ),
    )
  );
  if (matches.length !== 1) {
    return {
      ok: false,
      reason: matches.length
        ? "Several sign-in buttons are on this page."
        : "No sign-in button found on this page.",
    };
  }
  matches[0].click();
  return { ok: true };
}

/**
 * Self-contained on-demand login form detector injected via `activeTab` + `scripting`
 * when the user clicks the extension icon (Option A — zero all-sites permission).
 */
export function detectLoginFormInDocument(expectedOrigin, page = globalThis) {
  const currentHref = String(page.location?.href || "");
  let currentParsed;
  try {
    currentParsed = new URL(currentHref);
  } catch {
    return { ok: false, hasLoginForm: false };
  }
  if (currentParsed.protocol !== "https:") {
    return { ok: false, hasLoginForm: false };
  }
  const host = (currentParsed.hostname || "").toLowerCase();
  const port = currentParsed.port && currentParsed.port !== "443"
    ? `:${currentParsed.port}`
    : "";
  if (`https://${host}${port}` !== expectedOrigin) {
    return { ok: false, hasLoginForm: false };
  }
  const doc = page.document;
  if (!doc) return { ok: false, hasLoginForm: false };

  const isVisible = (el) => {
    if (!el || el.disabled || el.readOnly || el.hidden) return false;
    if (typeof el.closest === "function" && el.closest("[hidden]")) {
      return false;
    }
    if (String(el.type || "").toLowerCase() === "hidden") return false;
    if (typeof page.getComputedStyle === "function") {
      const style = page.getComputedStyle(el);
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

  const collectInputsDeep = (root) => {
    const out = [];
    const walk = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      for (const el of node.querySelectorAll("input")) out.push(el);
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  };

  const inputs = collectInputsDeep(doc).filter(isVisible);
  const passwordInputs = inputs.filter(
    (el) => String(el.type || "").toLowerCase() === "password",
  );
  const ambiguous = passwordInputs.length > 1;
  const pickCapturedPasswordInput = (pws) => {
    if (pws.length === 0) return { el: null, isPasswordChange: false };
    if (pws.length === 1) return { el: pws[0], isPasswordChange: false };
    // On change-password forms (2-3 password inputs), pick the new password field, not current/old.
    const hintOf = (el) => {
      const labelText = el.labels
        ? Array.from(el.labels).map((l) => l.textContent || "").join(" ")
        : "";
      const ariaIds = String(el.getAttribute?.("aria-labelledby") || "").trim();
      const ariaText = ariaIds
        ? ariaIds.split(/\s+/).map((id) =>
          doc.getElementById?.(id)?.textContent || ""
        ).join(" ")
        : "";
      return `${el.getAttribute?.("autocomplete") || ""} ${el.name || ""} ${
        el.id || ""
      } ${el.placeholder || ""} ${
        el.getAttribute?.("aria-label") || ""
      } ${labelText} ${ariaText}`.toLowerCase();
    };
    const isCurrent = (el) =>
      /current|old|existing|previous|prior/i.test(hintOf(el));
    const isConfirm = (el) =>
      /confirm|repeat|retype|verify|again/i.test(hintOf(el));
    const isNew = (el) =>
      /new-password|\bnew\b|new_|new-|newpass/i.test(hintOf(el));
    const lastFilled = (arr) => [...arr].reverse().find((el) => el.value);
    const primaryNew = pws.filter((el) =>
      isNew(el) && !isCurrent(el) && !isConfirm(el)
    );
    const anyNew = pws.filter((el) => isNew(el) && !isCurrent(el));
    const nonCurrent = pws.filter((el) => !isCurrent(el));
    const afterFirst = pws.slice(1);
    const chosen = lastFilled(primaryNew) ||
      lastFilled(anyNew) ||
      lastFilled(nonCurrent) ||
      lastFilled(afterFirst) ||
      primaryNew[0] ||
      anyNew[0] ||
      nonCurrent[nonCurrent.length - 1] ||
      pws[pws.length - 1];
    return { el: chosen, isPasswordChange: true };
  };
  const pickedPw = pickCapturedPasswordInput(passwordInputs);
  const passwordInput = pickedPw.el;

  const usernameRe = /user|email|login|account|identifier|handle|phone|member/i;
  const excludeRe = /search|query|filter|captcha|otp|code|totp|2fa/i;
  const isTextLike = (el) =>
    ["text", "email", "tel", ""].includes(
      String(el.type || "text").toLowerCase(),
    );
  const isUsernameCandidate = (el) => {
    if (!isTextLike(el)) return false;
    const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
    if (ac.includes("username") || ac.includes("email")) return true;
    const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""} ${
      el.getAttribute?.("aria-label") || ""
    }`;
    if (excludeRe.test(hint)) return false;
    return String(el.type || "").toLowerCase() === "email" ||
      usernameRe.test(hint);
  };

  let usernameInput = null;
  if (passwordInput?.form) {
    const formInputs = collectInputsDeep(passwordInput.form).filter(isVisible);
    usernameInput = formInputs.find(isUsernameCandidate) ||
      formInputs.find((el) => {
        if (!isTextLike(el)) return false;
        const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""}`;
        return !excludeRe.test(hint);
      }) ||
      null;
  }
  if (!usernameInput) {
    const candidates = inputs.filter(isUsernameCandidate);
    if (candidates.length === 1) usernameInput = candidates[0];
    else if (candidates.length > 1 && passwordInput) {
      const pwIdx = inputs.indexOf(passwordInput);
      const before = candidates.filter((c) => inputs.indexOf(c) < pwIdx);
      usernameInput = before[before.length - 1] || candidates[0];
    }
  }
  if (!usernameInput && passwordInput && !pickedPw.isPasswordChange) {
    const pwIdx = inputs.indexOf(passwordInput);
    for (let i = pwIdx - 1; i >= 0; i--) {
      const el = inputs[i];
      if (!isTextLike(el)) continue;
      const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""}`;
      if (!excludeRe.test(hint)) {
        usernameInput = el;
        break;
      }
    }
  }

  return {
    ok: true,
    hasLoginForm: Boolean(passwordInput || usernameInput),
    hasUsernameField: Boolean(usernameInput),
    hasPasswordField: Boolean(passwordInput),
    isPasswordChange: pickedPw.isPasswordChange,
    ambiguous,
    typedUsername: usernameInput
      ? String(usernameInput.value || "").trim()
      : "",
    typedPassword: passwordInput ? String(passwordInput.value || "") : "",
  };
}
