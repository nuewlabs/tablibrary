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
| `tablibrary service install`                    | Install the macOS login service    |
| `tablibrary service status`                     | Check service state                |
| `tablibrary open`                               | Open the local dashboard           |
| `tablibrary extension install --browser chrome` | Stage the unpacked extension       |
| `tablibrary backup`                             | Create a rotated SQLite backup     |
| `tablibrary history`                            | List library history entries       |
| `tablibrary restore <id>`                       | Restore a library history entry    |
| `tablibrary import <path>`                      | Replace library contents from JSON |
| `tablibrary mcp --print-config`                 | Print an MCP client configuration  |
| `tablibrary vault status`                       | Show non-secret vault status       |
| `tablibrary vault backup <path>`                | Export an encrypted vault backup   |
| `tablibrary vault restore <path> --replace`     | Restore a verified vault backup    |

Run `tablibrary --help` or `tablibrary <command> --help` for current options.

## macOS data paths

| Data                                | Default path                                                |
| ----------------------------------- | ----------------------------------------------------------- |
| SQLite library, config, and backups | `~/Library/Application Support/TabLibrary/`                 |
| Encrypted vault                     | `~/Library/Application Support/TabLibrary/tablibrary.vault` |
| Service log                         | `~/Library/Logs/TabLibrary/server.log`                      |
| Staged browser extension            | `~/Library/Application Support/TabLibrary/extension/`       |

Set `TABLIBRARY_HOME` to use a different local data directory.

## Library formats

The library is a local SQLite database. Schema v1 JSON is available for portable
import and export. Page notes are included in those exports; credentials and
secure notes in Local Vault are not.

The stdio MCP server strips URL query strings and fragments by default. Clients
can explicitly request full URLs, which may contain private tokens. See the
[privacy policy]({{ '/privacy/' | relative_url }}) before connecting an AI
provider.
