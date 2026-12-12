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

## Restart or remove the macOS service

```sh
tablibrary service restart
tablibrary service status
tablibrary service logs
tablibrary service uninstall
```

Removing the service does not delete the library or vault.

## Find local files

- Library and encrypted vault: `~/Library/Application Support/TabLibrary/`
- Logs: `~/Library/Logs/TabLibrary/server.log`

Do not attach a database, vault, or log containing personal browsing data to a
public issue. For security reports, use the private process in
[`SECURITY.md`](https://github.com/nuewlabs/tablibrary/blob/main/SECURITY.md).

## Contact

For product help or commercial licensing, email
[contact@nuewlabs.com](mailto:contact@nuewlabs.com). Include the TabLibrary
version and the steps needed to reproduce the issue; remove personal URLs,
credentials, and other private data.
