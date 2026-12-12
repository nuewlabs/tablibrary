// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const decoder = new TextDecoder();
async function run(script, args, env = {}) {
  return await new Deno.Command("/bin/bash", {
    args: [join(root, "ops/release", script), ...args],
    env,
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function artifacts(directory) {
  const version =
    (await Deno.readTextFile(join(root, "apps/tablibrary/Cargo.toml")))
      .match(/^version = "([^"]+)"/m)[1];
  const extension = JSON.parse(
    await Deno.readTextFile(
      join(root, "apps/browser-extension/extension/manifest.json"),
    ),
  ).version;
  const files = [
    `TabLibrary-${version}.dmg`,
    `tablibrary-${version}-macos-universal.tar.gz`,
    `tablibrary-extension-${extension}.zip`,
    "LICENSE",
    "THIRD-PARTY-NOTICES.md",
  ];
  const checksum = createHash("sha256").update("fixture").digest("hex");
  for (const file of files) {
    await Deno.writeTextFile(join(directory, file), "fixture");
  }
  await Deno.writeTextFile(
    join(directory, "SHA256SUMS"),
    files.map((file) => `${checksum}  ${file}\n`).join(""),
  );
  return { version, checksum };
}

Deno.test("store package omits the unpacked key and preserves runtime files", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-package-test-" });
  try {
    const zip = join(temp, "extension.zip");
    const result = await run("package-extension.sh", [zip]);
    assert(result.success, decoder.decode(result.stderr));
    const extracted = await new Deno.Command("/usr/bin/unzip", {
      args: ["-q", zip, "-d", join(temp, "extension")],
      stderr: "piped",
    }).output();
    assert(extracted.success, decoder.decode(extracted.stderr));
    const source = join(root, "apps/browser-extension/extension");
    const manifest = JSON.parse(
      await Deno.readTextFile(join(source, "manifest.json")),
    );
    delete manifest.key;
    assert.deepEqual(
      JSON.parse(
        await Deno.readTextFile(join(temp, "extension/manifest.json")),
      ),
      manifest,
    );
    for (
      const file of [
        "background.js",
        "config.js",
        "autofill.js",
        "vault-bridge.js",
        "content-monitor.js",
        "popup.html",
        "popup.css",
        "popup.js",
        "icons/icon-16.png",
        "icons/icon-32.png",
        "icons/icon-48.png",
        "icons/icon-128.png",
      ]
    ) {
      assert.deepEqual(
        await Deno.readFile(join(temp, "extension", file)),
        await Deno.readFile(join(source, file)),
        file,
      );
    }
    const duplicate = await run("package-extension.sh", [zip]);
    assert(!duplicate.success);
    assert.match(decoder.decode(duplicate.stderr), /already exists/);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("notarization cannot run without signing", async () => {
  const result = await run("dist-macos.sh", ["--notarize"]);
  assert(!result.success);
  assert.match(decoder.decode(result.stderr), /--notarize requires --sign/);
});

Deno.test("signed release requires an explicit identity before building", async () => {
  const result = await run("dist-macos.sh", ["--sign"], {
    SIGNING_IDENTITY: "",
    PATH: "/usr/bin:/bin",
  });
  assert(!result.success);
  assert.match(decoder.decode(result.stderr), /Set SIGNING_IDENTITY/);
});

Deno.test("verification rejects a checksum index that omits release assets", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-checksum-test-" });
  try {
    await artifacts(temp);
    await Deno.writeTextFile(join(temp, "SHA256SUMS"), "");
    const empty = await run("verify-macos.sh", [temp]);
    assert(!empty.success);
    assert.match(decoder.decode(empty.stderr), /Missing or empty artifact/);
    await Deno.writeTextFile(
      join(temp, "SHA256SUMS"),
      `${"0".repeat(64)}  LICENSE\n`,
    );
    const omitted = await run("verify-macos.sh", [temp]);
    assert(!omitted.success);
    assert.match(
      decoder.decode(omitted.stderr),
      /cover every release artifact/,
    );
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("Homebrew proposal uses verified universal artifacts without a source build", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-tap-test-" });
  try {
    const { version, checksum } = await artifacts(temp);
    const output = join(temp, "tap");
    const result = await run("prepare-homebrew.sh", [temp, output]);
    assert(result.success, decoder.decode(result.stderr));
    const formula = await Deno.readTextFile(
      join(output, "Formula/tablibrary.rb"),
    );
    const cask = await Deno.readTextFile(join(output, "Casks/tablibrary.rb"));
    assert(
      formula.includes(
        `v${version}/tablibrary-${version}-macos-universal.tar.gz`,
      ),
    );
    assert(formula.includes(`sha256 "${checksum}"`));
    assert.match(formula, /bin\.install "tablibrary"/);
    assert.doesNotMatch(formula, /cargo|system "make"/);
    assert(cask.includes(`version "${version}"`));
    assert(cask.includes(`sha256 "${checksum}"`));
    const repeated = await run("prepare-homebrew.sh", [temp, output]);
    assert(!repeated.success);
    assert.match(decoder.decode(repeated.stderr), /already exist/);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
