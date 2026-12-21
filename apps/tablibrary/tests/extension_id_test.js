// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  DEFAULT_EXTENSION_ID,
  LEGACY_EXTENSION_ID,
  resolveExtensionId,
} from "../ui/extension-id.js";

Deno.test("resolveExtensionId uses the store ID for missing and legacy values", () => {
  assert.equal(resolveExtensionId(null), DEFAULT_EXTENSION_ID);
  assert.equal(resolveExtensionId(""), DEFAULT_EXTENSION_ID);
  assert.equal(resolveExtensionId(LEGACY_EXTENSION_ID), DEFAULT_EXTENSION_ID);
});

Deno.test("resolveExtensionId preserves a custom saved ID", () => {
  assert.equal(
    resolveExtensionId("abcdefghijklmnopabcdefghijklmnop"),
    "abcdefghijklmnopabcdefghijklmnop",
  );
});
