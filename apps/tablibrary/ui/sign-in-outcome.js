// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

/** How a logged sign-in ended, as a pill's text and style. */
export function signInOutcome(item, nowSeconds = Date.now() / 1000) {
  if (item.status === "signed-in") return { text: "Signed in", tone: "is-ok" };
  if (item.status === "failed") {
    return item.filled
      ? { text: "Filled, sign-in failed", tone: "is-warn" }
      : { text: "Not signed in", tone: "" };
  }
  if (nowSeconds < item.expiresEpoch) return { text: "In progress", tone: "" };
  return item.filled
    ? { text: "Filled, result unknown", tone: "is-warn" }
    : { text: "Not approved in time", tone: "" };
}
