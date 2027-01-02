# Connect your mail

InboxPie connects to your mail over **IMAP**, the standard way mail apps read a mailbox. You can add several accounts and switch between them.

For most providers you use an **app password**: a separate password your provider creates just for one app. It is not your normal password, and you can cancel it any time from your provider's security page. InboxPie keeps it encrypted on your computer.

## Gmail

1. Turn on **2-Step Verification** in your [Google Account](https://myaccount.google.com/security) if it is not on already.
2. Open [App passwords](https://myaccount.google.com/apppasswords), create one named "InboxPie" and copy the 16-character password.
3. In InboxPie, pick **Gmail**, enter your address and paste the app password.

> Some Google Workspace (work or school) accounts have app passwords turned off by their admin. Ask your admin, or use a personal account.

## Microsoft: Outlook.com, Hotmail, Live and Microsoft 365

1. Pick **Microsoft** and click **Sign in with Microsoft**.
2. InboxPie shows a short code. Go to **microsoft.com/devicelogin**, enter the code and sign in as usual.
3. Approve access. InboxPie connects on its own.

> Some work or school accounts need an admin to allow new apps. If Microsoft says you need admin approval, ask your IT team.

## iCloud Mail

1. Sign in at [appleid.apple.com](https://appleid.apple.com) → **Sign-In and Security → App-Specific Passwords**.
2. Generate a password and copy it.
3. In InboxPie, pick **iCloud Mail** and use your full iCloud address (including `@icloud.com`).

## Yahoo Mail

Open [Yahoo Account Security](https://login.yahoo.com/account/security) → **Generate app password** → **Other App**, then paste it into InboxPie.

## Fastmail

Open **Settings → Privacy & Security → App Passwords**, create one with **Mail (IMAP)** access, then paste it into InboxPie.

## Proton Mail

Proton needs **Proton Mail Bridge** running on your computer. In Bridge, open your account's **Mailbox configuration** and use the Bridge password shown there.

## Any other provider

Pick **Other / Custom IMAP** and enter your provider's IMAP server and port (almost always port **993** with SSL/TLS). Your provider's help pages list them under "IMAP settings".

## Which folders are synced

InboxPie reads every folder except **Trash, Spam and Drafts**. You can untick folders you don't want; InboxPie remembers that.

**Sent** mail is stored but kept out of the charts and searches. It is used only to tell whether you replied to someone.

## New mail

InboxPie checks for new mail every 5 minutes, and after your computer wakes up. You can change this to every 15 minutes or off in **Settings**. The account you are looking at shows a small popup with a **Sync** button; other accounts sync quietly in the background.

## If a password stops working

If a provider rejects the saved password (for example after you cancelled the app password), InboxPie shows a banner asking you to sign in again. Your stored mail is kept.
