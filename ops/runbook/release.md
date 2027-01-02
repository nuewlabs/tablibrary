# Release

TabLibrary ships a universal Apple Silicon/Intel app and CLI for macOS 13 or
later, and an x64 CLI for Windows 10 and 11. Signing, notarization, store approval, and a fresh-Mac install are
release gates, not properties of an unsigned build.

## Versions

Versions are computed; nobody edits one for a patch or minor release. After
0.3.1, builds are 0.3.2, 0.3.3, and so on, one higher for every commit. The
release that follows is 0.4.0 if any `feat` pull request merged, however many
did, and otherwise the version of the build being released. The extension counts
separately: the minor for every `feat` title, the patch for any other.
[Computed Versions](../../product/decisions/and.261229.computed-versions.md)
has the rules. Computing one needs `git`, `rustc`, and a full clone with tags.

```sh
bash ops/release/version.sh app        # the version a build here carries
bash ops/release/version.sh release    # the version to release it as
bash ops/release/version.sh extension
```

A major release is always a person's choice:

- **App:** `bash ops/release/tag-release.sh --major` asks you to type the next
  major version, then tags it. See [Release tags](#release-tags).
- **Extension:** `bash ops/release/extension-major.sh` asks the same, then
  writes the version to `manifest.json`. Merge that change in its own pull
  request. The extension has that exact version at that merge and counts up
  from it.

## Build a macOS rehearsal

Install Xcode command-line tools, Rust, Python 3, and the pinned license tools
from `mise.toml`. The app icon is a checked-in build input.

```sh
mise install
rustup target add aarch64-apple-darwin x86_64-apple-darwin
bash ops/release/dist-macos.sh
```

The output directory must be empty. Use `--output /path/to/empty-directory` for
another rehearsal; the script never deletes a previous release. Both Rust
targets build with `MACOSX_DEPLOYMENT_TARGET=13.0` and the locked dependency
tree.

Artifacts in `dist/`:

- `TabLibrary-<app-version>.dmg`: app, Applications shortcut, license, and
  notices.
- `tablibrary-<app-version>-macos-universal.tar.gz`: CLI, license, and notices.
- `tablibrary-extension-<extension-version>.zip`: store package without the
  unpacked manifest key.
- `SHA256SUMS`, `LICENSE`, and `THIRD-PARTY-NOTICES.md`.

The rehearsal uses ad-hoc signatures. Do not publish it as a trusted download or
instruct users to bypass Gatekeeper.

```sh
bash ops/release/verify-macos.sh dist
```

Verification checks both architectures, app metadata, packaged licenses,
checksums, the mounted read-only DMG, and the CLI version. It does not register
the service, open the app, or use the owner's library.

## Build the Windows archive

On Windows, in Git Bash, with Rust, PowerShell 7, and the license tools from
`mise.toml`:

```sh
bash ops/release/dist-windows.sh --output /path/to/empty-directory
```

It writes `tablibrary-<app-version>-windows-x64.zip` (the program, license, and
notices) and `SHA256SUMS`. The program has a static C runtime, so it starts on a
PC without the Visual C++ redistributable. The script extracts the finished
archive and checks its contents, version, and imports. It does not register the
service or use the owner's library.

The program is **not code-signed**: there is no Windows signing certificate.
SmartScreen can warn on first run, and Microsoft Defender can block it when it
runs from a temporary folder and registers the sign-in task. The published
checksum and build-provenance attestation show where the file came from.

## Apple credentials

An Apple Developer account alone does not supply a signing identity. Signing
requires a paid Apple Developer Program membership and a **Developer ID
Application** certificate with its private key. An Apple Development certificate
or Developer ID Installer certificate is not a substitute. For an organization
membership, only the Account Holder can create a Developer ID certificate.

### Create the Developer ID Application certificate

Use Xcode on the release Mac. It creates the private key and certificate in one
step:

1. Open Xcode → **Settings…** → **Accounts**, and sign in with the Apple ID that
   holds the developer membership.
2. Select the team, then click **Manage Certificates…**.
3. Click **+** and choose **Developer ID Application**.
4. Confirm the identity is installed:

   ```sh
   security find-identity -v -p codesigning
   ```

   The output includes `"Developer ID Application: <legal name> (<team ID>)"`.
   That full quoted string is the signing identity.

Without Xcode, create the certificate through the Apple Developer website:

1. Open **Keychain Access** → **Keychain Access** menu → **Certificate
   Assistant** → **Request a Certificate From a Certificate Authority…**.
2. Enter your email and a common name such as `TabLibrary Developer ID`, leave
   CA Email empty, choose **Saved to disk**, and save the `.certSigningRequest`
   file. Keychain Access keeps the matching private key.
3. Go to <https://developer.apple.com/account/resources/certificates/list>,
   click **+**, select **Developer ID Application**, and click **Continue**.
4. Select the **G2 Sub-CA** profile type, upload the request file, click
   **Continue**, and download the `.cer` file.
5. Double-click the `.cer` file to install it in the **login** keychain, then
   run the `security find-identity` check above.

### Signing folder

Keep every signing file in one owner-only folder on the release Mac. The
`ops/release/signing.sh` script reads only from that folder, so local builds and
GitHub setup use the same files:

```text
~/.nuewlabs/cert/              mode 700
  <name>.p12                   Developer ID Application certificate and key
  AuthKey_<key ID>.p8          notarization API key
  release.env                  non-secret IDs
```

`release.env` holds the issuer ID and, when the keychain has more than one
Developer ID Application identity, the identity to use:

```sh
NOTARY_ISSUER_ID=<issuer UUID>
SIGNING_IDENTITY='Developer ID Application: <legal name> (<team ID>)'
```

The folder holds exactly one `.p12` and one `AuthKey_*.p8`. Set `CERT_DIR` to
use a different folder. The script refuses to run when the folder or any file in
it is readable by other users:

```sh
chmod 700 ~/.nuewlabs/cert && chmod 600 ~/.nuewlabs/cert/*
bash ops/release/signing.sh check
```

`check` prints the certificate file name, signing identity, key ID, and issuer
ID. It never prints file contents or the certificate password.

### Export the certificate

1. In Keychain Access, select the **login** keychain and the **My Certificates**
   tab.
2. Expand **Developer ID Application: …** and confirm a private key appears
   under it. A certificate without its key cannot sign.
3. Right-click the certificate → **Export…** → file format **Personal
   Information Exchange (.p12)**, set a strong export password, and save it in
   the signing folder.

Store the `.p12` password in a password manager. The signing folder never holds
it.

### Create the notarization API key

1. Go to <https://appstoreconnect.apple.com/access/integrations/api> (**Users
   and Access** → **Integrations** → **App Store Connect API**).
