# Positioning, Licensing & Platform Trajectory

- **ID:** `and.261127.browsing-memory-positioning`
- **Status:** Accepted
- **Date:** 2026-11-27
- **Deciders:** Product owner
- **Scope:** repository, `apps/tablibrary`, `apps/browser-extension`, `product/`

## 1. Context & Problem

TabLibrary's upside by 2031 is to be the standard local browsing-memory
server for AI agents: 50k–250k active users, recurring commercial licenses from
AI and productivity vendors, and an MCP server that agents and tools expect to
find. The repository is positioned as a macOS tab manager:

1. **Tab-manager positioning:** the README and `product.md` lead with saving
   tabs. Browsers are building AI tab organization natively, so that value
   shrinks every year.
2. **MCP is an add-on:** `tablibrary mcp` runs over stdio only. Each client
   must be configured by hand with a JSON snippet from `--print-config`.
3. **No published contracts:** Schema v1 JSON, the MCP tools, and the
   extension messages live only in code. No other tool can build against them,
   so nothing can become a standard.
4. **macOS only:** the background service supports `launchd` only. Windows,
   the largest desktop platform, is out of reach.
5. **Undecided license:** without a license, no one can adopt or embed the
   code, and there is no basis for commercial licensing.

## 2. Goals & Non-Goals

### Goals
- Position TabLibrary as private browsing memory for people and their AI
  agents. Tab capture and curation are how the memory is built.
- Make the always-on local service the product. The dashboard, the extension,
  and MCP are three equal ways in.
- Connect any AI app in one click, with no hand-edited config files.
- Publish the contracts under a permissive license so other tools can
  integrate with, and build on, the format.
- License the code so individuals and organizations adopt it freely, while
  products that embed it fund the project.
- Reach Windows and Linux without rewriting the core.

### Non-Goals
- Cloud sync, hosted accounts, or any network service run by the project.
- Telemetry. Reach is measured from public signals only.
- Capturing page contents. Titles, URLs, tags, and structure stay the scope
  until a dedicated record decides otherwise.
- Remote MCP access from other machines.

## 3. Options Considered

### 3.1 Positioning

| Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Tab manager** | Clear, familiar category. | Crowded and free; browsers absorb it natively. | Rejected as the lead |
| **B. Extension-only tool** | Easiest install. | Loses the always-on service, cross-browser library, SQLite ownership, and agent access. | Rejected |
| **C. Local browsing memory for people and AI agents** | Differentiated from browsers and cloud tools; grows with agent adoption; uses features that already exist. | Must earn trust with agent vendors and stay easy for people. | **Accepted** |

### 3.2 License

| Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **A. MIT or Apache-2.0 for everything** | Maximum adoption. | Anyone can embed or resell it without paying; no commercial lever. | Rejected |
| **B. BSL or PolyForm (source-available)** | Charges organizations directly. | Not open source; AI vendors and open-source directories avoid it. Blocks the "standard" goal. | Rejected |
| **C. AGPL-3.0 for everything** | Open source; protects against closed forks. | Integrators read AGPL on the format and protocols and walk away. | Rejected |
| **D. AGPL-3.0 code + Apache-2.0 contracts + commercial license** | Open source; anyone can build against the contracts; embedding the engine in a closed product needs a commercial license. | Needs a CLA and a clear statement of what the AGPL covers. | **Accepted** |

### 3.3 MCP connectivity

| Option | Pros | Cons | Verdict |
| :--- | :--- | :--- | :--- |
| **A. stdio only** | Implemented; process isolation. | Every client spawns its own copy; manual setup per client. | Rejected as the only transport |
| **B. Streamable HTTP served by the always-on service** | One server for every client; connect by URL; works with clients that prefer HTTP. | Needs a token, `Origin` checks, and loopback-only binding. | **Accepted** |
| **C. Both, with stdio kept for clients that only launch processes** | Works with every client. | Two transports to test. | **Accepted together with B** |

## 4. Accepted Design

### 4.1 Positioning

- **One line:** "Private browsing memory for you and your AI agents."
- **For people:** save every open tab across browsers and profiles, find any
  page in a keystroke, and keep it in a SQLite file you own.
- **For agents:** a local MCP server that answers "what was I reading about
  X", "what's in this workspace", and "organize this for me", with every write
  reviewed by a person first.
- **For builders:** open contracts (the JSON format, MCP tools, and HTTP API)
  that any tool can read, write, or extend.

### 4.2 The service is the product

