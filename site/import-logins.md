---
layout: default
title: Import logins from KeePass and other managers
description: Move your logins from KeePass, KeePassXC, a browser, or another password manager into TabLibrary's Local Vault, including logins without a website.
permalink: /import-logins/
---

# Import logins

Move your logins into the encrypted Local Vault from a CSV export.
{: .content-lead}

Import needs version 0.4.0 or later. To update, see
[Get started]({{ '/getting-started/' | relative_url }}#update).
{: .release-note}

TabLibrary reads CSV exports from KeePass, KeePassXC, Chrome, Edge, Firefox,
Apple Passwords, 1Password, Bitwarden, RoboForm, LastPass, Dashlane, NordPass,
and Proton Pass. Other CSV files work when their first row names the columns.

A CSV export is not encrypted. Save it to a folder that does not sync to a
cloud service, and delete it when you finish.

## 1. Export from KeePass

**KeePass 2.x**

1. Open your database and choose **File → Export…**.
2. Select **KeePass CSV (1.x)**, choose where to save the file, and click
   **OK**.

The file holds each entry's title, user name, password, URL, and notes. KeePass
leaves out groups, attachments, custom fields, and one-time code keys.

**KeePassXC**

1. Open your database and choose the CSV export from the **Database** menu.
2. Confirm that you want an unencrypted file, and save it.

This file also holds one-time code keys, which TabLibrary imports. It lists the
columns that it leaves out, such as the group.

## 2. Import the file

1. Open the dashboard with `tablibrary open`.
2. Press **Ctrl+>** (**⌘>** on macOS) and choose **Import logins from CSV…**. It
   is also in **Vault & Logins settings** as **Import logins**.
3. Unlock the vault. The first time, create it with a master passphrase. Nobody
   can recover that passphrase for you.
4. Click **Choose CSV file…** and select the export.
5. Check the list. Each row shows what will happen to that login, and nothing is
   saved yet. Clear the box of any login you do not want.
6. Click **Import**, then delete the CSV file and empty the Recycle Bin or
   Trash.

A login whose website matches a saved page is linked to that page. Notes from
KeePass are kept, encrypted, in the login. They show when you edit it.

Importing the same file again is safe: logins you already have are marked as
saved and skipped, never overwritten.

## Logins without a website

KeePass does not require a URL, so many entries have none. TabLibrary still
imports them, with their title, user name, password, and notes. The preview marks
each one **No website address, so it won't autofill.**

| In your KeePass entry           | What TabLibrary does                                          |
| ------------------------------- | ------------------------------------------------------------- |
| No URL                          | Imports the login. It does not autofill.                      |
| `example.com`, with no `https://` | Reads it as `https://example.com`, so the login can autofill. |
| `http://`, an IP address, or an app link | Imports the login without the address. It does not autofill. |

An `https://` address with an IP address in it is kept. Two entries with the same
title and user name, no website, and different passwords are both imported.

### Find and use them

After the import, click **View … without a page** in the message, or click
**Logins** above your pages and choose **Without a page**. It lists every login
that no saved page shows. Search it by name, user name, or site, and copy the
user name or password from there.

In 0.4.0, open **Logins without a page…** from the commands popup instead
(**Ctrl+>**, or **⌘>** on macOS).

The browser extension does not show these logins, because it matches logins by
website.

### Add the website so a login can fill

1. In that list, click the login. In 0.4.0, click **Edit login**.
2. Enter the sign-in address in **Approved HTTPS login URL**. It must start with
   `https://`.
3. Click **Save changes**.
4. To keep the login with a page you saved, click its link icon (**Link to
   page…**) in the list and choose the page. In 0.4.0, choose it under **Page**
   while you edit the login instead.

The two do different things:

- **Approved HTTPS login URL** lets the extension fill the login on that site.
- **A linked page** shows the login in its **Logins** tab, and moves it out of
  this list. On its own it does not turn on filling.

You do not have to fix every login. One that you only copy, such as a Wi-Fi or
desktop app password, can stay as it is.

## Check the result

1. Compare the number of imported logins with the number of entries you
   exported. The preview also counts the rows it skipped.
2. Copy one or two passwords and compare them with KeePass.
3. For a login with a website, open the site and fill it from the extension.
4. Open **Password health…** from the commands popup to find weak and reused
   passwords.

Keep your KeePass database until you have checked the logins you rely on.
