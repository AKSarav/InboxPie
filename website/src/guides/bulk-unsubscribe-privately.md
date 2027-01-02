# Bulk unsubscribe without giving an app your inbox

Most "clean your inbox" services work by reading your mail on *their* servers. That's the price of the free service, and it has gone wrong before: in 2017 it was widely reported that the company behind one popular unsubscribe service sold data drawn from its users' emails, such as ride-hailing receipts, to other businesses.

You can get the same result without handing your mailbox to anyone.

## Step 1: Find the lists you never read

This is the hard part. Your inbox doesn't tell you which newsletters you *ignore*: a list you open every week and a list you haven't opened since 2022 look the same.

[InboxPie](/) works it out on your own computer. Its **Subscriptions** view lists every newsletter and mailing list that writes to you: how many emails, how often they arrive, and when the last one came.

![Subscriptions](/screens/subscriptions.png)

Then type `/unsubscribe` in InboxPie's chat. It works out how much of each list you actually open and groups the ones you no longer read, with the numbers behind each suggestion. (The chat needs an AI model; one running on your own computer works.)

## Step 2: Unsubscribe from each one

Newsletters sent by real companies carry an official unsubscribe link, and Gmail and Outlook show it as an **Unsubscribe** button at the top of the email. Open one email from each list and use that button. It's the safest way: in many countries the sender is legally required to honour it.

InboxPie never unsubscribes for you or clicks links in your mail. It finds the lists; you decide.

**Be careful with spam.** Only use unsubscribe links from companies you recognise. On real spam, clicking "unsubscribe" just confirms your address works. Mark it as spam instead.

## Step 3: Clear out the old mail

Unsubscribing stops new mail, but the thousands of old emails stay. In InboxPie, select the senders you just left, click **Review** to check every email, then **Move to Trash**. The change happens on your mail server, so it shows up on your phone too.

## Why this way is private

- InboxPie runs on your Mac or Windows PC and talks straight to your mail provider over IMAP.
- The counting behind Subscriptions uses no AI, and none of your mail is sent anywhere.
- If you use the AI chat, you choose the model: one that runs on your own computer (Ollama), or your own key for a cloud model. See [Privacy](/docs/privacy) for exactly what each sees.
- It's free and [open source](https://github.com/AKSarav/InboxPie), so anyone can check.

[Download InboxPie](/#download) · [Connect your mail](/docs/connect)
