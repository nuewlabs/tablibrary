# TabLibrary — AI Organization, MCP & Snapshots User Guide

Organizing dozens or hundreds of saved browser tabs by hand gets tiring fast. TabLibrary gives you **two easy ways** to use your favorite AI assistant (ChatGPT, Claude, Gemini, Copilot, Antigravity, Claude Desktop, or local models like Ollama) to categorize, tag, and clean up your libraries—while keeping your data private and letting you review every change before it touches your library.

| Method | Best For | Setup Needed |
| :--- | :--- | :--- |
| **Connected AI app (MCP)** | Antigravity, Claude Desktop, Claude Code, Gemini CLI, Cursor | One-time setup |
| **Copy and paste** | Any web AI chat (even on locked-down work machines) | None |

### Built-in Privacy & Safety Guarantees
- **No URL query secrets shared:** By default, URL query parameters (`?token=`, `?code=`, etc.) and `#hashes` are stripped before any prompt or MCP tool sends page info to an AI.
- **Original links stay untouched:** AI suggestions can **only** update categories, update tags, or propose duplicate removals—your page titles, URLs, and Chrome tab groups are never altered, and pages in the **Pinned** category are never removed or moved to another category.
- **You review before anything saves:** Every change appears in a grouped, checkable review first.
- **Automatic rollback snapshots:** Every save and restore keeps a snapshot in history, plus an instant **Undo** button right after applying changes.

---

## Install on Windows

TabLibrary runs on 64-bit Windows 10 and 11 without administrator rights.

With winget, once the package is listed:

```powershell
winget install NuewLabs.TabLibrary
```

Open a new terminal, then set it up:

```powershell
tablibrary service install
tablibrary open
```

