# Ask your inbox (AgentChat)

AgentChat answers questions about your mail in plain language:

- *"How much did I spend on my credit card each month this year?"*
- *"What products have I ordered most on Instamart?"*
- *"What did David say about the project two weeks ago?"*

It searches your mail on your computer, reads the emails that matter, and answers with charts, tables or a summary, plus the **source emails** it used, so you can check.

## Pick an AI model

AgentChat needs an AI model. Set one up in **Settings**. You can use a model that runs on your own computer, or a cloud model with your own key.

### Local: Ollama (nothing leaves your computer)

1. Install [Ollama](https://ollama.com) and keep it running.
2. Download a model in Terminal, e.g. `ollama pull qwen3:8b`.
3. In **Settings → Local AI**, your installed models are listed. Click **Set as default** on one.

To use a model that isn't in the list (for example an Ollama cloud model like `gpt-oss:120b-cloud`), click **＋ Add model**, type its name and click **Test**. **Save** keeps it only if the model answers.

Small local models answer simple questions well; for counting and summarising across many emails, a larger model or a cloud model works better.

### Cloud: OpenAI, Anthropic, Google, or any OpenAI-compatible API

1. In **Settings → Cloud AI**, click **＋ Add model**.
2. Pick the provider, type the model name, paste your API key. For **OpenAI-compatible** providers (Groq, OpenRouter, Together, …) also enter the base URL.
3. Click **Test**, then **Save**. Save checks that the model answers first.
4. Click **Set as default** to use it for every question.

You pay your provider directly for what you use; InboxPie adds nothing. See [Privacy](/docs/privacy) for exactly what a cloud model sees.

### Default model and switching

The model marked **✓ Default** answers every question. To use another model for one question, type `/` in the chat box and pick it.

## Agents

Type `/` to see the built-in agents. Each is tuned for one kind of question:

| Agent | For |
|---|---|
| `/finance` | spending, bills, subscriptions, refunds |
| `/orders` | orders and deliveries |
| `/travel` | flights, hotels, bookings |
| `/jobs` | job applications and recruiters |
| `/today` | what needs you today |
| `/cleanup` | clutter, grouped for review |
| `/unsubscribe` | lists you no longer read |

To make your own, turn on **Custom agents** in **Settings**, then create them in the **Agent Hub**.

## How answers are checked

- **Source emails**: every answer lists the emails it came from. Click one to open it.
- **Numbers are checked**: every number in an answer is checked against the emails it was counted from. If a number can't be confirmed, InboxPie says so instead of guessing.
- **Follow-ups**: ask "now only for March" and AgentChat reuses the emails it already found.

## Searching email text

InboxPie keeps a copy of your emails' **text** on your computer so AgentChat can search inside them. It downloads in the background after each sync: new mail from real people first, then mailing lists. High-volume automated notifications are skipped; you can still search them by sender and subject. Until the download finishes, AgentChat also searches on your mail server, so you can ask questions straight away.

Your chats are saved per account on your computer. Delete one or all from the list beside the chat.
