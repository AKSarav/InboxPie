# FAQ and troubleshooting

## macOS says InboxPie "is damaged" or "can't be checked"

InboxPie isn't signed with a paid Apple certificate. Open **System Settings → Privacy & Security** and click **Open Anyway**. If macOS says the app **is damaged**, download it again from the [download section](/#download); the file was probably cut short or altered in transit.

## Windows says "Windows protected your PC"

Click **More info → Run anyway**. InboxPie isn't signed with a Windows certificate.

## Is Windows supported?

Yes, as a **preview**. The Windows builds are new and haven't been tested widely. If something doesn't work, please [open an issue](https://github.com/AKSarav/InboxPie/issues/new).

## My password was rejected

For Gmail, iCloud, Yahoo and Fastmail you need an **app password**, not your normal password. See [Connect your mail](/docs/connect). If it worked before and stopped, the app password may have been cancelled: create a new one, and InboxPie's banner will ask for it.

## My work Microsoft 365 account won't connect

Some organisations require an admin to approve new apps. Ask your IT team to allow InboxPie, or use a personal account.

## The first sync is slow

A mailbox with 100,000 emails takes a while the first time. After that only new mail is fetched. You can use InboxPie while the email text downloads in the background.

## "Lost the connection" banner

Your computer went offline or to sleep. InboxPie picks up again by itself when the network is back; nothing is lost.

## AgentChat says no model is set up

Go to **Settings** and set up an AI model, then mark it **Set as default**. See [Ask your inbox](/docs/ask).

## Ollama isn't detected

Make sure Ollama is running (open the Ollama app, or run `ollama serve`) and that you have downloaded a model (`ollama pull qwen3:8b`). Then reopen Settings.

## Does InboxPie read my email?

InboxPie stores your emails' text **on your computer** so you can search it. It is never sent to InboxPie; there is no InboxPie server. A cloud AI model you set up sees at most 300 characters per email it needs. See [Privacy](/docs/privacy).

## Is it free?

Yes, free and open source (GPL-3.0-or-later). You only pay your AI provider if you choose a cloud model.

## How do I report a bug or ask for a feature?

[Open an issue on GitHub](https://github.com/AKSarav/InboxPie/issues/new). Please include your computer (Mac or Windows, Apple Silicon or Intel), the InboxPie version, and what you did before it went wrong.