Then add the browser extension from the
[Chrome Web Store](https://chromewebstore.google.com/detail/tablibrary/ppmheabhkegcboehdbhmcdcjbinklkfo).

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
and opens the dashboard. Add the companion extension from the
[Chrome Web Store](https://chromewebstore.google.com/detail/tablibrary/ppmheabhkegcboehdbhmcdcjbinklkfo).
No Rust toolchain or Terminal is needed for this path.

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

## Organize Your Libraries

Press **Ctrl+>** (**⌘>** on macOS) and choose **Organize…**. It starts with the libraries you have selected, or all of them.

1. **Choose what to organize.** Open **Libraries** to change which ones. Under **Pages**, keep **New pages only** (Inbox and Needs Review) or choose **Everything**. Add a note for the AI if you like. **What gets shared with the AI** shows one of your pages exactly as it is sent.
2. **Without AI:** **Review these now** shows the similar category names and exact duplicates TabLibrary found by itself.
3. **With AI:** Click **Continue with AI**, copy the request, and paste it into your connected AI app. No connected app? Choose **Use copy and paste instead**: copy the pages, paste them into any AI chat, and paste its reply back. Repeat until every page has an answer.

The AI gets about 100 pages at a time, always from one library. You can close the window or restart the computer and carry on later: a run is kept for 30 days, and one is open at a time. If some answers cannot be used, TabLibrary keeps the rest and asks for those pages again.

### Review the Suggestions

A banner appears in every view when the answers are ready.

- **Names:** categories that mean the same, to merge or share.
- **New:** categories you do not have yet. Create each one in its library, create it as a shared category, use an existing one, or skip it.
- **Filing:** moves and tag changes, grouped by category.
- **Cleanup:** exact duplicates, and removals the AI suggests. The AI's suggestions start unchecked.

Open a group to uncheck single pages. A warning shows when a page would open in a different browser profile. Pages with no clear fit, and pages you edited in the meantime, stay as they are.

**Apply** saves everything together, with one **Undo**.

---

## Connect an AI App (MCP)

If you use **Antigravity**, **Claude Desktop**, **Gemini CLI**, **Claude Code**, or **Cursor**, you can let your assistant read, search, and organize directly, with no copying or pasting.

### One-Time Setup

1. Press **Ctrl+>** (**⌘>** on macOS) and choose **Connect an AI app…**.
2. Pick your app and click **Copy setup**. It already has the right path for your computer.
3. Paste it where the steps say. TabLibrary does not change the app's files itself.
4. Quit the app completely and open it again. Closing the window may not be enough: on Windows, Claude Desktop keeps running in the system tray until you right-click its icon and choose **Quit**. The screen in TabLibrary shows when the app has connected.

Prefer a terminal? `tablibrary mcp --print-config` prints the same setup. In a macOS app-only install, the program is `/Applications/TabLibrary.app/Contents/MacOS/tablibrary`.

> **Safe by default:** With `"args": ["mcp"]`, AI assistants **cannot** change your library. They send suggestions that you review and approve in TabLibrary.

### Example Prompts to Try

Start a fresh chat with your MCP-connected assistant and ask in plain English:

- **Explore & summarize:**
  > *"List my TabLibrary workspaces and summarize what's in my Work workspace."*
- **Find saved links fast (UI search & MCP):**
  > *"Search my TabLibrary for `site:github.com tag:runbook -is:stale` or Kubernetes probes."*
  In the search bar (and via MCP `search_pages` / `/api/ws/<handle>/pages?q=`), you can combine plain words with `#tag` / `tag:` / `t:`, `site:`, `cat:"Needs Review"`, `is:pinned`, `is:review`, `is:dupe`, `is:stale`, and `-` exclusions (such as `-site:google.com`, `-#stale`, or `-tag:stale`).
- **Organize a workspace safely:**
  > *"Organize my Work library in TabLibrary."*

### Optional: Allow Direct MCP Writes (`--allow-writes`)

If you trust your assistant to apply changes without the extra browser confirmation click, change `"args"` to `["mcp", "--allow-writes"]`. This unlocks `apply_organization_plan` and `add_page`. It files pages into categories you already have; new categories and removals the AI suggests still wait for your review. Every write creates a labeled restore point (`Before MCP organize · <Workspace>`).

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

**Logins without a website still import**, with their title, user name, password, and notes. They do not autofill, and the browser extension does not show them. Find them in the **Logins** view under **Without a page**, where you can copy them, add a website, or link them to a page.

[Import logins](../../site/import-logins.md) has the full steps and a way to check the result.

---

## Find Any Login

Click **Logins** above your pages to see every login in Local Vault. Unlock the vault first; while it is locked, the view shows nothing about your logins.

- **Search** by name, username, or site in the main search box. What you type here stays out of your browser history.
- **Filter** to logins **Without a page**, or to **API tokens & keys**.
- **Open a login** by clicking its row. It opens in a pane on the right: edit it under **Details**, and see, unlink, or add its pages under **Pages**.
- **Go straight to its pages** with the **2 pages** button.
- **Add login** saves one that does not belong to a page.

Removing a page does not delete its secure note. Find it under **Secure notes without a page**, which appears when you have any, and link it to another page or delete it.

---

## Link Logins to Pages

A linked login shows in the page's **Logins** tab. One login can be linked to several pages, and a page can have several logins.

- **From a page:** open its **Logins** tab. Saved logins for the same site appear under **Saved for this site**; click **Link**. For any other login, click **Link login** and search.
- **From a login:** open the **Logins** view and choose **Without a page**. Logins that match a saved page come first and name it; click the name to link it. For any other page, click the link icon (**Link to page…**).

Click **Undo** to take back a link. To remove one later, click **Unlink from page** on the login's card, then **Confirm unlink**. Unlinking keeps the login in your vault.

Linking does not change which sites a login fills on; the login's **Approved HTTPS login URL** does.

---

## How Smart Categorization Works

Copy and paste and connected AI apps use the same rules. A page goes to its project or initiative first, then to its purpose:

1. **Grouped by tool type, not brand:**
   Equivalent services share one clean category instead of creating separate vendor folders:
   - *Gmail*, *Outlook*, *Fastmail*, *Proton Mail* → **`Email`**
   - *Zoom*, *Google Meet*, *Microsoft Teams* → **`Meetings`**
   - *Slack*, *Discord* → **`Messaging`**
2. **Same-platform clusters stay together:**
   Several pages from one specialized platform (like *Jira*, *Confluence*, *GitHub*, or *Linear*) stay together when no project or purpose fits better.
3. **Search-engine exception (Google, Bing, DuckDuckGo, Perplexity):**
   Search pages are **never** grouped into a generic `"Google"` category just because they share `google.com`. Each one goes to a category matching **what you searched for**.
4. **High-signal tags & category hygiene:**
   Tags avoid repeating the category name and focus instead on *what* the page is (`docs`, `runbook`, `dashboard`, `ticket`, `tool`) or project/tech facets. The AI sees your shared categories and the library's own ones and reuses them; a new category needs at least three pages and your approval.
5. **Junk vs. `stale` cleanup:**
   Obvious dead tabs (login prompts, OAuth redirects, 404 pages) are suggested for removal, unchecked, under **Cleanup**, while older read-later pages are kept and tagged `#stale` so you can find them with `tag:stale`.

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