2. Under **Team Keys**, click **+**, name the key `TabLibrary notarization`,
   choose the **Developer** role, and click **Generate**.
3. Download `AuthKey_<key ID>.p8` into the signing folder without renaming it.
   Apple allows one download. The script reads the key ID from the file name.
4. Copy the **Issuer ID** shown above the key list into `release.env`.

Keep the `.p8` and issuer ID private. Do not put credentials in this repository,
a chat message, or a release artifact.

### Sign locally

Store the notarization key in the `tablibrary-release` notarytool keychain
profile once, then build, sign, and notarize:

```sh
bash ops/release/signing.sh notary-profile
bash ops/release/signing.sh build /path/to/empty-directory
```

`build` runs `dist-macos.sh --sign --notarize` with the identity from the
signing folder.

The script signs the app and CLI with Hardened Runtime, notarizes both
executables, staples the app, signs and notarizes the DMG, and staples the DMG.
Apple's service cannot staple a bare CLI executable or a tar archive; its
notarization ticket is checked online. The same notarized CLI binary is shipped
in the tar archive.

```sh
bash ops/release/verify-macos.sh /path/to/artifacts --signed
```

Signed verification checks Developer ID signatures and Hardened Runtime on the
app and CLI, Gatekeeper acceptance for the app and DMG, and stapled app/DMG
tickets. The CLI's notarization ticket is checked online because Apple cannot
staple a bare executable or tar archive. A rejected or incomplete notarization
fails the build and leaves no finished artifacts in the output directory.

## GitHub Actions

Configure the `macos-release` environment before supplying credentials:

1. Confirm the GitHub plan supports protected environments for a private
   repository. Require owner approval and restrict deployment to release tags
   and reviewed branches. If the plan does not support this gate, use the local
   signing path or enable it after the approved public flip.
2. Configure the environment, its deployment rules, and its secrets from the
   signing folder:

   ```sh
   bash ops/release/signing.sh github
   ```

   The script makes the signed-in `gh` user the required reviewer, limits
   deployments to `v*` tags and `main`, and sets these environment secrets:
   - `MACOS_CERTIFICATE_P12_BASE64` and `MACOS_NOTARY_KEY_P8_BASE64`, piped from
     the folder's files
   - `MACOS_SIGNING_IDENTITY`, `MACOS_NOTARY_KEY_ID`, and
     `MACOS_NOTARY_ISSUER_ID`, from the derived values
   - `MACOS_CERTIFICATE_PASSWORD`, entered at a hidden prompt

   It ends with `gh secret list`, which shows names and update times, never
   values. Run it again to rotate credentials; existing deployment rules are
   kept.
3. Keep signing secrets out of repository-level secrets and pull-request jobs.

The signing folder exists only on the release Mac. Hosted runners never see it;
the `macos-release` environment secrets carry the same values. The `signed` job:

