# InboxPie Desktop — Architecture Reference

> **Current state (Dec 2026):** InboxPie reads mail over **IMAP only**, and AgentChat has **no index**. The vector
> index (LanceDB, embeddings, reranker), the Virtual Box, tags and the categoriser were removed, and so were the Apple
> Mail and Thunderbird providers. Questions search all mail of the account: subject/sender/domain in SQLite FTS5, body
> text on the mail server (Gmail `X-GM-RAW`, IMAP `SEARCH BODY`) and in bodies already read, through the model-driven
> search loop in `src/main/agent/deep-aggregate/find-all.ts`. Sections below that describe the removed pieces are history.

> Keep this file up to date whenever a new module, interface, provider, IPC action, or DB table is added.

---

## 1. Overview

InboxPie Desktop is a privacy-first macOS Electron app that scans local mail clients
(Apple Mail, Thunderbird), stores metadata in local SQLite and vector databases, and
provides a SmartSearch AI interface — all without any data leaving the device.

**Three Electron processes collaborate:**

| Process | Runtime | Role |
|---------|---------|------|
| Main | Node.js | File I/O, SQLite, IPC routing, background jobs |
| Preload | Sandboxed Node | Bridge; exposes typed APIs to renderer |
| Renderer | Browser (no Node) | All UI — vanilla JS, no framework |

---

## 2. C4 Level 1 — System Context

```mermaid
C4Context
  title InboxPie Desktop — System Context

  Person(user, "User", "Mac user wanting inbox analytics")

  System(inboxpie, "InboxPie Desktop", "Electron app — local-only inbox analysis, search, AI chat")

  System_Ext(appleMail, "Apple Mail", "Envelope Index SQLite + .emlx files")
  System_Ext(thunderbird, "Thunderbird", "mbox files + profiles.ini + prefs.js")
  System_Ext(ollama, "Ollama (local)", "LLM inference at localhost:11434")
  System_Ext(cloudLLM, "Cloud LLM (BYOK)", "OpenAI / Anthropic / Google APIs")
  System_Ext(hfHub, "Hugging Face Hub", "One-time download of bge-base-en-v1.5 ONNX model")

  Rel(user, inboxpie, "Uses")
  Rel(inboxpie, appleMail, "Reads metadata (read-only, FDA required)")
  Rel(inboxpie, thunderbird, "Reads mbox files (read-only)")
  Rel(inboxpie, ollama, "SmartSearch queries")
  Rel(inboxpie, cloudLLM, "SmartSearch queries (BYOK)")
  Rel(inboxpie, hfHub, "Downloads embedding model once")
```

---

## 3. C4 Level 2 — Containers

```mermaid
C4Container
  title InboxPie Desktop — Electron Process Containers

  Person(user, "User")

  Container_Boundary(electron, "Electron App") {
    Container(main, "Main Process", "Node.js / TypeScript", "IPC handlers, mail scanning, DB, embedding worker, AI agent")
    Container(preload, "Preload Script", "TypeScript (contextBridge)", "Sandboxed bridge: exposes window.browser.runtime + window.inboxpie")
    Container(renderer, "Renderer Process", "Vanilla JS + HTML", "Shell wizard, Dashboard UI, Intelligence panel")
  }

  ContainerDb(sqliteDb, "inboxpie.db", "SQLite (node:sqlite)", "Mailboxes, folders, mails, preferences, audit logs")
  ContainerDb(lanceDb, "lancedb/", "LanceDB (on-disk)", "768-dim embedding vectors for semantic search")
  ContainerDb(modelCache, "~/.inboxpie/models/", "ONNX files", "bge-base-en-v1.5 embedding model (~110 MB)")

  Rel(user, renderer, "Interacts with")
  Rel(renderer, preload, "Calls window.inboxpie.* / window.browser.runtime.*")
  Rel(preload, main, "ipcRenderer.invoke('inboxpie:rpc')")
  Rel(main, preload, "webContents.send('inboxpie:event')")
  Rel(main, sqliteDb, "Read/write")
  Rel(main, lanceDb, "Read/write vectors")
  Rel(main, modelCache, "Load ONNX model into worker_thread")
```

---

## 4. C4 Level 3 — Main Process Components

```mermaid
C4Component
  title Main Process — Components

  Component(entrypoint, "index.ts", "Electron entry", "Creates BrowserWindow, registers IPC, prewarms embedding model")

  Component_Boundary(ipc, "IPC Layer") {
    Component(handlers, "ipc/handlers.ts", "ipcMain", "Routes all RPC actions; owns index job queue and scan-DB writer")
  }

  Component_Boundary(mail, "Mail Layer") {
    Component(registry, "mail/index.ts", "MailProviderRegistry", "In-memory registry; tracks active provider")
    Component(providerIface, "mail/provider.ts", "MailProvider interface", "Contract: getAccounts, getFolders, fetchMessages, delete, move, open")
    Component(appleMail, "mail/apple-mail.ts", "AppleMailProvider", "Reads Envelope Index (SQLite) + .emlx files; FDA-gated")
    Component(thunderbird, "mail/thunderbird.ts", "ThunderbirdProvider", "Parses profiles.ini, prefs.js; streams mbox files in 256 KB chunks")
    Component(emailParser, "mail/email-parser.ts", "MIME utilities", "extractBodyPreview: headers + text/plain only, skips attachments")
  }

  Component_Boundary(db, "Database Layer") {
    Component(inboxpieDb, "db/inboxpie-db.ts", "InboxPieDB (node:sqlite)", "Mailboxes, folders, mails, preferences, audit tables")
    Component(lanceStore, "db/lance-store.ts", "LanceStore (LanceDB)", "Vector upsert, hybrid search, folder stats")
    Component(enrichment, "db/enrichment.ts", "EnrichmentDB", "Sender/domain graph for Knowledge Map")
  }

  Component_Boundary(agent, "AI / Embedding Layer") {
    Component(embeddings, "agent/embeddings.ts", "Embedding bridge", "Delegates ONNX inference to worker_thread; never blocks main event loop")
    Component(embWorker, "agent/embedding-worker.ts", "worker_thread", "Runs bge-base-en-v1.5 via Transformers.js ONNX runtime")
    Component(indexer, "agent/indexer.ts", "buildVectorIndex", "Converts MessageRecords to text, batches embeddings (BATCH_SIZE=4), upserts LanceDB")
    Component(nlpAgent, "agent/nlp-agent.ts", "NLP Agent", "checkOllama, shared types, cloud provider check")
    Component(langgraph, "agent/langgraph-agent.ts", "LangGraph ReAct", "Tool-calling agent: SQL→inboxpie.db, vector search→LanceDB, HTML widget generation")
    Component(scope, "agent/scope.ts", "Tag scope", "Resolves @tags to a Virtual Box mail-id set (+ how many are indexed); scope prompt notes; empty-scope answers")
    Component(relevance, "agent/deep-aggregate/relevance.ts", "Pool matcher", "With no tag selected, drops recalled emails that are clearly unrelated to the question (sender|subject|date lines); failure → whole pool")
    Component(llmJson, "agent/llm-json.ts", "Structured-output helper", "askStructured: withStructuredOutput → one plain-JSON retry with hardened parsing; shared by the categoriser and the matcher")
    Component(categoriser, "agent/categoriser.ts", "Categoriser", "Phase 2 of indexing: one category per email (fixed list + General) from sender/subject/600 chars → the auto tag")
    Component(extract, "agent/extract/", "Field extractor", "Counting questions: a model writes a regex from ≤300-char snippets, code runs it on every email, values cached in mail_fields")
    Component(agentStore, "agent/agent-store.ts", "Agent Hub store", "Built-in + custom AgentChat personas; slug assignment, validation, persona prompt block")
    Component(widgetRenderer, "agent/widget-renderer.ts", "Widget renderer", "Server-side template rendering for agent responses")
  }

  Rel(entrypoint, handlers, "registerIpcHandlers()")
  Rel(entrypoint, embeddings, "prewarmEmbeddingModel()")
  Rel(handlers, registry, "mailProviders.getActive()")
  Rel(registry, appleMail, "AppleMailProvider instance")
  Rel(registry, thunderbird, "ThunderbirdProvider instance")
  Rel(appleMail, emailParser, "extractBodyPreview() when includeBody=true")
  Rel(thunderbird, emailParser, "extractBodyPreview() when includeBody=true")
  Rel(handlers, inboxpieDb, "populateScanDB, preferences, audit")
  Rel(handlers, lanceStore, "vector stats, search, delete")
  Rel(handlers, indexer, "buildVectorIndex()")
  Rel(handlers, langgraph, "runAgentQuery()")
  Rel(indexer, embeddings, "embedBatch(texts)")
  Rel(indexer, lanceStore, "upsert vectors")
  Rel(langgraph, inboxpieDb, "mail and graph lookups")
  Rel(langgraph, lanceStore, "semantic search")
  Rel(embeddings, embWorker, "worker_threads message passing")
```

