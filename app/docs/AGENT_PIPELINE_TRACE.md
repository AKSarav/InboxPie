# Agent Pipeline Trace

> **Current state (Dec 2026):** InboxPie reads mail over **IMAP only**, and AgentChat has **no index**. The vector
> index (LanceDB, embeddings, reranker), the Virtual Box, tags and the categoriser were removed, and so were the Apple
> Mail and Thunderbird providers. Questions search all mail of the account: subject/sender/domain in SQLite FTS5, body
> text on the mail server (Gmail `X-GM-RAW`, IMAP `SEARCH BODY`) and in bodies already read, through the model-driven
> search loop in `src/main/agent/deep-aggregate/find-all.ts`. Sections below that describe the removed pieces are history.

> **Out of date for the Branch stage.** The fast path (graph node counting) and the triplet worker described below were
> replaced by `agent/extract/` — see docs/AGENT_ARCHITECTURE.md "Branch". Planner, Recall, Reduce and Summarizer are unchanged.


Three sequence diagrams tracing InboxPie's deep-aggregate agent end to end, built by
reading the current source directly. Every participant and step is cross-referenced to
an exact file and line — if a reference is wrong, the diagram is wrong; verify against
the source, not this document.

---

## Fig. 1 — Query time: from a typed question to a rendered answer

Every question tries the graph/triplet pipeline first. The Planner itself decides
whether it fits a group-by/count/sum/rank shape (`fits_aggregation`) — there is no
keyword pre-filter. Anything it can't handle, or throws on, falls through to the ReAct
search agent.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant R as Renderer
    participant IPC as handlers.ts
    participant LGA as langgraph-agent.ts
    participant Cache as deepAggregateCache
    participant DA as deep-aggregate/graph.ts
    participant SQL as inboxpie-db.ts (SQLite)
    participant Lance as lance-store.ts (LanceDB)
    participant LLM as LLM
    participant React as ReAct agent

    U->>R: types question, sends
    R->>IPC: chatQuery
    IPC->>LGA: runAppleMailAgent()
    LGA->>Cache: lookup by provider+model+question
    alt cache hit, index unchanged
        Cache-->>LGA: cached AgentResponse
        LGA-->>IPC: cached AgentResponse
    else cache miss
        LGA->>DA: buildDeepAggregateGraph(llm).invoke()

        DA->>DA: plannerNode
        DA->>LLM: PLANNER_PROMPT(graph schema, index profile)
        LLM-->>DA: fits_aggregation, reduce_keys, measure,<br/>keyword, restrict_to_keyword, chart_type

        alt fits_aggregation=false or reduce_keys empty
            DA-->>LGA: throw NotAggregationError
        else fits_aggregation=true
            DA->>DA: recallNode
            alt restrict_to_keyword and keyword set
                DA->>SQL: findMailIdsByLabelWords(words)
                DA->>Lance: searchExhaustive(keyword, AND)
                DA->>DA: mailIds = union of both
            else broad recall
                DA->>Lance: embedText + hybrid search()
                opt keyword set
                    DA->>Lance: searchExhaustive(keyword, OR)
                end
                DA->>DA: mailIds = union of both
            end

            DA->>DA: branchNode
            alt single reduce_key, not DATE, type matches measure
                DA->>SQL: getNodesForMails(mailIds)
                DA->>DA: accumulate(label, regex number)<br/>zero LLM calls
            else cross-type, multi-key, or DATE involved
                loop each batch of 25 mailIds
                    DA->>SQL: getEdgesForMails(batchIds)
                    DA->>LLM: WORKER_PROMPT_FROM_TRIPLETS<br/>bindTools record_data_point
                    LLM-->>DA: tool_calls: mail_id, key, value, confidence
                    DA->>DA: accumulate() unless confidence=low
                end
            end

            DA->>DA: reduceNode — sort by pickValue, top 20
            DA->>LLM: summarizerNode: SUMMARIZER_PROMPT
            LLM-->>DA: answer_text, chart_type
            DA-->>LGA: AgentResponse
            LGA->>Cache: store keyed by indexVersion
        end
    end

    opt pipeline threw for any reason
        LGA->>React: streamEvents — semantic_search,<br/>aggregate_stats, final_answer
        loop up to 25 steps
            React->>LLM: decide next tool call
            alt semantic_search
                React->>Lance: embedText + hybrid search top~150
                React->>Lance: searchExhaustive(keyword or query)
                React->>React: rerank — content on top 15 only
            else aggregate_stats
                React->>Lance: topSenders / topDomains / overview
            else final_answer
                React-->>LGA: intent, response_type, rows
            end
        end
        opt final_answer never called
            LGA->>LGA: use last text reply, or raw rows<br/>with an explicit "couldn't answer" caveat
        end
    end

    LGA-->>IPC: AgentResponse
    IPC-->>R: response + rendered widget HTML
    R-->>U: chart / table / text
