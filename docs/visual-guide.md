# How the User Context Engine works

The engine helps an AI application carry relevant facts across conversations. Each memory captures one claim with supporting evidence. The application can request a small set of memories for a question, and a local operator can inspect or change what the engine remembers. [Product goals](../user_context_engine_prd.md#3-vision-goals-and-non-goals) · [Domain terms](../CONTEXT.md#language)

## Capture a memory

The Atlas user says they prefer TypeScript for the backend and use PostgreSQL for the database. The app submits those turns to `POST /v1/events`. The `userId` and `applicationId` together select the user's scope in that application. A user-level scope uses only `userId`. The same route accepts `profileFields` for a profile event.

```mermaid
flowchart TD
  accTitle: Capture a memory
  accDescr: A matching retry replays the committed IDs. A fresh event goes through extraction and validation before a database transaction.
  Event["Validate event"] --> Receipt{"Receipt for key<br/>and scope?"}
  Receipt -->|Same input| Replay["Replay saved IDs"]
  Receipt -->|No receipt| Extract["Extract claims<br/>with OpenAI"]
  Receipt -->|Different input| Reject["Reject key reuse"]
  Extract --> Validate["Validate citations<br/>and dates"]
  Validate --> Embed["Embed claims<br/>when present"]
  Embed --> Commit["Reconcile in exact<br/>scope and commit"]
  Commit --> Result["Return receipt"]
```

A retry with matching input and `Idempotency-Key` in the same scope returns the original event and memory IDs. For message events, the receipt's generated `profileFields` come from the referenced memories that qualify for the current profile, including on replay.

On a fresh event, the engine validates citations and finishes model calls before opening one transaction to reconcile and commit the changes. It saves supporting evidence, such as the excerpt from the user's reply about TypeScript, and discards the raw input when ingestion ends. Direct statements and clear confirmations carry more evidence authority than inferences. [Ingestion workflow](../user_context_engine_prd.md#ingest-and-extract) · [Ingestion implementation](../src/ingestion.js)

## Retrieve context

The app sends a later question about which language and database to use for the Atlas backend to `POST /v1/context/retrieve`. The default `exact` mode searches the requested scope. When `applicationId` is supplied, `combined` adds the same user's user-level scope.

```mermaid
flowchart TD
  accTitle: Retrieve context for a question
  accDescr: The engine searches the selected scopes, expands and filters matches, and checks conflicts and confidence before ranking eligible memories.
  Scope["Select scopes"] -->|Embedding available| Hybrid["Structured and<br/>semantic search"]
  Scope -->|Embedding failed| Fallback["Structured search<br/>Add fallback warning"]
  Hybrid --> Expand["Add comparable<br/>memories"]
  Fallback --> Expand
  Expand --> Filter["Filter candidates"]
  Filter --> Conflicts["Identify unresolved<br/>conflicts"]
  Conflicts --> Eligibility["Check confidence<br/>and set warnings"]
  Eligibility --> Rank["Rank and limit<br/>eligible memories"]
  Rank --> Package["Return context<br/>package"]
```

Expansion can find the other side of a disagreement. The engine checks conflicts among memories that are active, currently valid, unsuppressed, and pass the category and inference filters. It withholds both sides of an unresolved conflict by default. Setting `filters.includeConflicts` to `true` lifts that block. If either side meets the confidence cutoff, the engine emits `UNRESOLVED_MEMORY_CONFLICT` before ranking and limits, with either setting. If query embedding fails, the structured search path adds `SEMANTIC_SEARCH_UNAVAILABLE`. [Retrieval contract](../user_context_engine_prd.md#appendix-b-retrieval-contract) · [Retrieval implementation](../src/retrieval.js)

The context package includes compact `context` text, `memoryIds`, `provenance`, and `warnings`. The Atlas app passes the context text to its answer model to build the recommendation.

## Inspect, update, or forget

Read the saved Atlas preference with `GET /v1/memories/{memoryId}` to inspect its claim, validity, evidence, and prior versions.

```mermaid
flowchart TD
  accTitle: Manage a saved memory
  accDescr: An operator can correct a memory's date, record a stated change in preference, or use a control to exclude or remove data.
  Inspect["Inspect memory"] --> Intent{"What should change?"}
  Intent -->|Wrong date| Correct["Correct validity<br/>New version, same ID"]
  Intent -->|User states a switch| Replace["Ingest replacement<br/>Use effective time"]
  Intent -->|Hide or remove| Manage["Apply a control"]
```

Use `PATCH /v1/memories/{memoryId}` with `validFrom` to fix an incorrect start date. The new version keeps the claim evidence and records the date correction separately. If the user says their Atlas backend preference switches from TypeScript to Go on Monday, submit that statement as a new event in the same scope. The new preference applies from the stated effective time, and the TypeScript memory remains available as history. [Validity correction](adr/0005-preserve-claim-evidence-on-validity-corrections.md) · [Effective-time reconciliation](adr/0006-reconcile-memory-periods-by-effective-time.md)

| Control | Effect |
| --- | --- |
| Suppress with `POST /v1/memories/{memoryId}/suppress` | Exclude the memory from context and profiles for the lifetime of that ID. Keep it available for inspection. |
| Archive with `PATCH /v1/memories/{memoryId}` and `{ "status": "archived" }` | Retire the memory from context and profiles while keeping the record as history. |
| Delete with `DELETE /v1/memories/{memoryId}` | Remove the memory, its evidence, and its versions. |
| Purge with `DELETE /v1/users/{userId}/memories` | Remove the user's engine-owned memory data across all scopes and prevent earlier in-flight ingestion from restoring it. |

See the request details in the [REST API contract](../user_context_engine_prd.md#9-rest-api).

## Try the example

After the quickstart, run `npm run smoke:openai` with `OPENAI_API_KEY` set. The sample prints the event receipt, context package, and answer. The benchmark compares answers with and without retrieved memories to measure their effect on correctness, relevance, and continuity. [Quickstart](../README.md#quickstart) · [Atlas integration example](../examples/integration.js) · [Benchmark instructions](../README.md#tests-and-evaluation)