---

## 5. C4 Level 3 — Renderer Components

```mermaid
C4Component
  title Renderer Process — Components

  Component(html, "index.html", "HTML shell", "Single page; loads all JS non-module scripts")

  Component(shell, "public/shell.js", "Setup wizard", "Provider selection → account step → folder step → triggers scan")
  Component(dashboard, "public/dashboard.js", "Dashboard UI", "PieView, sender/domain/size/timeline charts (d3.js), bulk actions")
  Component(intelligence, "public/intelligence.js", "Intelligence panel", "SmartSearch chat (with /agent + /model picker), Knowledge Map, cluster view, settings")
  Component(agents, "public/agents.js", "Agent Hub", "30/70 persona list + Markdown instructions editor; window.renderAgents")

  Component(preloadBridge, "Preload (window.*)", "Exposed APIs", "window.browser.runtime + window.inboxpie.*")

  Rel(html, shell, "loads")
  Rel(html, dashboard, "loads")
  Rel(html, intelligence, "loads")
  Rel(shell, preloadBridge, "window.inboxpie.getProviders/setActiveProvider/getAccountsForProvider/getFoldersForAccount/setScanOverride")
  Rel(dashboard, preloadBridge, "window.browser.runtime.sendMessage (Thunderbird shim)")
  Rel(intelligence, preloadBridge, "window.inboxpie.invoke")
```

---

## 6. Key Class / Interface Map

### 6.1 MailProvider Interface (`mail/provider.ts`)

```
MailProvider (interface)
├── id: string                     — unique provider key ("apple-mail" | "thunderbird")
├── name: string                   — display name
│
├── Discovery
│   ├── getAccounts(): Promise<MailAccount[]>
│   └── getFolders(accountId?): Promise<FolderInfo[]>
│
├── Scan
│   └── fetchMessages(options, onProgress?): Promise<FetchMailResult>
│
└── Actions (return success:false when unimplemented)
    ├── deleteMessages(ids)
    ├── moveMessagesToFolder(ids, accountId, folderPath, onProgress?)
    └── openMessage(id)

MailProviderRegistry (interface)
├── list(): ReadonlyArray<{id, name}>
├── get(id): MailProvider | undefined
├── getActive(): MailProvider
└── setActive(id): void
```

### 6.2 AppleMailProvider (`mail/apple-mail.ts`)

```
AppleMailProvider implements MailProvider
│
├── getAccounts()
│   └── reads Envelope Index → ZACCOUNT / ZACCOUNTPROPERTY tables
│       falls back to plist parsing for UUID→name mapping
│
├── getFolders(accountId?)
│   ├── queries mailboxes table in Envelope Index
│   └── merges with inboxpieDb scan/index stats
│
└── fetchMessages(options)
    ├── primary: scanEnvelopeIndexMessages()
    │   └── SELECT … CAST(date_sent AS REAL) … FROM messages JOIN subjects JOIN addresses JOIN mailboxes
    │       throws FDA_ERROR on EPERM/EACCES
    └── fallback: .emlx file scanning (when Envelope Index unavailable)

Key helpers:
  openEnvelopeIndex(path)   — copies DB to temp file, opens with DatabaseSync
  parseMailboxUrl(url)      — extracts UUID + folderPath from imap://... URLs
  unixSecsToDateParts(ts)   — ts → {date, year, month, monthName}
  scanEnvelopeIndexMessages — main query; CAST prevents node:sqlite BigInt overflow
```

### 6.3 ThunderbirdProvider (`mail/thunderbird.ts`)

```
ThunderbirdProvider implements MailProvider
│
├── getAccounts()
│   ├── detectThunderbirdProfile()
│   │   └── reads ~/Library/Thunderbird/profiles.ini
│   │       priority: [InstallXXXX] Default= (Tb 78+) → [ProfileN] Default=1 → first with prefs.js
│   └── parsePrefsJs(profileDir)
│       └── extracts mail.account.* / mail.server.* keys → TbAccountInfo[]
│
├── getFolders(accountId?)
│   ├── walks mbox directory tree for each account's mail directory
│   │   (files with no extension and no .msf suffix are mbox folders)
│   │   (FolderName.sbd/ subdirectories = subfolder containers)
│   └── countMboxMessages(path)
│       ├── skips files > 256 MB → returns undefined (shows "—")
│       └── reads in 64 KB chunks, counts "\nFrom " separators
│
└── fetchMessages(options)
    └── scanMboxFile(path, folderName, accountId, includeBody)
        ├── streams in 256 KB chunks via fs.createReadStream
        ├── splits on "\nFrom " with 5-byte cross-chunk overlap
        ├── when includeBody=false: buffers headers only (until \n\n), counts body bytes
        └── when includeBody=true: buffers full message for body preview extraction

Key helpers:
  parseMboxMessage(chunk, idx, …, declaredSize?)   — RFC 2822 parse; size=declaredSize when headers-only
  findHeaderBoundary(buf)                          — returns offset after \n\n or \r\n\r\n
  extractBodyPreview(messageBytes)                 — text/plain or text/html only; skips attachments
```

