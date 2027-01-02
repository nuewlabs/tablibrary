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

async function computedVersion(component) {
  const result = await run("version.sh", [component]);
  assert(result.success, decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

async function artifacts(directory) {
  const version = await computedVersion("app");
  const extension = await computedVersion("extension");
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
    const packaged = join(temp, "extension");
    const manifest = JSON.parse(
      await Deno.readTextFile(join(source, "manifest.json")),
    );
    delete manifest.key;
    manifest.version = await computedVersion("extension");
    assert.deepEqual(
      JSON.parse(await Deno.readTextFile(join(packaged, "manifest.json"))),
      manifest,
    );
    const runtimeFiles = [
      "popup.html",
      "popup.css",
      ...Object.values(manifest.icons),
    ];
    for (const folder of [".", "popup"]) {
      for await (const entry of Deno.readDir(join(source, folder))) {
        if (entry.isFile && entry.name.endsWith(".js")) {
          runtimeFiles.push(join(folder, entry.name));
        }
      }
    }
    for (const file of runtimeFiles) {
      assert.deepEqual(
        await Deno.readFile(join(packaged, file)),
        await Deno.readFile(join(source, file)),
        file,
      );
    }
    assert.deepEqual(
      await Deno.readFile(join(packaged, "design-tokens.css")),
      await Deno.readFile(join(root, "apps/tablibrary/design-tokens.css")),
    );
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

Deno.test("major releases need their version typed; other releases use the next version", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-tag-test-" });
  try {
    await Deno.mkdir(join(temp, "bin"));
    await Deno.writeTextFile(
      join(temp, "bin/gh"),
      `#!/bin/bash
if [[ "$*" != "api --paginate repos/example/tablibrary/releases --jq "* ]]; then
  printf 'Unexpected query: %s\\n' "$*" >&2
  exit 2
fi
if [[ -n "$DRAFT_TAG" && "$*" == *"\\"$DRAFT_TAG\\""* ]]; then
  echo "https://github.com/example/tablibrary/releases/draft"
fi
`,
      { mode: 0o755 },
    );
    const bash = async (script, input = "", draftTag = "") => {
      const child = new Deno.Command("/bin/bash", {
        args: ["-c", `set -euo pipefail\n${script}`],
        cwd: temp,
        env: {
          PATH: `${join(temp, "bin")}:${Deno.env.get("PATH")}`,
          GITHUB_REPOSITORY: "example/tablibrary",
          DRAFT_TAG: draftTag,
          SOURCE: root,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(input)).catch(() => {});
      await writer.close().catch(() => {});
      const { success, stdout, stderr } = await child.output();
      return {
        success,
        stdout: decoder.decode(stdout),
        stderr: decoder.decode(stderr),
      };
    };
    const setup = await bash(`
      git init --quiet -b main repo
      cd repo
      git config commit.gpgsign false
      git config tag.gpgsign false
      mkdir -p ops/release apps/tablibrary apps/browser-extension/extension
      cp "$SOURCE"/ops/release/{version,next-tag,extension-major}.sh ops/release/
      cp -R "$SOURCE/apps/tablibrary/build" apps/tablibrary/build
      cp "$SOURCE/apps/browser-extension/extension/manifest.json" apps/browser-extension/extension/
      git add .
      git commit --quiet -m "chore: start"
      git tag v0.3.1
      git commit --quiet --allow-empty -m "feat: add search"
      git commit --quiet --allow-empty -m "feat: add filters"
    `);
    assert(setup.success, setup.stderr);
    const nextTag = (major = "", draftTag = "") =>
      bash(
        `cd repo && bash ops/release/next-tag.sh "${major}"`,
        "",
        draftTag,
      );

    const minor = await nextTag();
    assert.equal(minor.stdout, "v0.4.0\n", minor.stderr);
    const major = await nextTag("1.0.0");
    assert.equal(major.stdout, "v1.0.0\n", major.stderr);
    for (const typed of ["2.0.0", "0.5.0", "yes", "v1.0.0"]) {
      const refused = await nextTag(typed);
      assert(!refused.success, typed);
      assert.equal(refused.stdout, "", typed);
    }

    const drafted = await nextTag("", "v0.4.0");
    assert(!drafted.success);
    assert.match(drafted.stderr, /already has a draft/);
    assert((await nextTag("1.0.0", "v0.4.0")).success);

    const local = await bash(
      "cd repo && git tag v0.4.0 && bash ops/release/version.sh app",
    );
    assert.equal(local.stdout, "0.4.0\n", local.stderr);
    const released = await nextTag();
    assert(!released.success);
    assert.match(released.stderr, /already released/);

    const manifest = join(
      temp,
      "repo/apps/browser-extension/extension/manifest.json",
    );
    const before = await Deno.readTextFile(manifest);
    const next = `${Number(JSON.parse(before).version.split(".")[0]) + 1}.0.0`;
    const extensionMajor = (input) =>
      bash("cd repo && bash ops/release/extension-major.sh", input);
    assert(!(await extensionMajor("yes\n")).success);
    assert.equal(await Deno.readTextFile(manifest), before);
    const confirmed = await extensionMajor(`${next}\n`);
    assert(confirmed.success, confirmed.stderr);
    assert.equal(
      await Deno.readTextFile(manifest),
      before.replace(/"version": "[^"]+"/, `"version": "${next}"`),
    );
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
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

Deno.test("winget manifests use the public release URL and its checksum", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-winget-test-" });
  try {
    const version = await computedVersion("app");
    const zip = `tablibrary-${version}-windows-x64.zip`;
    const checksum = createHash("sha256").update("fixture").digest("hex");
    await Deno.writeTextFile(join(temp, zip), "fixture");
    const output = join(temp, "winget");
    await Deno.writeTextFile(
      join(temp, "SHA256SUMS"),
      `${"0".repeat(64)}  ${zip}\n`,
    );
    assert(!(await run("prepare-winget.sh", [temp, output])).success);
    await Deno.writeTextFile(join(temp, "SHA256SUMS"), `${checksum}  ${zip}\n`);
    const result = await run("prepare-winget.sh", [temp, output]);
    assert(result.success, decoder.decode(result.stderr));
    const folder = join(output, "manifests/n/NuewLabs/TabLibrary", version);
    const installer = await Deno.readTextFile(
      join(folder, "NuewLabs.TabLibrary.installer.yaml"),
    );
    assert(installer.includes(`/releases/download/v${version}/${zip}\n`));
    assert(installer.includes(`InstallerSha256: ${checksum.toUpperCase()}\n`));
    for (const name of ["", ".installer", ".locale.en-US"]) {
      const manifest = await Deno.readTextFile(
        join(folder, `NuewLabs.TabLibrary${name}.yaml`),
      );
      assert(manifest.includes(`PackageVersion: ${version}\n`), name);
    }
    const repeated = await run("prepare-winget.sh", [temp, output]);
    assert.match(decoder.decode(repeated.stderr), /already exist/);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

async function signingFolder(temp) {
  const dir = join(temp, "cert");
  await Deno.mkdir(dir, { mode: 0o700 });
  await Deno.writeTextFile(join(dir, "developer.p12"), "p12-bytes", {
    mode: 0o600,
  });
  await Deno.writeTextFile(join(dir, "AuthKey_AB12CD34EF.p8"), "p8-bytes", {
    mode: 0o600,
  });
  await Deno.writeTextFile(
    join(dir, "release.env"),
    "NOTARY_ISSUER_ID=12345678-abcd-4ef0-9876-0123456789ab\n" +
      "SIGNING_IDENTITY='Developer ID Application: Example, Inc. (TEAM123456)'\n",
    { mode: 0o600 },
  );
  return dir;
}

Deno.test("signing setup refuses certificate files other users can read", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-signing-test-" });
  try {
    const dir = await signingFolder(temp);
    await Deno.chmod(join(dir, "developer.p12"), 0o644);
    const result = await run("signing.sh", ["check"], { CERT_DIR: dir });
    assert(!result.success);
    assert.match(decoder.decode(result.stderr), /accessible to other users/);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("signing setup configures the release environment from the signing folder", async () => {
  const temp = await Deno.makeTempDir({ prefix: "tablibrary-signing-test-" });
  try {
    const dir = await signingFolder(temp);
    const bin = join(temp, "bin");
    const log = join(temp, "gh.log");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/bash
input=""
if [[ "$1 $2" == "secret set" || "$*" == *"--input -"* ]]; then input="$(cat)"; fi
printf '%s|%s\\n' "$*" "$input" >> "${log}"
case "$*" in
  "api user --jq .id") echo 42 ;;
  *deployment-branch-policies\\ --jq*) echo "tag:v*" ;;
esac
`,
      { mode: 0o755 },
    );
    const result = await run("signing.sh", ["github"], {
      CERT_DIR: dir,
      PATH: `${bin}:/usr/bin:/bin`,
    });
    assert(result.success, decoder.decode(result.stderr));
    const stdout = decoder.decode(result.stdout);
    assert.match(stdout, /Notary key ID: +AB12CD34EF/);
    assert.doesNotMatch(stdout, /p12-bytes|p8-bytes/);

    const calls = (await Deno.readTextFile(log)).trim().split("\n");
    const secret = (name) =>
      calls.find((call) =>
        call.startsWith(
          `secret set ${name} --repo nuewlabs/tablibrary --env macos-release`,
        )
      );
    assert(
      secret("MACOS_CERTIFICATE_P12_BASE64").endsWith(`|${btoa("p12-bytes")}`),
    );
    assert(
      secret("MACOS_NOTARY_KEY_P8_BASE64").endsWith(`|${btoa("p8-bytes")}`),
    );
    assert(secret("MACOS_NOTARY_KEY_ID").includes("--body AB12CD34EF"));
    assert(
      secret("MACOS_NOTARY_ISSUER_ID").includes(
        "--body 12345678-abcd-4ef0-9876-0123456789ab",
      ),
    );
    assert(
      secret("MACOS_SIGNING_IDENTITY").includes(
        "--body Developer ID Application: Example, Inc. (TEAM123456)",
      ),
    );
    assert(secret("MACOS_CERTIFICATE_PASSWORD"));
    assert(calls.some((call) => call.includes('"id": 42')));
    const policies = calls.filter((call) =>
      call.startsWith("api -X POST") &&
      call.includes("deployment-branch-policies")
    );
    assert.deepEqual(policies.length, 1);
    assert.match(policies[0], /name=main -f type=branch/);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
