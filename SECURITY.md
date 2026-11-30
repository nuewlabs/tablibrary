# Security Policy

## Report a vulnerability

Report privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. Do not open a public issue. Without GitHub
access, email `contact@nuewlabs.com`.

Include:
- the TabLibrary version (`tablibrary --version`) and extension version;
- the macOS version and browser;
- steps to reproduce, and what an attacker gains.

NuewLabs acknowledges reports within 5 business days and shares a fix
timeline after triage. Reporters are credited in the release notes unless
they ask otherwise. NuewLabs offers no monetary rewards for reports.

## Safe harbor

NuewLabs, Inc. will not bring legal action, including claims under
anti-hacking or anti-circumvention laws, against you for good-faith security
research on TabLibrary that follows this policy:
- You test only your own installation and your own data.
- You do not access, change, or delete anyone else's data.
- You report privately and give NuewLabs reasonable time to fix the issue
  before you disclose it.

## Scope

In scope:
- The local service: loopback binding, `Host` and `Origin` checks, the
  `X-Library-Token` write token, and the HTTP API.
- The MCP server and its review-before-write safety.
- The browser extension: accepted message senders, permissions, and the data
  it shares with the dashboard.
- Database, config, and backup file permissions.

Out of scope:
- Attacks that need a process already running as the same macOS user. Such a
  process can read the library file by design.
- What a connected AI app does with data it reads over MCP.
- Social engineering and physical access.

## Supported versions

Only the latest release receives security fixes.