### 6.4 InboxPieDB (`db/inboxpie-db.ts`)

```
InboxPieDB  (singleton: inboxPieDb)
Location: ~/.inboxpie/inboxpie.db

Tables:
  mailboxes     id(TEXT PK), name, source_db_path, apple_id, mail_provider, created_at, updated_at
                id format: "am_<uuid>" (Apple Mail) | "tb_<serverKey>" (Thunderbird)
                apple_id: UUID only for Apple Mail; NULL for Thunderbird
  folders       id(INT PK), mailbox_id(FK), name, indexed, read_mode, updated_at
                UNIQUE(mailbox_id, name)
  mails         id(TEXT PK), mailbox_id(FK), folder_id(FK), sender, domain, size,
                subject, subject_entities(JSON), body_entities(JSON),
                indexed, indexed_meta, indexed_body, created_at, updated_at
  preferences   key(TEXT PK), value, updated_at
  categories    name(TEXT PK), keywords(JSON), icon, builtin, created_at
                + phrases/senders/domains(JSON) — vestigial, nothing reads them (one-way migration)
  mail_tag_exclusions  mail_id(FK→mails, CASCADE), tag(NOCASE), created_at, PK(mail_id, tag)
                A tag the user took OFF an email. Auto tagging skips these, so a removal sticks
                across re-indexing; a later MANUAL add clears the row (an explicit yes wins).
  mails.graph_indexed   categorise progress: todo → inprogress → complete (name is historical)
  mails.graph_ontology  the category the categoriser chose (or 'General') — the mail's auto tag; NULL until categorised
  mail_fields   values read from a mail's text for a question's field (cache)
  mail_passages a mail's body in short passages with their embeddings — snippets are chosen from these by meaning
  agents        id(TEXT PK), slug(UNIQUE), name, description, icon, instructions(Markdown),
                created_at, updated_at   — custom Agent Hub personas only; built-ins live in code
  mail_tags     mail_id(FK→mails, CASCADE), tag(NOCASE), source('manual'|'auto'), created_at
                PK(mail_id, tag) — per-email Virtual Box tags; unique per mail case-insensitively,
                max 12 per mail; 'auto' = applied by Auto-label (Groups classifier, untagged mails only)
  scan_audit    id, mailbox_id, folder_id, status, mail_count, error, started_at, completed_at
  index_audit   id, mailbox_id, folders(JSON), status('inprogress'|'success'|'failed'), indexed_count,
                failed_count, error, details(JSON: what each phase did), retry_of(→ index_audit.id), …
                A run is closed ONCE, after the categorise phase, by summarizeIndexRun (agent/index-run.ts): it is
                'failed' if no email could be categorised / it aborted / crashed, vectors failed for every
                email, or it was cancelled. `error` explains a failure, or notes a partly successful run.

Key methods:
  upsertMailbox(id, name, sourceDbPath?, mailProvider?)
  upsertFolder(mailboxId, name) → folderId
  insertMails(inserts[])       → inserted count (INSERT OR IGNORE)
  getFolderStats()             → per-folder scan+index counts
  getFolderReadModes(folders)  → {folderName: "metadata"|"content"}
  setFolderReadMode(folder, mode)
  markMailsVectorIndexed(ids, mode)
  getPreference(key, default)
  setPreference(key, value)
  startScanAudit / completeScanAudit / failScanAudit
  startIndexAudit / completeIndexAudit / failIndexAudit
  getCategories / upsertCategory / deleteCategory / seedDefaultCategories
  getMailHeaders(ids)          — sender/subject/date in the given order (feeds the pool matcher)
  getAgents / upsertAgent / deleteAgent   (slug written on insert only — stable across renames)
  getVirtualBoxMails()         → mails incl. `tags: [{tag, source}]`
  addMailTags / removeMailTags / getTagsForMails / autoLabelUntagged(classify)
                               (a tag keeps the spelling it was first created with; a manual add
                               upgrades an auto tag; tags survive removal from / re-add to Virtual Box)
  resetAllData()               → wipes mails, folders, mailboxes (not preferences)
```

### 6.5 LanceStore (`db/lance-store.ts`)

```
LanceStore  (singleton: lanceStore)
Location: ~/.inboxpie/lancedb/   table: "emails"

Schema (LanceEmailRecord):
  id, vector(float32[768]), subject, sender_email, sender_name,
  domain, folder, folder_type, date_unix, year, is_read, size, text_indexed
    ^ these 13 are inferred from the first batch, as they always have been
  tags  List<Utf8> — added explicitly, never inferred (see below)

Key methods:
  upsert(records[])             — insert or overwrite by id
  search(queryVec, opts)        — ANN search + optional filters (folder, domain, year range)
  readTags() / reconcileTags()  — read the tags column / make it match SQLite (grouped updates)
  getAllRows()                  — full table scan (for cluster classification)
  getStats()                   → {total: number}
  getFolderStats()             → per-folder counts
  getFolderBreakdown()         → detail breakdown
  deleteByFolders(names[])     → remove all vectors for named folders
  reset()                       — drop and recreate table
```

#### The `tags` column

A denormalised copy of SQLite's `mail_tags`, used **only** as a retrieval pre-filter
(`array_has_any(tags, ['work'])`, backed by `Index.labelList()`). SQLite remains the source of
truth; `db/tag-sync.ts` keeps the copy honest and decides whether it may be used at all.

Values are **lower-cased** (`mail_tags.tag` is `COLLATE NOCASE`, but DataFusion is byte-exact, so
`['Work']` matches nothing) and `[]` when untagged.

**When it is created and filled.** Nothing happens at app startup — there is no migration step. The
column is created the moment something needs it, and filled by the sync that already has to exist:

| moment | what happens |
|---|---|
| index run | `upsertBatch` creates the column if absent (its rows carry `tags`, so it must exist before the write), then `ensureTagsSynced()` runs after Phase 2 and pushes the category tags that phase just assigned |
| a tag-scoped question | `buildAgentScope` → `ensureTagsSynced()`: a fingerprint comparison, and a reconcile only if tags changed since |
| anything reading tags | `hasTagColumn()` creates it on first ask |

The column cannot be filled at index time alone: Phase 1 writes the LanceDB rows and Phase 2 assigns
each mail its category tag, so the tag does not exist yet when the row is created — and tags stay
editable afterwards. That is why `reconcileTags` is structurally required, and why adding the column
to an older index is nearly free once it exists.

