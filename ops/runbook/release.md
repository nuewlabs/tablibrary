# macOS release

TabLibrary ships a universal Apple Silicon/Intel app and CLI for macOS 13 or
later. The extension keeps its own version. Signing, notarization, store
approval, and a fresh-Mac install are release gates, not properties of an
unsigned build.

## Build a rehearsal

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

## Apple credentials

An Apple Developer account alone does not supply a signing identity. Create a
**Developer ID Application** certificate with its private key, then export a
password-protected `.p12`. An Apple Development certificate or Developer ID
Installer certificate is not a substitute.

Create an App Store Connect API key that is allowed to use notarization. Keep
the `.p8`, Key ID, and Issuer ID private. Do not put credentials in this
repository, a chat message, or a release artifact.

For a local signed build, import the certificate into Keychain Access and create
a `notarytool` keychain profile using Apple's credential flow.

```sh
security find-identity -v -p codesigning
SIGNING_IDENTITY='Developer ID Application: <legal name> (<team ID>)' \
NOTARY_PROFILE='tablibrary-release' \
bash ops/release/dist-macos.sh --sign --notarize --output /path/to/empty-directory
```

The script signs the app and CLI with Hardened Runtime, notarizes both
executables, staples the app, signs and notarizes the DMG, and staples the DMG.
Apple's service cannot staple a bare CLI executable or a tar archive; its
notarization ticket is checked online. The same notarized CLI binary is shipped
in the tar archive.

```sh
bash ops/release/verify-macos.sh /path/to/artifacts --signed
```

Signed verification requires Developer ID signatures, Hardened Runtime,
Gatekeeper acceptance, and stapled app/DMG tickets. A rejected or incomplete
notarization fails the build and leaves no finished artifacts in the output
directory.

## GitHub Actions

Configure the `macos-release` environment before supplying credentials:

1. Confirm the GitHub plan supports protected environments for a private
   repository. Require owner approval and restrict deployment to release tags
   and reviewed branches. If the plan does not support this gate, use the local
   signing path or enable it after the approved public flip.
2. Add these environment secrets through GitHub's secret UI:
   - `MACOS_CERTIFICATE_P12_BASE64`
   - `MACOS_CERTIFICATE_PASSWORD`
   - `MACOS_SIGNING_IDENTITY`
   - `MACOS_NOTARY_KEY_P8_BASE64`
   - `MACOS_NOTARY_KEY_ID`
   - `MACOS_NOTARY_ISSUER_ID`
3. Keep signing secrets out of repository-level secrets and pull-request jobs.

The workflow creates a temporary runner keychain and removes the certificate,
API key, and keychain in its cleanup step.

- Pull requests affecting packaging run an unsigned rehearsal.
- Manual dispatch defaults to unsigned; selecting `sign` requests an
  environment-approved signed/notarized rehearsal without creating a release.
- A `v*` tag must match the Cargo package version. It builds signed artifacts,
  adds GitHub build-provenance attestations, and creates a **draft** GitHub
  Release. Nothing is automatically made public.
- Attestations depend on the repository's GitHub plan while it is private. A
  missing entitlement must not be worked around by publishing unattested
  artifacts.

Do not push a release tag until the reviewed release commit passes hosted CI.
The first public release target is `v0.3.0`; the current Cargo version remains
the development version until the release commit.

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

## Public-release checklist

- [ ] Counsel approves founder IP assignment and the contributor agreements.
- [ ] The exact release commit passes hosted CI and dependency gates. Review
      advisory warnings, including yanked versions, rather than treating exit
      code zero as proof that no warnings exist.
- [ ] Signed rehearsal passes Gatekeeper and notarization verification.
- [ ] A disposable vault passes Touch ID approval, cancellation, unavailable
      device fallback, Keychain access, screen lock, and sleep/wake checks.
- [ ] A clean Mac installs the DMG without developer tools or Gatekeeper bypass.
      Time the download-to-first-import journey against the two-minute goal.
- [ ] A clean Mac installs the direct CLI archive and Homebrew formula; test the
      bundled and CLI MCP configuration paths.
- [ ] Confirm the Chrome store item's public key matches the unpacked ID before
      submission. The ZIP alone is not evidence of store approval.
- [ ] Approve the repository visibility change; apply the repository ruleset and
      private vulnerability reporting after the public flip.
- [ ] Publish the reviewed GitHub draft and tap, enable Pages, and verify the
      public privacy URL before store submission.
- [ ] Replace pre-release site guidance with working download and store links.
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
