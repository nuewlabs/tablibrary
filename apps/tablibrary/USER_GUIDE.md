# TabLibrary — AI Organization, MCP & Snapshots User Guide

Organizing dozens or hundreds of saved browser tabs by hand gets tiring fast. TabLibrary gives you **two easy ways** to use your favorite AI assistant (ChatGPT, Claude, Gemini, Copilot, Antigravity, Claude Desktop, or local models like Ollama) to deduplicate, categorize, and tag a workspace—while keeping your data private and letting you review every change before it touches your library.

| Method | Best For | Setup Needed |
| :--- | :--- | :--- |
| **1. Built-in Copy/Paste Wizard** | Any web AI chat (even on locked-down work machines) | None — built right into the dashboard |
| **2. Direct AI Connection (MCP)** | Antigravity, Claude Desktop, Gemini CLI, Cursor | One-time 30-second config snippet |

### Built-in Privacy & Safety Guarantees
- **No URL query secrets shared:** By default, URL query parameters (`?token=`, `?code=`, etc.) and `#hashes` are stripped before any prompt or MCP tool sends page info to an AI.
- **Original links stay untouched:** AI suggestions can **only** update categories, update tags, or propose duplicate removals—your page titles, URLs, and Chrome tab groups are never altered, and pages in the **Pinned** category are never removed or moved to another category.
- **You review before anything saves:** Every change appears in a checkable diff list first.
- **Automatic rollback snapshots:** Every save and restore keeps a snapshot in history, plus an instant **Undo** button right after applying changes.

---

## Install on Windows

