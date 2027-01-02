# Privacy

InboxPie stores your mail on your own computer. There is no InboxPie account, no InboxPie server, no analytics and no tracking.

## Only three things ever leave your computer

1. **Syncing with your mail provider.** InboxPie talks to Gmail, Microsoft, iCloud or your IMAP server to read your mail and to carry out moves you confirm, the same as any mail app.
2. **Short excerpts to the AI model you chose.** When you ask a question with a **cloud** model, it sees at most **300 characters** from each email it needs, never whole emails, never attachments. With a **local** model (Ollama), nothing leaves at all.
3. **A check for updates, once a day.** The app fetches `inboxpie.com/updates.json` to see whether a newer version exists. It sends nothing about you. Turn it off in **Settings → Check for updates**.

Deep search models are downloaded once from Hugging Face when you first use Deep search. After that they run offline.

## What is stored, and where

Everything lives in one folder in your home directory:

- **Mac:** `~/.inboxpie`
- **Windows:** `C:\Users\<you>\.inboxpie`

It holds the list of your emails, their text (no attachments), your chats, your settings and the Deep search data. Passwords and API keys are stored encrypted, protected by your Mac's Keychain or your Windows account.

## Removing your data

- **One account:** Settings → **Reset this account** clears what InboxPie stored for it. Your mail on the server is untouched.
- **Everything:** quit InboxPie and delete the `.inboxpie` folder.

## Check it yourself

InboxPie is open source under the GNU General Public License v3.0 or later. The code is at [github.com/AKSarav/InboxPie](https://github.com/AKSarav/InboxPie).
