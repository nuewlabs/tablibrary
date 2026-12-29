# Breach Check: Have I Been Pwned on Request

- **ID:** `and.261229.breach-check`
- **Status:** Accepted
- **Date:** 2026-12-29
- **Scope:** `apps/tablibrary`
- **Builds on:**
  [Credential Roadmap](./and.261229.credential-roadmap.md) §3.4

## 1. Summary

Password health can check saved login passwords against Have I Been Pwned's
Pwned Passwords list. It is TabLibrary's first request to a server other than
the person's own computer, so it is off until turned on in Vault settings,
runs only when the person clicks **Check for breaches**, and never sends a
password or a full hash.

## 2. Decision

### 2.1 What is sent

For each distinct SHA-1 prefix among the vault's login passwords, the server
sends one HTTPS request to `https://api.pwnedpasswords.com/range/{prefix}`,
where the prefix is the first five hex characters of the hash. The request
carries `Add-Padding: true`, so every response holds hundreds of decoy
suffixes and its size does not reveal the prefix, and the User-Agent
`TabLibrary-breach-check`. Have I Been Pwned also sees the computer's IP
address, as with any web request.

The rest of each hash is compared on the computer. Hashes and responses stay
in memory for the length of the check; only `{ id, breachCount }` pairs reach
the dashboard, which keeps them until the health dialog closes and drops a
result once its login is edited.

### 2.2 When it runs

- **Setting:** `breachCheck` in `credential-settings.json`, off by default,
  turned on in Vault settings. The row names the service and what is sent.
- **Trigger:** only the **Check for breaches** button in the password health
  dialog. There is no schedule and no background check.
- **Route:** `POST /api/vault/breach-check` needs the vault session token and
  refuses with 403 while the setting is off. Hashes are computed while the
  session is held; the requests run on a blocking thread after the session
  lock is released, four at a time with a 20-second limit, HTTPS only and no
  redirects. If any request fails, the whole check fails rather than
  reporting the remaining passwords as clean.
- **Scope:** login passwords only. SSO logins, secure notes, and developer
  secrets are not checked. Email-address breach monitoring is not offered
  because it sends identifying data.

### 2.3 HTTP client

`ureq` 3 with `rustls`, using rustls's *ring* provider and the bundled
Mozilla root certificates (`webpki-roots`). It is a small blocking client, so
no async HTTP stack joins the build, and it needs no OS TLS library.

The aws-lc-rs provider would add post-quantum key exchange, but it needs a C
toolchain (and NASM on Windows) to build. rustls marks the *ring* provider
deprecated for lacking post-quantum key exchange; that matters little for a
padded, k-anonymous five-character prefix, so the code allows the deprecation
until a pure-Rust post-quantum provider is available.

### 2.4 Licenses

The client brings two licenses not allowed before, now added to `deny.toml`
and `about.toml`:

| License | Crates | Why it is compatible |
| :--- | :--- | :--- |
| ISC | `ring` (with Apache-2.0), `rustls-webpki`, `untrusted` | Permissive, equivalent to MIT. |
| CDLA-Permissive-2.0 | `webpki-roots` (Mozilla's root certificate list) | Permissive data license; requires only that the license text accompany the data, which `THIRD-PARTY-NOTICES.md` does. |

## 3. Consequences

- [PRIVACY.md](../../PRIVACY.md) names the request, what it contains, and
  that Have I Been Pwned's own policy applies.
- "No outbound requests" claims now read "none unless you turn on the breach
  check".
- The release build reaches the network only from this route; tests use a
  fake range source, and one ignored test reaches the live API.

## 4. Sources

- [Have I Been Pwned: Pwned Passwords range API](https://haveibeenpwned.com/API/v3#PwnedPasswords)
- [Pwned Passwords padding](https://www.troyhunt.com/enhancing-pwned-passwords-privacy-with-padding/)
- [rustls crypto providers](https://docs.rs/rustls/latest/rustls/crypto/index.html)