```text
             People                Browsers                 AI agents
               │                      │                         │
           Dashboard            Extension (capture,       MCP: Streamable HTTP
      http://localhost:8765     open sets, live tabs)     /mcp, or stdio proxy
               │                      │                         │
               └──────────────┬───────┴─────────────────────────┘
                              ▼
            Always-on local service (127.0.0.1)
                              │
                     SQLite library you own
```

- The service owns everyday reads and writes:
  - The dashboard, the extension, and MCP go through it.
  - CLI maintenance commands (`backup`, `restore`, `seed`, `import`,
    `migrate-db`) open the database directly. WAL mode and revision checks
    keep them safe beside the running service.
  - stdio MCP opens the database directly when no service answers, so it
    keeps working with `serve` from source and when the service is stopped.
- The extension is how pages come in and go out of the browser. It is not the
  product, and TabLibrary stays useful without it (Import JSON, Add a page,
  MCP `add_page`).

### 4.3 MCP connectivity

- **Streamable HTTP:** the service serves MCP at `http://127.0.0.1:<port>/mcp`.
  - Requires a bearer token. The service creates it, and the dashboard shows
    it inside each client's setup.
  - Rejects any request that carries a non-loopback `Origin` header, which
    blocks DNS rebinding from web pages. Desktop clients send no `Origin`
    and pass.
  - Binds to `127.0.0.1` only, like the rest of the service.
- **stdio:** `tablibrary mcp` stays for clients that only launch processes.
  It forwards to the running service, so staged plans, snapshots, and conflict
  checks behave the same on both transports.
- **Write safety unchanged:** agents stage plans for review by default.
  `--allow-writes` stays an explicit opt-in.
- **Connect an AI app:** the dashboard lists supported clients. Each one uses
  that client's own install mechanism:
  - a deep link, where the client supports MCP install links;
  - a bundle, where the client installs MCP servers from a file;
  - a copy-ready command or config snippet otherwise.

  The service never edits another app's config files.
- **Discovery:** list TabLibrary in the official MCP Registry, and publish the
  client bundles as release artifacts.

### 4.4 Open contracts

A new `spec/` folder holds the contracts, licensed Apache-2.0:

```text
spec/
├── LICENSE               # Apache-2.0
├── library.schema.json   # Schema v1 JSON (import, export, snapshots)
├── mcp-tools.md          # tool names, inputs, outputs, write-safety rules
├── http-api.md           # REST endpoints and auth
└── extension-protocol.md # TAB_LIBRARY_* messages
```

- Each contract carries its own version. Breaking changes need a new major
  version and a decision record.
- Version 1.0 of TabLibrary freezes all four contracts.
- Tests in `apps/` validate the code against `spec/`, so the contracts and the
  code cannot drift apart.

### 4.5 Licensing

| Part | License |
| :--- | :--- |
| `apps/**` (service, CLI, dashboard, extension) | `AGPL-3.0-only` |
| `spec/**` (contracts) | `Apache-2.0` |
| Distributing a combined work without releasing its source, or organizations that need non-AGPL terms | Commercial license |

- **Copyright:** NuewLabs, Inc., a Texas corporation, and contributors.
  - The founder's work reaches the company through a written IP assignment.
  - Contributors keep their copyright and license it to NuewLabs through the
    CLA.
  - Every source file carries an SPDX header naming "NuewLabs, Inc. and
    contributors", enforced by `ops/checks/license-headers.sh`.
- **`LICENSING.md`** states the model in plain language:
  - Anyone may use TabLibrary for free, including at work and inside
    organizations.
  - NuewLabs reads the AGPL as not reaching apps that communicate only
    through the published interfaces (MCP, the HTTP API, the extension
    messages). It is an interpretation, not an additional permission.
  - A commercial license is required to distribute a combined work without
    its source, or to offer a changed version over a network without the
    changes; it is available for organizations that need non-AGPL terms.
  - Each version is AGPL unless it states otherwise, which keeps later
    relicensing open.
  - Commercial licensing contact: `contact@nuewlabs.com`.
- **CLA:** individual and entity agreements. A person accepts the individual
  agreement once, by commenting on their first pull request; the repository's
  own check records it. The copyright license goes to NuewLabs only, so
  contributed code reaches everyone else under the AGPL. Texas law; exclusive
  venue in Collin County and the Eastern District of Texas.
- **Trademark:** the names and icon are protected by trademark law, with an
  AGPL section 7(e) term; the icon has no copyright carve-out. Only NuewLabs
  publishes to stores and registries under the name.
- **Dependencies:** `cargo deny` holds every dependency license to an allow
  list compatible with AGPL and commercial distribution; each release ships
  `THIRD-PARTY-NOTICES.md`.
- **Going public:** the repository goes public once three things are done:
  - the founder IP assignment is signed;
  - the CLA check runs on pull requests;
  - a lawyer has reviewed the CLA.
