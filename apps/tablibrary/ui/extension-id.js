// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

export const EXTENSION_KEY = "tab-library-extension-id";
export const DEFAULT_EXTENSION_ID = "ppmheabhkegcboehdbhmcdcjbinklkfo";
export const LEGACY_EXTENSION_ID = "knamkfagnbeolkffeiphkomdbkncoebe";

export function resolveExtensionId(savedId) {
  return !savedId || savedId === LEGACY_EXTENSION_ID
    ? DEFAULT_EXTENSION_ID
    : savedId;
}
