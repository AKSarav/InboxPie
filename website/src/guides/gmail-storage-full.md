# What's filling up my Gmail storage?

Google gives you 15 GB free, and that space is **shared by Gmail, Google Drive and Google Photos**. When it runs out, new email can't arrive. Here is how to find what is using the space, first with Gmail alone, then the faster way.

## Step 1: Check whether Gmail is really the problem

Open [one.google.com/storage](https://one.google.com/storage). It shows how much each of Gmail, Drive and Photos uses. If Drive or Photos is the big one, cleaning email won't help much.

## Step 2: Find big emails with Gmail search

Type these into the Gmail search box:

| Search | Finds |
|---|---|
| `larger:10M` | emails over 10 MB |
| `has:attachment larger:5M` | emails with attachments over 5 MB |
| `larger:5M older_than:2y` | big emails more than two years old |
| `from:someone@example.com larger:1M` | big emails from one sender |

Select what you don't need and delete it. Then empty **Trash** (and **Spam**): deleted mail keeps using space until it leaves the Trash, which Gmail does on its own after 30 days.

**The catch:** Gmail search shows emails one at a time. It can't tell you *which senders* take the most space in total, and that is usually the real answer: one newsletter with 4,000 emails, or years of photo-sharing notifications.

## Step 3: See space by sender at a glance

[InboxPie](/) is a free, open-source app for Mac and Windows that reads your Gmail over IMAP and shows your whole mailbox as a picture:

![By sender](/screens/by-sender.png)

- **By size** lists the biggest emails and the senders that take the most space.
- **By sender** and **By domain** show who sends the most mail and how much of it is still unread.
- **PieView** shows the whole mailbox as a sunburst: year → month → sender. The big slices jump out.

Pick the senders you don't need, click **Review** to see every email that would go, untick anything you want to keep, then **Move to Trash**. The change is made in Gmail itself, so your phone sees it too.

Everything is counted on your computer. Your mail goes only between your computer and Gmail, never to InboxPie.

## Connecting Gmail

InboxPie uses a Gmail **app password** (Gmail needs 2-Step Verification turned on for these). The [Connect your mail](/docs/connect) page walks through it in about a minute.

[Download InboxPie](/#download) · [Getting started](/docs/getting-started)