`ensureTagsSynced` short-circuits on a stamp of `tagStateFingerprint()` + LanceDB's own `table.version()`.
Both halves are durable, so a launch where nothing changed costs one aggregate query and one integer
read — no scan. The fingerprint digests `mail_tags` **joined to the Virtual Box**, not `mail_tags`
alone: taking a mail out of the box changes which tags the column should hold without touching a tag
row, and a digest that missed that would let the copy drift.

**Inspecting it.** The schema is read from disk, so check it in a separate process rather than trusting
a viewer that opened the table earlier:

```js
const db = await lancedb.connect(process.env.HOME + "/.inboxpie/lancedb");
const t  = await db.openTable("emails");
console.log((await t.schema()).fields.map(f => `${f.name}:${f.type}`));
console.log((await t.listVersions()).slice(-3));   // when the column was added
```

Four library behaviours this design is pinned to, all verified against LanceDB 0.30 — change any of
them and the failures are silent rather than loud:

| | |
|---|---|
| **The column is added in place; there is no rebuild fallback.** | `addColumns` accepts only `{name, valueSql}` here (an Arrow `Field` is rejected), and the SQL must be typed: `make_array()` infers `List<Null>`, which `array_has_any` cannot filter and `labelList` cannot index. `arrow_cast(make_array(), 'List(Utf8)')` pins it. A rebuild is not an option because `renameTable` is unsupported in LanceDB OSS — it would mean drop-then-create, and a crash in that window costs a full re-index. |
| **A fresh table is created WITHOUT the column, then has it added.** | One code path for new and existing indexes, and it avoids the same inference trap: a first batch whose rows all carry `tags: []` would infer `List<Null>`. Declaring the whole schema by hand (which needs `apache-arrow`) would also work, but adds a second source of truth for the 13 columns inference has always got right. |
| **Every row MUST carry `tags`.** | Appending a row that omits a column the table has fails the *whole batch* ("Append with different schema"), and `buildVectorIndex` catches per chunk — so the symptom is a silent "0 indexed, N errors" that reads like an embedding fault. `upsertBatch` defaults the key as a backstop. |
| **Read the column with an explicit `select`.** | List values come back as Arrow `Vector`s, never JS arrays (`Array.isArray` is false — use `Array.from`), and a list read off a *full-row* scan resolves to an empty list even for a populated row. `readTags()` selects `id` and `tags` by name. |

`src/main/db/lance-tags.test.ts` holds each of these as a test against a real LanceDB, so a library
upgrade that changes one fails loudly instead of quietly returning nothing.

### 6.6 Embedding Pipeline (`agent/embeddings.ts` + `agent/embedding-worker.ts`)

```
Main Process                           worker_thread
─────────────────────────────────────  ──────────────────────────────
embeddings.ts                          embedding-worker.ts
│                                      │
├── prewarmEmbeddingModel()            ├── loads Xenova/bge-base-en-v1.5
│   └── spawns worker, waits "ready"  │   via @huggingface/transformers
│                                      │   (ONNX runtime, fully offline)
├── embedBatch(texts[])                │
│   ├── sends {type:"embed", id, texts}│
│   └── returns Promise<number[][]>   ├── on "embed": runs feature-extraction
│       resolved on "result" message  │   sends {type:"result", id, vectors}
│                                      │
└── terminateEmbeddingWorker()        └── on "terminate": worker.terminate()

Model: Xenova/bge-base-en-v1.5  (768-dim, ~110 MB, cached at ~/.inboxpie/models/)
Batch size: 4 texts per call  (prevents OOM; ~200-500ms each)
Sequential: embedBatch called one at a time in indexer (Promise.all was found to OOM)
```

### 6.7 LangGraph Agent (`agent/langgraph-agent.ts`)

```
runAgentQuery(userMessage, history, model, folders, onEvent, mode, signal, provider, apiKey, agent?)
│
├── Agent (persona) — optional AgentDef chosen with `/agent` in AgentChat:
│   ├── ReAct path: buildPersonaBlock(agent) appended to the system prompt
│   ├── Aggregation path: passed to the Summarizer prompt only (tone/focus of answer_text);
│   │   Planner / Recall / Workers are deliberately persona-free so extraction stays deterministic
│   └── Repeat-question cache key includes personaCacheKey(agent) (id + instructions hash)
│
├── Tools available to agent:
│   ├── semantic_search(query, filters) — hybrid vector + keyword search in LanceDB, scoped to the active account
│   ├── aggregate_stats(...)   — counts and sums over indexed metadata
│   └── final_answer(...)      — the answer; may carry widget_html, rendered in a sandboxed iframe
│
├── LLM providers:
│   ├── ollama (default)       — localhost:11434, no key required
│   ├── openai                 — key encrypted with safeStorage
│   ├── anthropic              — key encrypted with safeStorage
│   └── google                 — key encrypted with safeStorage
│
└── Response types:
    text | stat_card | bar_chart | data_table | html_widget
    → widgetRenderer.renderWidget() produces final HTML for stat/bar/table
    → html_widget: model HTML passed through → sandboxed iframe in renderer
```

---

## 7. IPC Surface

### 7.1 Channels

| Channel | Direction | Purpose |
|---------|-----------|---------|
| `inboxpie:rpc` | Renderer → Main | All request/response actions (single handler) |
| `inboxpie:event` | Main → Renderer | Push events: progress, vector index updates, enrichment |
| `inboxpie:openPrivacySettings` | Renderer → Main | Open macOS FDA settings |
| `inboxpie:getProviders` | Renderer → Main | List registered mail providers with detection status |

### 7.2 RPC Actions (inboxpie:rpc)

**Discovery**
- `getAccounts` → `MailAccount[]`
- `listFoldersForScan` → `FolderInfo[]` with DB scan/index status merged
- `listFolders` → flat folder list for SmartSearch folder picker
- `getAccountsForProvider(providerId)` → accounts without changing active provider
- `getFoldersForAccount(providerId, accountId)` → folders without changing active provider

**Provider management**
- `setActiveProvider(providerId)` — persists to preferences table

**Scan**
- `fetchAllMail(options)` → scan + immediately calls `populateScanDB` via setImmediate

**Actions**
- `deleteMessages(ids)` / `moveMessagesToFolder(ids, accountId, folderPath)` / `openMessage(id)`

**Vector index**
- `buildVectorIndex(messages)` — queued, incremental
- `reindexFolders(folders, incremental)` — queued, from Settings
- `pauseIndexing` / `resumeIndexing` / `getIndexingStatus`
- `resetVectorIndex` / `resetAllData`
- `setFolderReadMode(folder, mode)` — "metadata" | "content"
- `deleteFolders(folders)` — removes vectors + DB rows

**SmartSearch**
- `chatQuery(userMessage, history, model, provider, folders, mode, agentId?, tags?)` → `AgentResponse`
  (`tags` limits the chat to Virtual Box mails carrying ANY of those tags — see Tag scope below)
