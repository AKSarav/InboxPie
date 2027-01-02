# Deep search

Normal search finds emails by their words. **Deep search** also finds them by **meaning**: "trip" finds flight and hotel emails that never say "trip".

It works on the mail you choose, where it matters most to you.

## Add mail to Deep search

- On the **Deep search** page, add a **sender** or a **domain**: all their mail, including future mail, is included.
- Add single emails: tick them and choose **Add to Deep search** in Review.

Emails in Deep search show a small **◆ Deep** chip. In Browse, the **In Deep search** filter shows just them.

You don't do anything else: AgentChat's search uses Deep search automatically, and marks emails it found this way as **Found by meaning**.

## What it downloads

Deep search uses small open AI models that run on your computer. They are downloaded once (about 390 MB) from Hugging Face, and only after you add something to Deep search. Your AI key and cloud model are never used for this.

## Turning it off

**Settings → Deep search** has an on/off switch. Turning it off deletes the Deep search data; the list of what you added is kept, so you can turn it back on later.

## Intel Macs

Deep search isn't available on Intel Macs yet. Everything else works.