```

### Reference — every step above, by file and line

| Step | What happens | Location |
|------|--------------|----------|
| 1–3 | Chat entry point: renderer sends `chatQuery`, IPC resolves provider/model/key and calls the agent | `ipc/handlers.ts:443-471` |
| 4 | Identical-question cache lookup, keyed by provider+model+question text | `langgraph-agent.ts:475-481, 548-554` |
| 5 | Cache invalidated automatically by `lanceStore.indexVersion` — bumped on rescan/reset/delete | `lance-store.ts` (indexVersion), `langgraph-agent.ts:550` |
| 6–8 | Planner call — decides shape and fit; empty `reduce_keys` or `fits_aggregation:false` both raise `NotAggregationError` | `deep-aggregate/graph.ts:106-202` (plannerNode), `:29-34` (error class) |
| 9–13 | Recall — restrict-to-keyword branch unions a graph-label substring match with an AND-operator exhaustive text search | `deep-aggregate/graph.ts:215-245` |
| 14–16 | Recall — broad path: hybrid vector+BM25 search, optionally unioned with an OR-operator exhaustive match | `deep-aggregate/graph.ts:250-287` |
| 17–19 | Branch — fast path: single reduce key, not DATE-typed, reads graph node labels directly, no LLM call at all | `deep-aggregate/graph.ts:320-354` |
| 20–24 | Branch — slow path: batches of 25 mails, one tool-bound LLM call per batch calling `record_data_point` once per genuine mail | `deep-aggregate/graph.ts:357-405`, `tools.ts` (makeRecordDataPointTool) |
| 25 | Reduce — sorts by the measured value (`pickValue`), keeps top 20 groups | `deep-aggregate/graph.ts:417-444` |
| 26–28 | Summarizer — writes prose over the already-settled table; result cached | `deep-aggregate/graph.ts:456-518` |
| 29–36 | ReAct fallback — only entered if the pipeline above threw; tool loop capped at 25 steps | `langgraph-agent.ts:572-799`, RECURSION_LIMIT at `:75` |
| 37 | If the model never calls `final_answer`, the raw tool rows are still shown but explicitly labelled as unprocessed candidates, not a computed answer | `langgraph-agent.ts:822-834` |

---

## Fig. 2 — Index time, Phase 1: building the vector index

Triggered from Settings, not part of any single query. This is the first of two phases
that run back to back — kept as its own diagram rather than combined with Phase 2 below,
since the two touch different data stores and different code paths entirely.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant R as Renderer
    participant IPC as handlers.ts
    participant IDX as indexer.ts
    participant Lance as LanceDB

    U->>R: clicks Index folders
    R->>IPC: startIndex (folders, mode)

    opt full rebuild, not incremental
        IPC->>Lance: deleteByFolders(folderNames)
        IPC->>IPC: reset SQLite flags: indexed_meta, indexed_body, graph_indexed
    end

    loop each selected folder
        IPC->>IDX: buildVectorIndex(messages, mode)
        loop each batch of 4 messages
            IDX->>IDX: embedBatch(texts)
            IDX->>Lance: upsertBatch(records)
        end
        IDX->>IPC: markMailsVectorIndexed(ids)
    end

    IPC-->>R: vectorIndexProgress events
    R-->>U: progress bar
```

### Reference — every step above, by file and line

| Step | What happens | Location |
|------|--------------|----------|
| 1–4 | Full rebuild wipes the affected folders' vectors and resets their SQLite flags, including `graph_indexed` | `ipc/handlers.ts:186-197` |
| 5–9 | Embeds and upserts every unindexed mail in batches of 4; each `upsertBatch` write bumps `lanceStore.indexVersion` | `agent/indexer.ts:80-133`, `ipc/handlers.ts:200-216` |

---

## Fig. 3 — Index time, Phase 2: extracting the knowledge graph

Runs automatically right after Fig. 2 completes, only if AI settings are configured and
mails are still pending — this is what an aggregation query's Recall/Branch steps
(Fig. 1) actually read from later. Two LLM calls per batch: extraction, then
classification of anything the first pass left untyped.

```mermaid
sequenceDiagram
    autonumber
    participant IPC as handlers.ts
    participant GEX as graph-extractor.ts
    participant SQL as SQLite
    participant LLM as LLM

    IPC->>GEX: buildGraphIndexJob(provider, model)
    loop each batch of 10 pending mails
        GEX->>SQL: getPendingGraphMails(10)
        GEX->>LLM: Stage 1 — extract SPO triplets
        LLM-->>GEX: triplet arrays, per mail
        GEX->>GEX: collect labels with no IS_A type
        GEX->>LLM: Stage 2 — classify remaining labels
        LLM-->>GEX: label to type map
        GEX->>SQL: write nodes, edges, mail-to-edge links
        GEX->>SQL: markMailGraphComplete(mailId)
    end
    IPC-->>IPC: graphIndexProgress events
```

### Reference — every step above, by file and line

| Step | What happens | Location |
|------|--------------|----------|
| 1 | Runs automatically after Fig. 2's Phase 1 if AI settings exist and mails are pending | `ipc/handlers.ts:218-230` |
| 2–4 | Stage 1 — extraction prompt now explicitly excludes bare times-of-day from being extracted as date entities at all | `graph-extractor.ts:85-98, 321-421` |
| 5–7 | Stage 2 — classification is the safety net for any entity left untyped by Stage 1; same bare-time exclusion applied there too | `graph-extractor.ts:204-218` |
| 8–9 | Per triplet: both nodes upserted, edge upserted, edge attributed back to the mail it came from | `graph-extractor.ts:263-310` |

---

## Known gaps — true right now, not fixed by this trace

Surfaced while building this diagram against the actual code, not idealized.

- **No "just list the rows" shape.** The whole pipeline is built around group-by +
  measure. A request like "list all transactions" has no real grouping dimension, so
  the Planner is currently forced to invent one (e.g. grouping by a generic `TOPIC`
  label) rather than returning one row per instance. Not addressed in this trace.
- **Existing graph data still has bare-time DATE nodes.** The extraction/classification
  fix only affects mail indexed from now on. Anything already scanned keeps its old
  bare-time entities until re-indexed; the worker-side guard (skip a mail whose only
  date is a bare time) protects query results in the meantime, but doesn't clean the
  graph itself.
- **ReAct fallback still depends on model compliance.** If the model never calls
  `final_answer` and the pipeline had to fall back this far, the result is explicitly
  labelled as unverified rather than silently presented as an answer — but it's still
  not a real answer.