1. Waits for owner approval, then receives the environment secrets.
2. Decodes the `.p12` and `.p8` into `$RUNNER_TEMP` with owner-only permissions.
3. Imports the certificate into a new keychain with a random password and stores
   the `tablibrary-release` notarytool profile in that keychain.
4. Runs `dist-macos.sh --sign --notarize`, the same build `signing.sh build`
   runs locally.
5. Deletes the decoded files and the keychain, even when an earlier step fails.

Secrets are never written to the repository, workflow logs, or uploaded
artifacts. Rotating a credential means replacing the file in the signing folder
and running `signing.sh github` again.

- Pull requests affecting packaging run an unsigned rehearsal on the platforms
  they affect: macOS, Windows, or both.
- Manual dispatch defaults to unsigned; selecting `sign` requests an
  environment-approved signed/notarized rehearsal without creating a release.
- A `v*` tag must be the next release version or the next major
  version. The release workflow checks that, and that the most recent full CI
  run for the tagged commit passed, before requesting signing approval.
  It builds the signed macOS artifacts and the unsigned Windows archive, adds
  GitHub build-provenance attestations, and creates a **draft** GitHub Release
  with both and one `SHA256SUMS`. If either platform fails, there is no draft.
- Attestations depend on the repository's GitHub plan while it is private. A
  missing entitlement must not be worked around by publishing unattested
  artifacts.

### Release tags

Merging does not run the app tests. Start a full CI run on `main`, which tests
macOS, Windows, and Linux:

```sh
gh workflow run ci.yml --ref main
```

Hold other merges until the tag is pushed, because the run counts only for the
commit it tested. If the macOS job is cancelled while it waits for a runner,
rerun it with `gh run rerun <run-id> --failed`. When the run passes, check out
that commit and run:

```sh
bash ops/release/tag-release.sh          # the next release version
bash ops/release/tag-release.sh --major  # the next major version, once typed
```

The script refuses a commit without a passing full run. Otherwise it tags the
current `origin/main` commit and pushes the tag, which
starts the release workflow. Once tagged, the commit builds as that version. The [release tag ruleset](../github/rulesets/release-tags.json) blocks
moving or deleting `v*` tags. Release immutability locks assets when a release
is published. If the tag points to the wrong commit, fix it in the next version.

If a build job fails or is cancelled, rerun only the failed jobs. A full rerun
builds the finished archives again, which can change their checksums:

```sh
gh run rerun <run-id> --failed
```

### Publish the draft

Published assets cannot be changed, so check the draft first. In an empty
folder (on an older Mac without `sha256sum`, use `shasum -a 256 -c`):

```sh
gh release download v<version> --repo nuewlabs/tablibrary
sha256sum --strict -c SHA256SUMS
for file in *.dmg *.tar.gz *.zip; do
  gh attestation verify "$file" --repo nuewlabs/tablibrary \
    --source-ref refs/tags/v<version> || break
done
```

Every file must pass both checks. Then review the notes and publish:

```sh
gh release edit v<version> --repo nuewlabs/tablibrary --draft=false --latest
```

Point public install instructions to the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
Use versioned URLs for release-specific files such as Homebrew formula assets,
not for general installation guides.

## Homebrew proposal

```sh
bash ops/release/prepare-homebrew.sh /path/to/artifacts /path/to/new-tap-proposal
```

The signed workflow uploads the generated formula and cask as a separate
artifact. The generator verifies release checksums and uses the universal CLI
archive; users do not build Rust. Create `nuewlabs/homebrew-tap`, review the
generated files, and publish them only after the release URLs work.

Verify `brew install nuewlabs/tap/tablibrary` and the optional
`brew install --cask nuewlabs/tap/tablibrary` on a clean Mac. Tap creation,
publication, and end-user installation are owner gates.

## winget proposal

The release workflow uploads the manifests as `winget-manifest-proposal`. To write
them from local artifacts:

```sh
bash ops/release/prepare-winget.sh /path/to/windows-artifacts /path/to/new-winget-proposal
```

winget downloads the archive from the public release, so submit only after the
release is published:

1. Download `winget-manifest-proposal` from the release workflow run. Download the
   ZIP from the public release too; its `Get-FileHash` value must match
   `InstallerSha256` in the installer manifest.
2. On Windows, check the manifests:

   ```powershell
   $manifest = "manifests\n\NuewLabs\TabLibrary\<version>"
   winget validate --manifest $manifest
   ```

3. Allow local manifests, from an administrator terminal that uses the same
   Windows account as the test:

   ```powershell
   winget settings --enable LocalManifestFiles
   ```

   `winget settings export` must then show `"LocalManifestFiles":true`. Turn it
   off after the test with `winget settings --disable LocalManifestFiles`.
