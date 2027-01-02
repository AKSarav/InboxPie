# Ask questions about your email with local AI

Your inbox knows how much you spent last month, when that parcel is due, and who you still owe a reply. Getting it out means a dozen searches and a spreadsheet, or pasting private email into a chatbot.

There's a third way: ask an AI that runs **on your own computer**, so your mail never leaves it.

## What you can ask

- *"How much did I spend on my credit card each month this year?"*
- *"Which orders haven't been delivered yet?"*
- *"Any interview invites I haven't replied to?"*
- *"What did the landlord say about the deposit?"*

[InboxPie](/) answers with a chart, a table or a short summary, and lists the **source emails** so you can check every answer. Numbers are checked against the emails they came from; if one can't be confirmed, InboxPie says so instead of guessing.

## Set it up (about 10 minutes)

1. **Install InboxPie** for Mac or Windows and connect your mail: Gmail, Outlook, iCloud, Yahoo, Fastmail or any IMAP account. See [Connect your mail](/docs/connect).
2. **Install [Ollama](https://ollama.com)**, the free app that runs AI models on your computer, and keep it running.
3. **Download a model.** In Terminal (Mac) or Command Prompt (Windows): `ollama pull qwen3:8b`.
4. In InboxPie, open **Settings → Local AI** and click **Set as default** on the model.
5. Open the chat and ask.

## How it works

InboxPie keeps a copy of your email text on your computer and searches it locally. It reads only the parts of the emails that matter for your question and gives those to the model. With Ollama, that all happens on your machine: nothing is sent to any AI company.

For meaning-based search ("emails about my car insurance", even when they never say "insurance"), turn on [Deep search](/docs/deep-search) for the senders you care about. It also runs on your computer.

## Local or cloud?

| | Local (Ollama) | Cloud (your own key) |
|---|---|---|
| Privacy | nothing leaves your computer | short excerpts (up to 300 characters each) go to the provider you chose |
| Cost | free | you pay your provider per use |
| Best at | simple questions and lookups | counting and summarising across many emails |
| Needs | a reasonably recent computer | an API key from OpenAI, Anthropic, Google or any OpenAI-compatible service |

You can use both: keep local as the default and pick a cloud model for one question by typing `/` in the chat.

[Download InboxPie](/#download) · [Ask your inbox](/docs/ask) · [Privacy](/docs/privacy)