- `cancelChatQuery`

**Virtual Box tags**
- `tagMails({mailIds, add?, remove?})` → `{success, tags: {mailId: [{tag, source}]}}`
  (returns the resulting tags — the DB may reuse an existing spelling or hit the per-mail cap)
- `getVirtualBoxMailIds` → `string[]` — ids currently in Virtual Box (Browse marks these rows "In Virtual Box")
- `getMailBody({mailId})` → `{body_text}` | `{error}` — the reading pane (Browse and Virtual Box). Stored body if any, else read from the provider and **not** stored (only Virtual Box mail keeps bodies). For IMAP only the message's text parts are downloaded (`fetchBody`: structure first, then `text/plain` / `text/html`) — never an attachment. `getVirtualBoxMails` returns `has_body`, not the bodies themselves.
- `retryIndexRun({runId})` → `{ok}` | `{ok:false, reason: not_latest|in_progress|empty}` — only the LATEST run can be retried.
  Emails whose graph state is untrustworthy (left in progress, or "complete" with no graph data) have their partial
  entries removed and are extracted again; healthy emails are untouched. A past "success" that had no graph data is
  reclassified as failed. Emails read with the WRONG body (an old reader bug: 3+ different subjects on one identical
  body) also lose their body, vectors and graph entries and are re-read. Runs incrementally, linked via `retry_of`.

**Reading email bodies** (`mail/apple-mail.ts` `fetchMessageBody`): a message's own file is `<ROWID>.emlx` /
`<ROWID>.partial.emlx` somewhere under its `.mbox` folder — flat (`Messages/`) or nested (`<store>/Data/<n>/<n>/Messages/`).
It is found BY ID via a per-folder file index (built once per folder, rebuilt when stale) and throws a specific reason
when it can't be read ("message file not found — may not be downloaded", "mailbox folder not found", …). The index run
records the most common reason and shows it in the run's Details.
- `getIndexHealth` → `{total, vectorMissing, graphPending, graphEmpty, wrongBody, needsRetry, latestRun}` — drives the
  "N emails need re-indexing" hint on the Indexes page
- `getMailTagCounts` → `[{tag, count}]` (Virtual Box mails only, most used first) — feeds the chat `@` picker
- `renameTag({from, to})` / `deleteTag({tag})` → `{success, mails}` (rename merges into an existing tag; case-only rename respells)
- `autoLabelVirtualBox` → `{success, labeled, untagged}` — labels only mails that have NO tag,
  using the Groups keyword classifier (subject + domain + sender); never overwrites manual work

**Tag scope** (`agent/scope.ts`, `db/lance-store.ts` `IdScope`)
- The renderer sends chosen tag names; the main process resolves them to `AgentScope {tags, ids, key, indexed}`.
- In deep-aggregate, a tag is a DETERMINISTIC filter, not a ranking hint: recall skips search entirely and uses
  `scope.ids` as the pool, the Planner gets `buildPlannerScopeNote` (added only when a tag is active), and the
  relevance matcher is skipped — the user already curated the set.
- Every retrieval path takes the whole `scope` and applies it as a LanceDB **pre-filter** (so top-K is taken inside
  the scope) plus a post-check on returned rows (`withinScope`): `search`, `searchExhaustive`, `searchSubstring`,
  `topSenders`, `topDomains`, `getStats`, `getIndexProfile`.
- The pre-filter is `array_has_any(tags, […])` on the indexed `tags` column when `scope.lanceTags` is set, and an
  `id IN (…)` list otherwise. Both express the same set, so the column is purely an optimisation — it keeps the
  predicate constant-size instead of growing with the tag (a 50,000-mail tag is a ~600 KB SQL string).
  `scope.lanceTags` is set ONLY after `ensureTagsSynced()` (`db/tag-sync.ts`) confirms the column matches SQLite;
  the stamp combines a fingerprint of the tag state with `lanceStore.indexVersion`, so newly indexed rows, deletes
  and resets all force a reconcile. Anything unproven falls back to ids, which is always correct.
- Membership is SQLite-only (`mail_tags` ⨝ `mails.include_for_index='yes'`), so a mail removed from Virtual Box
  drops out of scope immediately even if stale vectors remain.
- Cache: the aggregation cache key includes `scope.key` (tags + membership fingerprint), because tagging never bumps `indexVersion`.
- Indexing stays manual. A scope with nothing indexed answers directly ("press Sync New") with no model call.

**Agent Hub** (AgentChat personas; see `agent/agent-store.ts`) — *held back behind `FEATURES.agents` (`shared/features.ts`, default off): `listAgents` returns `[]`, `saveAgent`/`deleteAgent` are refused, `chatQuery` ignores `agentId`. `getFeatures` → `{agents}` tells the renderer.*
- `listAgents` → `AgentDef[]` (custom newest-first, then built-ins)
- `saveAgent({id?, name, description?, icon?, instructions})` → `{success, agent}` | `{success:false, error}`
  (no `id` = create; built-in ids are rejected; instructions capped at 8,000 chars)
