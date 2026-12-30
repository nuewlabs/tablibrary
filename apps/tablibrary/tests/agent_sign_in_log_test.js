// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { signInOutcome } from "../ui/sign-in-outcome.js";

Deno.test("signInOutcome says whether the login reached the page", () => {
  const outcome = (status, filled, now) =>
    signInOutcome({ status, filled, expiresEpoch: 100 }, now).text;
  assert.equal(outcome("signed-in", true, 200), "Signed in");
  assert.equal(outcome("failed", true, 200), "Filled, sign-in failed");
  assert.equal(outcome("failed", false, 200), "Not signed in");
  assert.equal(outcome("pending", false, 50), "In progress");
  assert.equal(outcome("pending", false, 200), "Not approved in time");
  assert.equal(outcome("approved", true, 200), "Filled, result unknown");
});
