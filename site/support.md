---
layout: default
title: Troubleshooting and support
description: Find local TabLibrary logs, resolve common service problems, and request help.
permalink: /support/
---

# Troubleshooting and support

## Dashboard does not open

Open `http://localhost:8765/`. If another service is using port 8765, change the
port in TabLibrary's local configuration and in the extension's **Port**
setting, then restart the service.

## Restart or remove the service

```sh
tablibrary service restart
tablibrary service status
tablibrary service logs
tablibrary service uninstall
```

These commands are the same on macOS and Windows. Removing the service does not
delete the library or vault.

## Windows cannot replace or delete tablibrary.exe

TabLibrary is still running. Run `tablibrary service stop`, then update or
delete the program. If the command says the program is still in use, close AI apps
connected to TabLibrary and run it again.

## An imported login does not fill

The login has no website, or its website is not the page you are on. Click
**Logins** above your pages, find the login, and add the address. In 0.4.0, open
**Logins without a page…** from the commands popup instead.
[Import logins]({{ '/import-logins/' | relative_url }}#logins-without-a-website)
has the steps.

## Find local files

| Files                       | macOS                                       | Windows                                 |
| --------------------------- | ------------------------------------------- | --------------------------------------- |
| Library and encrypted vault | `~/Library/Application Support/TabLibrary/` | `%LOCALAPPDATA%\TabLibrary\`           |
| Log                         | `~/Library/Logs/TabLibrary/server.log`      | `%LOCALAPPDATA%\TabLibrary\server.log` |

Do not attach a database, vault, or log containing personal browsing data to a
public issue. For security reports, use the private process in
[`SECURITY.md`](https://github.com/nuewlabs/tablibrary/blob/main/SECURITY.md).

## Contact

For product help or commercial licensing, email
[contact@nuewlabs.com](mailto:contact@nuewlabs.com). Include the TabLibrary
version and the steps needed to reproduce the issue; remove personal URLs,
credentials, and other private data.