- **After going public:** a lawyer reviews the licensing, trademark, privacy,
  and security documents, the commercial license terms, and the copyright
  status of AI-assisted code.

### 4.6 Platform trajectory

| Stage | Platforms | Delivery |
| :--- | :--- | :--- |
| **0.x (2026–2027)** | macOS | Signed app and Chrome Web Store / Edge Add-ons ([and.261127.release-distribution.md](./and.261127.release-distribution.md)); MCP over HTTP; Connect an AI app; MCP Registry; `spec/`. |
| **Windows** | Windows 10+ | Per-user background service started at sign-in, signed installer, `winget`; data in `%LOCALAPPDATA%\TabLibrary\`. |
| **Linux** | Major desktops | `systemd --user` service, signed archive; data in `$XDG_DATA_HOME/tablibrary/`. |
| **1.0** | All three | Contracts frozen; semantic versioning guarantees for the format, MCP tools, and API. |
| **Later** | Firefox, Safari | Extensions built on the same extension protocol. |

- Platform code sits behind one service-manager boundary (`launchd`, Windows
  sign-in service, `systemd --user`), so the core stays platform-neutral.
- When Windows packaging starts, release tooling moves from
  `ops/release/dist-macos.sh` to a multi-target build under `ops/release/`.

### 4.7 Measuring reach without telemetry

Track only public signals: GitHub stars and release downloads, store install
counts, MCP Registry listings, and commercial inquiries. The app and extension
never report usage.

### 4.8 Changes to existing documents

- **README and `product.md`:** lead with the browsing-memory positioning.
- **Release distribution record:** its licensing section points here, and its
  welcome panel gains an optional **Connect an AI app** step.
- **MCP server record:** stdio-only becomes stdio plus Streamable HTTP when
  4.3 is built. That change gets its own record.

## 5. Phased Rollout

1. **Before going public:** `LICENSE` (AGPL-3.0), `LICENSING.md`, CLA,
   `TRADEMARKS.md`, and the README positioning.
2. **First public release (macOS):** the release distribution record,
   `spec/library.schema.json` and `spec/mcp-tools.md`, and an MCP Registry
   listing.
3. **Connectivity:** Streamable HTTP `/mcp`, stdio forwarding, and
   **Connect an AI app**.
4. **Windows**, then **Linux**.
5. **1.0:** contracts frozen.

## 6. Open Decisions

- **Live tabs for agents:** answering "what's open right now" needs the
  extension to report to the service directly, which means adding loopback
  host permission to the extension. Decide in a dedicated record.

## 7. Consequences & Risks

### Positive
- The product grows with AI agent adoption instead of competing with browsers
  on tab management.
- Integrators can build on the format and protocols without license concerns,
  which is how a project becomes a standard.
- Organizations adopt freely, and closed products that embed the engine pay.

### Negative
- A signed IP assignment, a CLA check, and a lawyer's CLA review before going
  public.
- Two MCP transports to build, secure, and test.
- Published contracts limit how freely the format and tools can change.
- Windows and Linux service adapters add platform code to maintain.

### Risks & Mitigations

| Risk | Likelihood | Mitigation |
| :--- | :--- | :--- |
| Browsers ship native AI browsing memory | High | Compete on what browsers will not offer: one library across browsers and profiles, a file you own, any agent. |
| AI vendors avoid an AGPL project | Medium | `LICENSING.md` states that connecting clients are not covered; contracts are Apache-2.0. |
| A local HTTP endpoint is attacked from a web page | Medium | Bearer token, loopback `Origin` checks, `127.0.0.1` binding, reviewed writes. |
| A competing local memory server becomes the standard first | Medium | Publish the contracts and Registry listing in the first public release. |
| "TabLibrary" is generic, so it is hard to search for and to protect as a trademark | Medium | Use the brand line "TabLibrary by NuewLabs" in stores, the MCP Registry, and the README; revisit the name before 1.0, when a rename still allows migrating installs. |
| The review after going public finds a defect in the licensing, trademark, or privacy documents | Medium | These documents can be revised for later versions. The CLA, which binds every past contribution, is reviewed before going public. |
| Commercial revenue stays small | High | License revenue is a bonus in the base case; team features and support for organizations remain open later. |

## 8. Related Records

- [and.261127.release-distribution.md](./and.261127.release-distribution.md): macOS app, store extensions, release pipeline.
- [and.261124.mcp-server.md](./and.261124.mcp-server.md): MCP tools and write safety.
- [and.261124.local-runtime-architecture.md](./and.261124.local-runtime-architecture.md): always-on service and Phase 3 platforms.
