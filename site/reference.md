---
layout: default
title: CLI and data reference
description: TabLibrary CLI commands, local data paths, and file formats.
permalink: /reference/
---

# CLI and data reference

## Commands

| Command                                         | Purpose                            |
| ----------------------------------------------- | ---------------------------------- |
| `tablibrary serve`                              | Run the local HTTP service         |
| `tablibrary service install`                    | Start TabLibrary when you sign in  |
| `tablibrary service stop`                       | Stop the service before an update  |
| `tablibrary service uninstall`                  | Remove the service, keep your data |
| `tablibrary service status`                     | Check service state                |
| `tablibrary open`                               | Open the local dashboard           |
| `tablibrary extension install --browser chrome` | Stage the unpacked extension       |
| `tablibrary extension update`                   | Refresh the staged extension       |
| `tablibrary backup`                             | Create a rotated SQLite backup     |
| `tablibrary history`                            | List library history entries       |
| `tablibrary restore <id>`                       | Restore a library history entry    |
| `tablibrary import <path>`                      | Replace library contents from JSON |
| `tablibrary mcp --print-config`                 | Print an MCP client configuration  |
| `tablibrary vault status`                       | Show non-secret vault status       |
| `tablibrary vault backup <path>`                | Export an encrypted vault backup   |
| `tablibrary vault restore <path> --replace`     | Restore a verified vault backup    |

Versions newer than 0.3.1 also have
`tablibrary run --env NAME="<entry>" -- <command>`, which gives a secret from the
vault to one command after you approve it.

Run `tablibrary --help` or `tablibrary <command> --help` for current options.

## macOS data paths

| Data                                | Default path                                                |
| ----------------------------------- | ----------------------------------------------------------- |
| SQLite library, config, and backups | `~/Library/Application Support/TabLibrary/`                 |
| Encrypted vault                     | `~/Library/Application Support/TabLibrary/tablibrary.vault` |
| Service log                         | `~/Library/Logs/TabLibrary/server.log`                      |
| Staged browser extension            | `~/Library/Application Support/TabLibrary/extension/`       |

## Windows data paths

| Data                                | Default path                              |
| ----------------------------------- | ----------------------------------------- |
| SQLite library, config, and backups | `%LOCALAPPDATA%\TabLibrary\`             |
| Encrypted vault                     | `%LOCALAPPDATA%\TabLibrary\tablibrary.vault` |
| Service log                         | `%LOCALAPPDATA%\TabLibrary\server.log`   |
| Staged browser extension            | `%LOCALAPPDATA%\TabLibrary\extension\`   |

The service is a Task Scheduler task named `TabLibrary`. Paste a path into the
File Explorer address bar to open it.

Set `TABLIBRARY_HOME` to use a different local data directory.

## Library formats

The library is a local SQLite database. Schema v1 JSON is available for portable
import and export. Page notes are included in those exports; credentials and
secure notes in Local Vault are not.

The stdio MCP server strips URL query strings and fragments by default. Clients
can explicitly request full URLs, which may contain private tokens. See the
[privacy policy]({{ '/privacy/' | relative_url }}) before connecting an AI
provider.