4. Try the install, on a clean PC or in Windows Sandbox if you can. Run the
   program by its full path, because `tablibrary` can start another installed
   copy:

   ```powershell
   winget install --manifest $manifest
   & "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\NuewLabs.TabLibrary__DefaultSource\tablibrary.exe" --version
   winget uninstall --manifest $manifest
   ```

   On a clean PC, also run `service install` and `open` before you uninstall. Skip
   them on a PC that already runs TabLibrary, because they would move its service
   to the test copy. Uninstall with the manifest, because `winget uninstall
   NuewLabs.TabLibrary` may not find a copy installed from one. If winget says it
   kept a `PATH` entry, remove that entry from your user `Path`.
5. Fork [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs), copy
   the `manifests` folder into it, and open a pull request with one version of one
   package. Fill in its template, and tick the install test only if you ran it.
   Title it `Update: NuewLabs.TabLibrary to <version>`. If the bot asks for
   Microsoft's contributor agreement, sign by posting its reply as a comment;
   ticking the template's box does not sign it.
6. After it merges, wait for winget's catalog, which can take most of a day. Run
   `winget source update --name winget`, then `winget show NuewLabs.TabLibrary`.
   When it shows the new version, test the install and upgrade on a clean PC.

The template names the manifest schema winget expects. When it changes, update
`SCHEMA` in `ops/release/prepare-winget.sh`.

Each release needs its own pull request. The submission and the agreement are
owner gates.

## Chrome Web Store submission

The extension's version is computed separately from the app's (see
[Versions](#versions)). To package a reviewed extension update without
rebuilding the macOS app and CLI, run:

```sh
bash ops/release/package-extension.sh
```

Upload the resulting `dist/tablibrary-extension-<extension-version>.zip` to
the TabLibrary item in the
[Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
The store package omits the development `key`. Before submitting for review,
compare **Package → View public key** and the item ID with the unpacked
manifest key and the ID shown at `chrome://extensions`. A mismatch requires
aligning the unpacked key and dashboard default with the store item, allowing
the store ID and any supported legacy ID in the native messaging allowlist,
and testing the app and extension together.

Use the [public privacy policy](https://nuewlabs.github.io/tablibrary/privacy/)
and [store media](../store/README.md). Tell reviewers how to install the local
app and save test pages, and disclose local data handling and the optional
vault permissions. Verify a store-installed copy before linking to the public
listing.

## Public-release checklist

- [ ] Counsel approves founder IP assignment and the contributor agreements.
- [ ] The exact release commit passes a full CI run and dependency gates. Review
      advisory warnings, including yanked versions, rather than treating exit
      code zero as proof that no warnings exist.
- [ ] Signed rehearsal passes Gatekeeper and notarization verification.
- [ ] A disposable vault passes Touch ID approval, cancellation, unavailable
      device fallback, Keychain access, screen lock, and sleep/wake checks.
- [ ] A clean Mac installs the DMG without developer tools or Gatekeeper bypass.
      Time the download-to-first-import journey against the two-minute goal.
- [ ] A clean Mac installs the direct CLI archive and Homebrew formula; test the
      bundled and CLI MCP configuration paths.
- [ ] A clean Windows PC, without Rust or the Visual C++ redistributable, installs
      the ZIP, starts the service, opens the dashboard, and updates after
      `service stop`. Record any SmartScreen or Defender warning.
- [ ] After the winget package merges, `winget install`, `upgrade`, and
      `uninstall` work on that PC.
- [ ] Confirm the Chrome store item's public key matches the unpacked ID before
      submission. The ZIP alone is not evidence of store approval.
- [ ] Approve the repository visibility change; apply the repository ruleset and
      private vulnerability reporting after the public flip.
- [ ] Publish the reviewed GitHub draft and tap, enable Pages, and verify the
      public privacy URL before store submission.
- [ ] Confirm the latest release link opens the published release and lists
      the expected downloads. Link to the Chrome Web Store only after the
      listing is live and a store-installed copy passes a smoke test.
- [ ] Update the version in the site's home page notice (`site/index.html`), and
      confirm the Homebrew tap and winget serve the new version.
- [ ] Refresh the bundled passkey list with
      `deno run --allow-net=passkeys-api.2fa.directory --allow-write=apps/tablibrary/ui/passkey-sites.json ops/release/update-passkey-sites.js`
      and review the diff.
- [ ] Close the pending sprint gates with evidence, then publish launch posts.

The release workflow does not change repository visibility, upload to browser
stores, publish the Homebrew tap, or approve legal/hardware gates.

## App icon

Regenerate the ICNS from the source SVG when the icon changes:

```sh
TABLIBRARY_CHROMIUM='/path/to/Chrome' \
deno run --allow-read --allow-write --allow-run --allow-env --allow-sys \
  ops/release/macos/generate-icon.mjs
```

The renderer uses local SVG content with a transparent background. Normal
release builds consume the checked-in ICNS and do not need Chromium.