TabLibrary runs on 64-bit Windows 10 and 11 without administrator rights.
Windows downloads start with version 0.4.0. Until then, build it
from source as the [README](../../README.md#get-started) describes.

With winget, once the package is listed:

```powershell
winget install NuewLabs.TabLibrary
```

Open a new terminal, then set it up:

```powershell
tablibrary service install
tablibrary extension install --browser edge
tablibrary open
```

Without winget, download `tablibrary-<version>-windows-x64.zip` and
`SHA256SUMS` from the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
Compare the output of `Get-FileHash` with the line in `SHA256SUMS`, and stop if
they differ. If GitHub CLI is installed, also check where the file was built with
`gh attestation verify <file> --repo nuewlabs/tablibrary`. Then extract it to a
permanent folder and run the same commands from there:

```powershell
Get-FileHash tablibrary-*-windows-x64.zip
$dir = "$env:LOCALAPPDATA\Programs\TabLibrary"
Expand-Archive tablibrary-*-windows-x64.zip -DestinationPath $dir
& "$dir\tablibrary.exe" service install
```

The program is not code-signed yet, so Windows may show a warning the first time.
Continue only if the checksum matched. Before an update, run
`tablibrary service stop`: Windows cannot replace a program that is running. If
the command says the program is still in use, close AI apps connected to
TabLibrary.

## Install on macOS

Install the signed macOS app or CLI from the
[latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest)
or use the [NuewLabs Homebrew tap](https://github.com/nuewlabs/homebrew-tap).

### App

Download the signed `TabLibrary-<version>.dmg` from
[the latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
Drag TabLibrary to Applications, then open it. The app starts the local service
and opens the dashboard. Install the companion extension from its store listing
when available. No Rust toolchain or Terminal is needed for this path.

### Prebuilt CLI

Homebrew installs the compiled binary:

```sh
brew install nuewlabs/tap/tablibrary
tablibrary service install
tablibrary open
```

For a direct install, download the universal CLI archive and `SHA256SUMS` from
the [latest GitHub release](https://github.com/nuewlabs/tablibrary/releases/latest).
In the download directory, replace `<version>` with the version in the archive
filename and verify its checksum:

```sh
VERSION='<version>'
awk -v file="./tablibrary-${VERSION}-macos-universal.tar.gz" '$2 == file' SHA256SUMS \
  | shasum -a 256 -c -
```

Stop if checksum verification fails. If GitHub CLI is installed, also verify
build provenance before extracting:

```sh
gh attestation verify "tablibrary-${VERSION}-macos-universal.tar.gz" \
  --repo nuewlabs/tablibrary
```

Extract and install the verified binary:

```sh
mkdir "tablibrary-${VERSION}"
tar -xzf "tablibrary-${VERSION}-macos-universal.tar.gz" \
  -C "tablibrary-${VERSION}"
mkdir -p "$HOME/.local/bin"
install -m 755 "tablibrary-${VERSION}/tablibrary" "$HOME/.local/bin/tablibrary"
"$HOME/.local/bin/tablibrary" service install
"$HOME/.local/bin/tablibrary" open
```

Keep the archive's license and third-party notices. Add `~/.local/bin` to your
shell's `PATH` if you want to type `tablibrary` without its full path.

Both install paths use `~/Library/Application Support/TabLibrary/`. Removing
the service or app keeps your library and encrypted vault.

---

## Method 1: Organize with the Copy/Paste Wizard

Use this if you want to paste a prompt into ChatGPT, Claude, Gemini, Copilot, or a local Ollama chat window—no API keys or setup required.

1. Switch to the workspace you want to clean up (single workspace only—switch away from **All workspaces** if active).
2. Open the **workspace menu** (top right) or **TabLibrary ▾** (top left) and click **Organize workspace with AI…**.

### Step 1 — Configure
- **Exact Duplicates Shortcut (No AI needed):** TabLibrary automatically scans for identical URLs and tracking-link variants (`http:` vs `https:`, trailing `/`, `utm_*`, `fbclid`, `gclid`). If any are found, you'll see a banner with **Review exact duplicates now →** so you can clean them up immediately without opening an AI.
- **Choose a Goal:**
  - **Full Workspace Cleanup:** Groups related pages by initiative or project across tools and sites, adds clean tags, and spots near-duplicates. When no initiative is evident, it uses topic or tool-type categories.
  - **Quick Triage:** Focuses *only* on pages sitting in **Needs Review** or **Inbox**, leaving your already-organized categories alone.
  - **Deduplicate & Tag Only:** Keeps every existing category untouched; only adds concise tags and flags duplicates.
  - **Re-group by Project / Topic:** Designs a fresh category structure across the whole workspace when old categories have gotten messy.
- **Simple Controls:**
  - **Prefer existing categories:** Reuses your current category names instead of inventing lots of new ones.
  - **Category granularity:** Choose **Auto**, **Compact (4–7)**, or **Detailed (8–14)**.
  - **Concise lowercase tags (1–3):** Keeps tags short and search-friendly.
  - **Spot AI semantic duplicates:** Lets the AI flag near-duplicates (like the same guide saved from two different URLs).
  - **Flag login, redirect & error pages:** Automatically spots obvious broken or ephemeral tabs (SSO sign-in screens, OAuth redirects, 404/Access Denied errors) so you can clean them out alongside duplicates.
  - **Strip URL query params & hashes:** Stays **on by default** for privacy. *(Expand **Privacy check · Preview sanitized page sent to AI** at the bottom of Step 1 to verify exactly what one page looks like.)*
  - **Group web searches under "Saved Searches":** Leave unchecked to categorize kept search tabs by topic; check it if you prefer all kept web searches grouped together.
  - **Optional focus note (1 line):** Plain-English hint if you want (for example: *“Put Kubernetes and Terraform links under Infrastructure”*). **Remembered automatically per workspace** so you don't need to retype it next time.
- **Large workspaces (> 180 pages):** Automatically split into manageable ~150-page batches with a **Batch to organize** selector.

Click **Continue to AI prompt →** when ready.

### Step 2 — Run in Your AI
1. Click **Copy AI Prompt** *(or **Download .txt** if you prefer a file)*.
2. Paste it into ChatGPT, Claude, Gemini, Copilot, or your local LLM and send.
   - The prompt requests a single JSON plan with `schemaVersion: 1`, `summary`, `updates`, and `removals`. Empty change lists must be `[]`; the reply must not be a rewritten pages array or a category-to-URLs mapping.
3. Copy the AI's reply and click **Paste from clipboard** *(or paste directly into the text box)*.
   - TabLibrary automatically strips markdown fences (like ```` ```json ````) and extra chat text around the JSON.
   - **If the AI made a formatting mistake:** An error box appears with a **Copy fix prompt** button. Click it, paste it back to your AI, and paste the corrected JSON reply.
4. Once the green confirmation line appears (`Ready to review: …`), click **Review changes →**.

### Step 3 — Review & Apply
- Review **Proposed duplicate removals** (`Exact duplicate` or `AI duplicate`, showing which kept page it matches and why) and **Category & tag updates** (showing `Old → New`, **`New category`** badges, and updated `#tags`).
- Uncheck any individual suggestion you want to skip, or use **All** / **None** per section.
- Click **Apply selected changes**.
- A confirmation toast pops up at the bottom with an **Undo** button if you change your mind.

---

## Method 2: Connect Your AI Directly via MCP (`tablibrary mcp`)

If you use **Antigravity**, **Claude Desktop**, **Gemini CLI**, **Claude Code**, or **Cursor**, you can let your assistant read, search, and stage cleanup plans directly—no copying or pasting needed, and no batch size headaches.

### One-Time Setup

1. Run this command in your terminal to print your exact config snippet:
   ```sh
   /Applications/TabLibrary.app/Contents/MacOS/tablibrary mcp --print-config
   ```
   On Windows, use `tablibrary mcp --print-config`. For Homebrew, use `tablibrary mcp --print-config`. For a direct CLI install,
   use `"$HOME/.local/bin/tablibrary" mcp --print-config`. A source checkout can
   use `./apps/tablibrary/target/release/tablibrary mcp --print-config`.
2. Paste that JSON into your AI app's MCP configuration:
   - **Antigravity (global):** `~/.gemini/config/mcp_config.json`
     *(Verify it is connected under **Additional Options (`...`) → MCP Servers**.)*
   - **Claude Desktop (macOS):** `~/Library/Application Support/Claude/claude_desktop_config.json`
   - **Claude Desktop (Windows):** `%APPDATA%\Claude\claude_desktop_config.json`

   It looks like this:
   ```json
   {
     "mcpServers": {
       "tablibrary": {
         "command": "/Applications/TabLibrary.app/Contents/MacOS/tablibrary",
         "args": ["mcp"]
       }
     }
   }
   ```

> **Safe by Default (Staged Review):** With `"args": ["mcp"]`, AI assistants **cannot** overwrite your library directly. Instead, they stage a draft plan that you inspect and approve in the browser UI.

### Example Prompts to Try

Start a fresh chat with your MCP-connected assistant and ask in plain English:

- **Explore & summarize:**
  > *"List my TabLibrary workspaces and summarize what's in my Work workspace."*
- **Find saved links fast (UI search & MCP):**
  > *"Search my TabLibrary for `site:github.com tag:runbook -is:stale` or Kubernetes probes."*
  In the search bar (and via MCP `search_pages` / `/api/ws/<handle>/pages?q=`), you can combine plain words with `#tag` / `tag:` / `t:`, `site:`, `cat:"Needs Review"`, `is:pinned`, `is:review`, `is:dupe`, `is:stale`, and `-` exclusions (such as `-site:google.com`, `-#stale`, or `-tag:stale`).
- **Organize a workspace safely:**
  > *"Organize my Work workspace in TabLibrary and stage the plan for me to review."*

### Reviewing a Staged MCP Plan in the Browser

When your AI finishes staging a plan, it gives you a `reviewUrl` link (`http://localhost:8765/ws/<handle>/plans/<planId>`)—or you can simply open or refresh `/ws/<handle>`:

1. A banner appears at the top of that workspace: **`Staged MCP plan ready (… updates, … removals)`**.
2. Click **Review plan** to open **Step 3 — Review & Apply** right away.
3. Check or uncheck changes as you like and click **Apply selected changes** *(or click **Dismiss** on the banner to discard the draft)*.

### Optional: Allow Direct MCP Writes (`--allow-writes`)

If you trust your assistant to apply changes without the extra browser confirmation click, change `"args"` to `["mcp", "--allow-writes"]`. This unlocks `apply_organization_plan` and `add_page`. Every write still creates a labeled rollback snapshot (`Before MCP organize · <Workspace>`) automatically.

### Optional: Let Agents Sign In (`sign_in_to_page`)

Your assistant can sign in to a saved page using the login linked to it, without ever seeing the username or password. It needs Touch ID or Windows Hello.

1. In the extension, turn on Local Vault, pair this browser, and turn on **Settings → Detect sign-ins** (agent sign-in uses its `https://*/*` access).
2. In the dashboard, open **Vault settings** and check each library agents may sign in to under **Agent sign-in**.
3. Ask your assistant, for example: *"Sign me in to the Acme portal page."*

TabLibrary opens the page in the browser it normally opens in, and asks you to approve with Touch ID or Windows Hello, naming the assistant, page, and login. If the vault is locked and Touch ID / Windows Hello unlock is on, that approval also unlocks it. The extension then fills and submits the form, including username-first forms, and the assistant hears only whether it worked. Each approval covers one sign-in and expires after two minutes.

**Vault settings → Agent sign-in log** lists what agents asked to sign in to in the last 90 days: the assistant, page, login, time, and outcome. It never holds passwords.

### API Tokens and SSH Keys (`tablibrary run`)

Keep API tokens and SSH keys in the vault next to the page where you manage them, such as a provider's token settings page. Open the page's **Logins** tab, click **Add login**, and choose **API token** or **SSH key**. Each card copies the secret (cleared from the clipboard like a password) or a ready-made `tablibrary run` command.

`tablibrary run` gives secrets to one command without writing them to your shell history or environment:

```sh
tablibrary run --env GITHUB_TOKEN="GitHub CI" -- gh repo list
tablibrary run --file KEY="Deploy key" -- sh -c 'ssh -i "$KEY" deploy@host'
```

- `--env NAME=<entry>` sets `NAME` to a token. `--file NAME=<entry>` writes the secret to a file only you can read and sets `NAME` to its path; the file is deleted when the command exits.
- `<entry>` is an entry's ID or its label, ignoring case.
- Every run asks you to approve with Touch ID or Windows Hello, naming the variables and the program. The approval also unlocks the vault, so turn on Touch ID / Windows Hello unlock in **Vault settings** first; without it, `run` fails.
- `run` exits with the command's exit code.

Developer secrets never reach the browser extension, autofill, agents, the password health report, or CSV exports.

---

## Import Logins from KeePass and Other Managers

Press **Ctrl+>** (**⌘>** on macOS), choose **Import logins from CSV…**, and pick a CSV export. The preview shows what will happen to each login before anything is saved. For KeePass 2.x, export with **File → Export… → KeePass CSV (1.x)**.

**Logins without a website still import**, with their title, user name, password, and notes. They do not autofill, and the browser extension does not show them. Find them under **Logins without a page…** in the commands popup, where you can copy them, add a website, or link them to a page.

[Import logins](../../site/import-logins.md) has the full steps and a way to check the result.

---

## How Smart Categorization Works

Both the Copy/Paste prompt and the MCP server share the same organization rules:

1. **Grouped by tool type, not brand:**
   Equivalent services share one clean category instead of creating separate vendor folders:
   - *Gmail*, *Outlook*, *Fastmail*, *Proton Mail* → **`Email`**
   - *Zoom*, *Google Meet*, *Microsoft Teams* → **`Meetings`**
   - *Slack*, *Discord* → **`Messaging`**
2. **Same-platform clusters stay together:**
   When you have 3+ tabs from the same platform (like *Jira*, *Confluence*, *GitHub*, or *Linear*), TabLibrary surfaces that cluster to the AI so related links stay grouped coherently instead of scattering.
3. **Search-engine exception (Google, Bing, DuckDuckGo, Perplexity):**
   Search pages are **never** grouped into a generic `"Google"` category just because they share `google.com`. By default, each kept search tab is placed in a category matching **what you searched for** (or under **`Saved Searches`** if you opt in).
4. **High-signal tags & category hygiene:**
   Tags avoid repeating the category name and focus instead on *what* the page is (`docs`, `runbook`, `dashboard`, `ticket`, `tool`) or project/tech facets. Original Chrome tab groups, the **Pinned** category, and existing category sizes are passed as hints so your established structure stays clean without creating vague `"Misc"` / `"Other"` buckets.
5. **Junk vs. `stale` cleanup:**
   Obvious dead tabs (login prompts, OAuth redirects, 404 pages) are proposed for removal under **`AI cleanup`**, while older read-later pages are kept and tagged `#stale` so you can find them with `tag:stale`.

---

## Safety Net: Snapshots, Undo, Download & Delete

Before every edit, import, AI cleanup, or snapshot restore, TabLibrary automatically saves a full snapshot of your library (up to **100** snapshots).

Open **TabLibrary ▾ → Snapshots & history…** anytime to:

- **Save snapshot now:** Create a named checkpoint (for example, *“Before Q4 cleanup”*) before making big changes.
- **Restore:** Revert your entire library back to that snapshot. *(Restoring also snapshots your current state first labeled `Before restoring snapshot #<id>`, with an **Undo** toast—so even a restore is reversible!)*
- **Download:** Export any historical snapshot as a portable `.json` file.
- **Delete:** Click **Delete**, then **Confirm** within 3 seconds to permanently remove an older snapshot you no longer need.

---

## Quick Troubleshooting

- **Updated the app, but don't see new features in the browser?**
  Restart the background service so it loads the new build, then refresh your browser tab:
  ```sh
  tablibrary service restart
  ```
- **MCP tools don't show up in Antigravity / Claude Desktop?**
  Make sure you saved `~/.gemini/config/mcp_config.json` (or `claude_desktop_config.json`) with the full path from `tablibrary mcp --print-config`, then open a new conversation or reload MCP servers in settings.
- **Pasted AI reply says JSON is invalid?**
  Click **Copy fix prompt**, send it back to your AI chat, and paste the fixed JSON response.
