// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Opt-in HTTPS login-form monitor (registered dynamically only when the user
 * enables automatic login detection in TabLibrary Vault settings).
 *
 * Security invariants:
 * - Runs only in top-level https:// documents.
 * - Never injects page UI, never touches localStorage, never makes network requests.
 * - Sends captured credentials only to the extension background worker on explicit
 *   form submit / Enter / sign-in button click so the extension can offer to save them.
 */
(() => {
  if (globalThis !== globalThis.top) return;
  if (globalThis.location?.protocol !== "https:") return;
  if (globalThis.__tabLibraryLoginMonitorActive) return;
  globalThis.__tabLibraryLoginMonitorActive = true;

  const usernameRe = /user|email|login|account|identifier|handle|phone|member/i;
  const excludeRe = /search|query|filter|captcha|otp|code|totp|2fa/i;

  function isVisible(el) {
    if (!el || el.disabled || el.readOnly || el.hidden) return false;
    if (typeof el.closest === "function" && el.closest("[hidden]")) {
      return false;
    }
    if (String(el.type || "").toLowerCase() === "hidden") return false;
    const style = globalThis.getComputedStyle?.(el);
    if (
      style &&
      (style.display === "none" || style.visibility === "hidden" ||
        style.opacity === "0")
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect?.();
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    return true;
  }

  function collectInputsDeep(root) {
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
  }

  function isTextLike(el) {
    return ["text", "email", "tel", ""].includes(
      String(el.type || "text").toLowerCase(),
    );
  }

  function isUsernameCandidate(el) {
    if (!isTextLike(el)) return false;
    const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
    if (ac.includes("username") || ac.includes("email")) return true;
    const hint = `${el.name || ""} ${el.id || ""} ${el.placeholder || ""} ${
      el.getAttribute?.("aria-label") || ""
    }`;
    if (excludeRe.test(hint)) return false;
    return String(el.type || "").toLowerCase() === "email" ||
      usernameRe.test(hint);
  }

  function pickCapturedPasswordInput(pws) {
    if (pws.length === 0) return { el: null, isPasswordChange: false };
    if (pws.length === 1) return { el: pws[0], isPasswordChange: false };
    const hintOf = (el) => {
      const labelText = el.labels
        ? Array.from(el.labels).map((l) => l.textContent || "").join(" ")
        : "";
      const ariaIds = String(el.getAttribute?.("aria-labelledby") || "").trim();
      const ariaText = ariaIds
        ? ariaIds.split(/\s+/).map((id) =>
          document.getElementById?.(id)?.textContent || ""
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
  }

  let trackedPasswordEl = null;

  function findFields() {
    const inputs = collectInputsDeep(document).filter(isVisible);
    const pwInputs = inputs.filter(
      (el) => String(el.type || "").toLowerCase() === "password",
    );
    // If the user toggled Show Password on a tracked password input (type="text"),
    // keep it included so we don't fall back to the "Current password" field.
    if (
      trackedPasswordEl &&
      trackedPasswordEl.isConnected &&
      isVisible(trackedPasswordEl) &&
      !pwInputs.includes(trackedPasswordEl)
    ) {
      pwInputs.push(trackedPasswordEl);
    }
    const picked = pickCapturedPasswordInput(pwInputs);
    const passwordInput = picked.el;
    if (passwordInput) trackedPasswordEl = passwordInput;
    let usernameInput = null;
    if (passwordInput?.form) {
      const formInputs = collectInputsDeep(passwordInput.form).filter(
        isVisible,
      );
      usernameInput = formInputs.find(isUsernameCandidate) ||
        (!picked.isPasswordChange
          ? formInputs.find((el) => {
            if (!isTextLike(el)) return false;
            const hint = `${el.name || ""} ${el.id || ""} ${
              el.placeholder || ""
            }`;
            return !excludeRe.test(hint);
          })
          : null) ||
        null;
    }
    if (!usernameInput) {
      const cands = inputs.filter(isUsernameCandidate);
      if (cands.length === 1) usernameInput = cands[0];
      else if (cands.length > 1 && passwordInput) {
        const pwIdx = inputs.indexOf(passwordInput);
        const before = cands.filter((c) => inputs.indexOf(c) < pwIdx);
        usernameInput = before[before.length - 1] || cands[0];
      }
    }
    if (!usernameInput && passwordInput && !picked.isPasswordChange) {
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
      usernameInput,
      passwordInput,
      isPasswordChange: picked.isPasswordChange,
    };
  }

  let lastTypedUsername = "";
  let lastTypedPassword = "";
  let lastIsPasswordChange = false;
  let notifiedForm = false;

  function notifyFormIfPresent() {
    if (notifiedForm) return;
    const { usernameInput, passwordInput } = findFields();
    if (!usernameInput && !passwordInput) return;
    notifiedForm = true;
    try {
      chrome.runtime.sendMessage({
        type: "VAULT_LOGIN_FORM_DETECTED",
        originUrl: globalThis.location.origin,
      }).catch?.(() => {});
    } catch {
      // Ignore if extension context reloaded.
    }
  }

  function snapshotTyped() {
    const { usernameInput, passwordInput, isPasswordChange } = findFields();
    if (usernameInput && usernameInput.value.trim()) {
      lastTypedUsername = usernameInput.value.trim();
    }
    if (passwordInput && passwordInput.value) {
      lastTypedPassword = passwordInput.value;
      lastIsPasswordChange = Boolean(isPasswordChange);
    }
  }

  function sendCaptureCandidate() {
    snapshotTyped();
    if (!lastTypedPassword) return;
    const payload = {
      type: "VAULT_CAPTURE_CANDIDATE",
      originUrl: globalThis.location.origin,
      loginUrl: globalThis.location.href,
      title: document.title || globalThis.location.hostname,
      username: lastTypedUsername,
      password: lastTypedPassword,
      isPasswordChange: lastIsPasswordChange,
    };
    // Clear local copies immediately after handing off to background RAM.
    lastTypedPassword = "";
    try {
      chrome.runtime.sendMessage(payload).catch?.(() => {});
    } catch {
      // Ignore if extension context reloaded.
    }
  }

  document.addEventListener("input", snapshotTyped, true);
  document.addEventListener("change", snapshotTyped, true);
  document.addEventListener("submit", () => sendCaptureCandidate(), true);
  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Enter" &&
      (event.target?.type === "password" || event.target === trackedPasswordEl)
    ) {
      sendCaptureCandidate();
    }
  }, true);
  document.addEventListener("click", (event) => {
    const btn = event.target?.closest?.(
      'button, input[type="submit"], [role="button"]',
    );
    if (btn && lastTypedPassword) {
      sendCaptureCandidate();
    }
  }, true);
  globalThis.addEventListener("pagehide", () => {
    if (lastTypedPassword) sendCaptureCandidate();
  });

  notifyFormIfPresent();
  const observer = new MutationObserver(() => notifyFormIfPresent());
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }
})();