- `deleteAgent(id)` → `{success}` (built-ins can't be deleted)
- `checkOllama` → `{available, models[]}`
- `getSetupStatus` — embedding model download %, FDA check, Python check
- `markAppReady`

**AI settings**
- `getAISettings` (active model, Ollama model, added cloud models with masked keys) / `saveAIModel(id?, provider, model, apiKey?, baseUrl?)`
  / `deleteAIModel` / `setActiveModel(ref)` / `saveOllamaModel` / `testAIModel` — cloud models live in the global `ai_models`
  table, one row per model with its own encrypted key; providers: openai, anthropic, google, openai-compatible (base URL).
  Saving a model probes it (`probeModel`: tiny tool-bound calls with temperature 0 / default / reasoning off …) and stores the
  first parameter set it accepts in `ai_models.options`, so a new model never needs a code change for its parameter quirks

**Intelligence**
- `getSemanticClusters` → keyword-classified counts from LanceDB rows
- `getClusterEmails(label)` → emails for one cluster
- `getFolderStats` / `getIndexingStats` / `getFolderIndexBreakdown`

**Preferences / data**
- `getPreference(key)` / `setPreference(key, value)`
- `getCategories` / `saveCategory` / `deleteCategory`

**Tags are the one labelling vocabulary.** Three overlapping schemes (hand tags, keyword Groups, LLM
`graph_ontology`) disagreed on 70% of classified mail — 359 emails the model called `Work` and the keywords
called `Social`, because `Work` had no job keyword and `Social` had `"linkedin"`. Now:

- **Every indexed email is tagged with its category** (`source='auto'`, `agent/categoriser.ts`), so `@Finance`
  filters work with no hand-tagging. `mails.graph_ontology` stamps which category was chosen.
- **Hand-applied tags** (`source='manual'`) are never touched by indexing.
- **`mail_tag_exclusions`** records a tag the user removed, so re-indexing cannot overrule them.
- `restoreOntologyTags()` is the repair path (mail indexed before tagging existed, or tags cleared);
  the Virtual Box **Auto-label** button calls it. No rules, no model call.

**Categories (Analytics → By Category)** are a separate, user-owned keyword taxonomy that only buckets that
one chart, computed renderer-side in `anClassifyMsg`. Keywords match on **word boundaries with inflections**
(`app` no longer matches *application*; `orders`/`ordered` still match `order`) — the old substring test made
every bucket count quietly wrong. The editor lives inside the By Category view, not as its own nav item.
Categories do **not** route the auto tags; that coupling is what mis-filed the job mail.

**Navigation**: `Analytics` (the chart views, then Browse) and `Intelligence` (Virtual Box → Indexes →
AgentChat, ordered as the workflow). The Ontology and Galaxy (knowledge graph) pages were removed. The `Mailbox` section is gone. Browse is a
full-page view with a list + reading pane, but it selects into the same `selectedIds` as the chart views,
so the floating pill and Review modal (which can also add to Virtual Box) work there too.

**Categorising** (`agent/categoriser.ts`, phase 2 of an index run): for each batch of 20 the model reads sender,
subject and ~600 chars of each email against a fixed list of category names + one-line descriptions (Finance,
Shopping, Travel, Work, Newsletters, Social, Tech, Healthcare, Food, Utilities, Real Estate) and returns
`{category, confidence}`; anything not `high`, or unknown → General. The category becomes the `auto` tag and is
stamped in `mails.graph_ontology`. A failed call leaves the batch pending (Retry picks it up); three failed batches in a
row stop the run. Nothing else is extracted — the knowledge graph, its Galaxy view and the editable ontologies were
removed (they recorded few of the facts mail actually states, and sent 2,000 chars of every email to the model).

### 7.3 Push Events (inboxpie:event)

| action | Emitted by | Payload |
|--------|-----------|---------|
| `progress` | scan | `{count}` |
| `deleteProgress` / `moveProgress` | bulk actions | `{moved, total}` |
| `enrichmentStarted` / `enrichmentDone` | enrichment | counts |
| `embeddingProgress` | prewarm | `{phase, pct, error?}` |
| `vectorIndexStarted` | indexer | `{total}` |
| `vectorIndexProgress` | indexer | `{folder, done, total, indexed, errors}` |
| `vectorIndexComplete` | indexer | LanceDB stats |
| `vectorIndexError` | indexer | `{error}` |
| `indexRunFinished` | Virtual Box / folder index jobs | `{status, error, indexed, failed, runId}` — the run's TRUE outcome, after the graph phase (`vectorIndexComplete` only means phase 1 ended). Drives the result message and a toast; failures are never silent. |
| `agentStep` / `agentToken` / `agentReasoning` | LangGraph | `{type, label, detail?}` + `sessionId`, `accountId` (the page ignores other sessions') |
| `indexAccountChanged` | `setActiveAccount` | `{accountId, ongoing, paused}` — the new active account's real index state |

All `vectorIndex*` / `graphIndex*` / `indexRunFinished` events carry `accountId` and are delivered only while that account is the active one.

---

## 8. App Startup Sequence

```mermaid
sequenceDiagram
  participant OS as macOS
  participant Main as Main Process
  participant Preload as Preload Script
  participant Renderer as Renderer (JS)
  participant Worker as Embedding Worker

  OS->>Main: Launch Electron
  Main->>Main: registerIpcHandlers()
  Note over Main: Close interrupted index runs<br/>Seed default categories<br/>Restore active_mail_provider from prefs
  Main->>Main: createWindow() → BrowserWindow
  Main->>Worker: prewarmEmbeddingModel() → spawn worker_thread
  Worker-->>Main: {type:"ready"} (model loaded)
  Main-->>Renderer: inboxpie:event {action:"embeddingProgress", phase:"ready"}

  Main->>Renderer: loadFile(index.html)
  Renderer->>Preload: contextBridge APIs available
  Renderer->>Renderer: shell.js: check providers → show wizard
  Renderer->>Preload: window.inboxpie.getProviders()
  Preload->>Main: ipcRenderer.invoke("inboxpie:getProviders")
  Main-->>Preload: [{id:"apple-mail",detected:true},{id:"thunderbird",detected:?}]
  Preload-->>Renderer: provider list
  Renderer->>Renderer: show provider buttons
```

---

## 9. Scan → Index Data Flow

```mermaid
sequenceDiagram
  participant UI as Renderer
  participant Pre as Preload
  participant IPC as handlers.ts
  participant Prov as MailProvider
  participant DB as inboxpie.db
  participant Lance as LanceDB
  participant Emb as EmbeddingWorker

  UI->>Pre: setScanOverride({accountId, folderSelections})
  UI->>Pre: browser.runtime.sendMessage({action:"fetchAllMail"})
  Pre->>Pre: intercept → inject folderSelections into options
  Pre->>IPC: ipcRenderer.invoke("inboxpie:rpc", {action:"fetchAllMail", options})
  IPC->>Prov: provider.fetchMessages(options, onProgress)
  Prov-->>IPC: {messages:MessageRecord[], envelopeIndexPath?}
  IPC-->>UI: inboxpie:event {action:"progress", count}
  IPC->>IPC: setImmediate → populateScanDB()
  IPC->>DB: upsertMailbox / upsertFolder / insertMails / audit

  IPC-->>Pre: return FetchMailResult to renderer
  UI->>Pre: browser.runtime.sendMessage({action:"buildVectorIndex", messages})
  Pre->>IPC: invoke "inboxpie:rpc" buildVectorIndex
  IPC->>IPC: indexQueue.enqueue(account) → runFolderIndexJob(account)
  loop per folder (metadata or content mode)
    IPC->>Prov: fetchMessagesForFolders() [if content mode]
    IPC->>Emb: embedBatch(texts, BATCH_SIZE=4)
    Emb-->>IPC: vectors float32[768][]
    IPC->>Lance: lanceStore.upsert(records)
    IPC->>DB: markMailsVectorIndexed(ids, mode)
    IPC-->>UI: inboxpie:event vectorIndexProgress
  end
  IPC-->>UI: inboxpie:event vectorIndexComplete
```

### 9.1 The IMAP sync watermark (`imap_sync_state`)

IMAP syncs incrementally: a folder is only re-fetched from the UID after the last one
stored. That position lives in `imap_sync_state` — one row per (account, folder) with
`uid_validity` and `last_uid`.

**A watermark is a promise: "every message in this folder up to UID N is stored
locally".** Two rules keep that promise honest, and breaking either one makes an
account silently come back with one or two mails instead of its mailbox:

1. **Write the watermark only after the mail is stored.** A scan hands its mail over a
   chunk (2,000 messages) at a time (`onBatch` → `ScanBatchHandler`); the handler stores
   the chunk (`populateScanDB`) and only then moves the watermark
   (`storeBatchThenCommit`, `imap/sync.ts`). So a dropped connection or a cancel loses one
   chunk, not the scan. UIDs are fetched in ascending order, which is what makes a
   watermark written mid-scan true. Written earlier than the mail, an app that quits
   between the two leaves the folder looking synced while it is empty — and every later
   sync skips it. (Folders are scanned best-ranked first — inbox before Gmail's All Mail —
   so when one message sits in two folders the first stored copy is the right one.)
2. **Delete the watermark with the mail it describes.** `resetAccountData`,
   `deleteFolders` and `resetAllData` remove the mail, so they remove the matching
   `imap_sync_state` rows in the same transaction.

The scan also repairs a watermark it cannot back: the server says how many messages
the folder holds, so if the whole *account* holds less than half of the number the
watermark claims, the mail is missing and the folder is refetched from UID 1. It is
"less than half", not "fewer": mail is keyed on the Message-ID, so duplicate copies in
the same folder (Outlook keeps them) collapse into one row and the local count is
legitimately a little below the server's — an exact comparison threw the watermark away
on every sync. The comparison is
against the account's count, never a single folder's — one message can live in several
folders at once (Gmail labels every copy) and the local rows are deduplicated by
message id, so a folder's own row count is legitimately zero while the account holds
thousands.

### 9.2 Resuming without a watermark

A scan that finds no watermark normally starts at UID 1 — the whole mailbox, again.
That is correct but slow (minutes for fifty thousand mails), and it happens whenever
the watermark is lost: a schema migration that cleared `imap_sync_state`, a database
restored from a backup, a bug.

The mail itself carries the answer. Every IMAP row stores an `identifier_id` locator —
`{accountId, folder, uidValidity, uid}` — so the highest UID held for a folder can be
read straight out of the data (`getDerivedImapSyncState`, one pass over the folder's
rows). `reconcileAfterOpen` falls back to that position when the watermark row is
missing, so the scan continues from where the mail actually stops instead of at the
beginning. The generation (`uidValidity`) comes from the same locator, so a folder
the server has since recreated still forces a full rescan.

The stored watermark still wins when it exists — it is the stronger claim, backed by
the scan that wrote it. The derived position is the fallback, not a replacement.

---

## 10. SmartSearch Query Flow

```mermaid
sequenceDiagram
  participant UI as Renderer (intelligence.js)
  participant IPC as handlers.ts
  participant Agent as LangGraph ReAct
  participant SQLite as inboxpie.db
  participant Lance as LanceDB
  participant LLM as Ollama / Cloud LLM

  UI->>IPC: chatQuery {userMessage, history, model, provider, folders}
  IPC->>Agent: runAgentQuery(...)
  Agent->>LLM: system prompt + tools schema
  loop ReAct iterations
    LLM-->>Agent: {tool: "sql_query", input: "SELECT ..."}
    Agent->>SQLite: execute SQL
    SQLite-->>Agent: rows
    LLM-->>Agent: {tool: "vector_search", input: "query text"}
    Agent->>Lance: semantic search
    Lance-->>Agent: results with scores
    LLM-->>Agent: final answer + response_type
  end
  Agent-->>IPC: AgentResponse {intent, response_type, answer_text, rows?, widget_html?}
  IPC->>IPC: renderWidget(response) or pass html_widget through
  IPC-->>UI: {widgetHtml, agentSteps, ...}
  UI->>UI: render in sandboxed iframe (html_widget) or DOM inject (templates)
```

---

## 11. Preload Bridge Pattern

The renderer UI (`dashboard.js`) was originally written for Thunderbird's WebExtension API.
The Preload bridges it to Electron IPC without changing dashboard.js:

```
Renderer calls:               Preload translates to:
─────────────────────────     ──────────────────────────────────────────
window.browser.runtime        browserRuntime object (contextBridge)
  .sendMessage(action)    →   ipcRenderer.invoke("inboxpie:rpc", action)
  .onMessage.addListener  →   ipcRenderer.on("inboxpie:event", listener)

window.inboxpie             direct typed methods:
  .getProviders()         →   ipcRenderer.invoke("inboxpie:getProviders")
  .setActiveProvider(id)  →   ipcRenderer.invoke("inboxpie:rpc", {action:"setActiveProvider"})
  .setScanOverride(opts)  →   stores pendingScanOverride (injected into next fetchAllMail)
  .getAccountsForProvider →   ipcRenderer.invoke("inboxpie:rpc", {action:"getAccountsForProvider"})
  .getFoldersForAccount   →   ipcRenderer.invoke("inboxpie:rpc", {action:"getFoldersForAccount"})
```

**Pending scan override pattern**: `shell.js` calls `setScanOverride({accountId, folderSelections})`
before triggering the scan. The preload holds this in memory and injects it into the very next
`fetchAllMail` call, then clears it. This means `dashboard.js` never needs to know about
the wizard; it just fires `fetchAllMail` as usual.

---

## 12. Mail Provider — Scan Modes

| | Apple Mail | Thunderbird |
|--|-----------|------------|
| **Account source** | Envelope Index ZACCOUNT / plist UUIDs | profiles.ini + prefs.js mail.server.* keys |
| **Folder source** | Envelope Index `mailboxes` table | mbox directory walk |
| **Message scan** | SQLite query on `messages` table | Streaming mbox reader (256 KB chunks) |
| **Body indexing** | .emlx file read | Same mbox stream, full buffer |
| **Metadata only** | Headers in SQLite (no disk read) | Header buffer only (stops after `\n\n`) |
| **Large file handling** | N/A (SQLite handles size) | Streams any file size (even >2GB); counts via 64KB chunks |
| **Account ID format** | `am_<uuid>` | `tb_<serverKey>` (e.g., `tb_server2`) |
| **FDA requirement** | Yes — EPERM/EACCES throws `FDA_ERROR` | No (mbox files readable) |
| **Delete/Move** | Stub (not yet implemented) | Stub (not yet implemented) |

---

## 13. Account ID Scheme

Account IDs are prefixed with the provider to enable multi-provider tracking in a single database:

**Apple Mail**: `am_<uuid>`
- Extracted from Envelope Index mailbox URLs (e.g., `imap://XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX@iCloud.com/Inbox`)
- Stored in SQLite `mailboxes.apple_id` as just the UUID (without prefix)
- Stored in `mailboxes.id` as the full prefixed ID

**Thunderbird**: `tb_<serverKey>`
- Server key from `prefs.js` (e.g., `server1`, `server2`, `server3`)
- No separate UUID field — `mailboxes.apple_id` is NULL
- Stored in `mailboxes.id` as the full prefixed ID (e.g., `tb_server2`)

This prefix scheme ensures that:
- Different mail providers can coexist in the same database without ID collisions
- Provider information is encoded in the ID itself (readable in debugs)
- Messages are unambiguously tagged with their origin provider

---

## 13b. Multi-tenancy: everything is per account

The tenant is the account (`mailboxes.id`; the page's account id is the same value). Rules:

- **Scoped by signature.** A DB or Lance method that reads or changes tenant data takes `mailboxId` as a required
  argument — never bare ids or folder names. `deleteFolders(mailboxId, ids)`, `getMailFields(mailboxId, …)`,
  `getFolderStats(mailboxId)`, `LanceStore.deleteByIds(mailboxId, …)`, and every Lance search throws without a scope.
  A renderer-supplied id list is cut to the account's own mail first (`filterMailIdsToMailbox`; `foreignMailRefusal`
  for delete/move/open).
- **Per-account setup.** Groups (`categories`) and Agent Hub personas (`agents`) carry
  `mailbox_id` (PK includes it; no foreign key, so "reset account" keeps them; removing the account deletes them).
  A new account is seeded with the stock Groups once (`categories_seeded:<id>`). Upgrading copied the old shared set into
  every existing account (`migrateSetupToPerAccount`, backup `inboxpie.db.pre-tenancy`). `index_consent_given` is per
  account — the page keeps using the plain key; `getPreference`/`setPreference` add `:<account>` (`accountPrefKey`).
- **Global by design:** AI provider/model/keys, the embedding and reranker models, the Microsoft token cache, theme and
  privacy mask, IMAP presets.
- **Extracted fields** (`mail_fields`, per account): values read out of a mail's own text for a question's grouping field,
  by a model reading the mail's passages closest to the question (`mail_passages`, removed with their mail). No regex
  extraction (docs/AGENT_ARCHITECTURE.md "Branch"). Removed with the account's data on reset and delete.
- **Chat sessions** (`chat_sessions`, `chat_messages`, per account): one session = one conversation = one LangGraph thread
  (`thread_id` = session id). The saved transcript is the source of truth (the `MemorySaver` is RAM only): a session
  LangGraph no longer remembers is re-seeded from its last 8 turns (`seedForThread`). `chatQuery` takes `{sessionId}`,
  loads history from the DB, saves the turn, and fixes the account when it arrives; abort controllers are per session.
  IPC: `listChatSessions`, `getChatSession`, `renameChatSession`, `deleteChatSession`, `clearChatSessions` — each checks
  the session belongs to the active account. Deleting an account's data deletes its chats.
- **The page** keeps one remembered state per account in memory until the app closes (`public/account-session.js`:
  `_ip.session(accountId)`, `_ip.setActiveAccount`, event `inboxpie:account-changed`): the open chat and its session, Browse
  filters/caches, row selection, the last analytics view. `inboxpiePrepareScan` stashes the leaving account, resets, and
  announces the new one. AgentChat has a collapsible history panel on the right (`ss-history-hidden` in localStorage).

---

## 14. Index Job Queue

One serial queue (`indexQueue`, `agent/index-queue.ts`) so two embedding / LLM loops never run at once —
but **every job belongs to one account** (its mailbox id). Status, pause, cancel and the auto-index block are
per account, and a job indexes the account it was *queued for*, not whichever is active when it finally runs.

```
indexQueue.enqueue(accountId, fn)   — runs jobs one at a time, in order
indexQueue.isBusy(accountId)        — a job of THIS account is queued or running (getIndexingStatus, Retry)
indexQueue.cancel(accountId?)       — stop this account's running job + drop its queued ones; no account = all (quit/reload)
indexQueue.cancelRequested          — checked between BATCH_SIZE batches by the running job; reset as each job starts
autoIndexUnblocked (Set<account>)   — empty on every app start; an account is added only by an explicit index/resume
currentIndexFolders (Map<account>)  — tracked for pause/resume
preferences index_paused:<account>, index_paused_folders:<account>   — the per-account pause state

Job lifecycle:
  indexQueue.enqueue(account, fn)
    → fn() [runFolderIndexJob(account, …)]
      → per folder: fetchMessages (the account's own provider) → embedBatch×N → lanceStore.upsert
    → write index-<timestamp>.json log to userData/logs/

Reading bodies (phase 0 of a Virtual Box build): `fetchContentForEmails` asks the provider for bulk reads
  (`fetchMessageBodies`) — IMAP shares ONE connection per account instead of a login per email (517 Gmail
  mails used to be 517 logins, with the page sitting at 0%). Bodies are saved in batches of 50 as they
  arrive, progress is reported ("Reading email content"), and cancel/pause keeps what was read.
  An incremental run skips mails whose body is already stored; a full rebuild re-reads them all.

Pause:  set index_paused:<account>=yes, save folders, indexQueue.cancel(account)   — other accounts' jobs carry on
Resume: clear that account's pause flags, re-enqueue runFolderIndexJob(account, savedFolders, incremental=true)
```

Index events (`vectorIndex*`, `graphIndex*`, `indexRunFinished`) carry `accountId` and are delivered only
while that account is the active one (`indexEmitter`). Switching account sends `indexAccountChanged`
(`{ongoing, paused}`) so the page takes the new account's real state.

---

## 15. Data Paths on Disk

| Path | Contents |
|------|---------|
| `~/.inboxpie/inboxpie.db` | Main SQLite DB (mailboxes, folders, mails, prefs, audit) |
| `~/.inboxpie/lancedb/` | LanceDB vector index |
| `~/.inboxpie/models/` | ONNX embedding model cache (bge-base-en-v1.5) |
| `~/Library/Application Support/InboxPie/logs/` | Per-index JSON logs |
| `~/Library/Mail/` | Apple Mail data (read-only) — requires FDA |
| `~/Library/Thunderbird/` | Thunderbird profiles + mbox files (read-only) |
| `<system tmp>/` | Temporary copy of Envelope Index (opened via `openEnvelopeIndex`) |

---

## 16. Security Model

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` on the renderer
- Renderer has zero Node.js access — all I/O goes through the contextBridge
- API keys (OpenAI / Anthropic / Google) encrypted with Electron `safeStorage` before writing to SQLite; decrypted only in main process for LLM calls; never returned to renderer
- LLM HTML widgets rendered in sandboxed iframes (no `allow-scripts` for model-authored HTML)
- No telemetry, no network calls except: embedding model download (once), LLM inference (user-initiated), Ollama localhost
- Mail body text is stored only for Virtual Box mail (`mails.body_text`); Browse reads other bodies on demand and does not store them. body_entities (future NER) is extracted in-memory

---

*Last updated: 2026-06-20 — reflects provider-prefixed account IDs (am_uuid, tb_serverKey), apple_id handling, unlimited mbox streaming, BigInt → BigInt handling for timestamps, full app reload on reset.*
