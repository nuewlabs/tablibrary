// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { join } from "node:path";

export const IS_WINDOWS = Deno.build.os === "windows";
export const EXE_SUFFIX = IS_WINDOWS ? ".exe" : "";

/**
 * Builds a command for `program`. Unix runs it through `/bin/bash` so the
 * suite needs only `--allow-run=/bin/bash`; Windows runs it directly.
 */
export function programCommand(program, args = [], options = {}) {
  if (IS_WINDOWS) return new Deno.Command(program, { ...options, args });
  return new Deno.Command("/bin/bash", {
    ...options,
    args: ["-c", 'exec "$@"', "_", program, ...args],
  });
}

/**
 * Removes a temp directory. Windows keeps files locked briefly after a killed
 * browser's helper processes exit, so retry there before giving up.
 */
export async function removeTempDir(path) {
  for (let attempt = 0;; attempt++) {
    try {
      await Deno.remove(path, { recursive: true });
      return;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      if (!IS_WINDOWS || attempt >= 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** `openssl` from PATH, or the copy bundled with Git for Windows. */
export async function opensslProgram() {
  if (!IS_WINDOWS) return "openssl";
  for (
    const root of [Deno.env.get("ProgramFiles"), Deno.env.get("LOCALAPPDATA")]
  ) {
    if (!root) continue;
    for (const rel of ["Git", join("Programs", "Git")]) {
      const candidate = join(root, rel, "usr", "bin", "openssl.exe");
      try {
        if ((await Deno.stat(candidate)).isFile) return candidate;
      } catch {
        // Try next candidate.
      }
    }
  }
  return "openssl";
}
