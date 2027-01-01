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

The app sends a later question about which language and database to use for the Atlas backend to `POST /v1/context/retrieve`. With `applicationId`, the default `exact` mode searches the user's memories in that application. `combined` adds the same user's user-level scope. Omitting `applicationId` selects only the user-level scope in either mode.

```mermaid
flowchart TD
  accTitle: Retrieve context for a question
  accDescr: Structured search always runs. When the query embedding succeeds, vector matches join the word matches. The engine expands and filters matches, checks conflicts and confidence, then ranks and limits the context. If embedding fails, the response includes a warning.
  Request["Question and scope"] --> Scope["Select scopes"]
  Scope --> Structured["Find word matches"]
  Scope --> Embed{"Query embedding<br/>available?"}
  Embed -->|Yes| Semantic["Find vector matches"]
  Embed -->|No| Fallback["Add semantic<br/>search warning"]
  Structured --> Expand["Merge matches and add<br/>comparable claims"]
  Semantic --> Expand
  Expand --> Filter["Filter candidates"]
  Filter --> Conflicts["Identify unresolved conflicts"]
  Conflicts --> Eligibility["Check confidence and<br/>set conflict warning"]
  Eligibility --> Rank["Rank and limit<br/>eligible memories"]
  Rank --> Package["Return context and warnings"]
  Fallback -.-> Package
```

1. **Find matches.** Structured search measures what fraction of the distinct query words appear in a memory's content, topic, category, or claim fields, after removing common words. Any word overlap or a vector cosine similarity of at least `0.20` qualifies as a match. If query embedding fails, structured search continues and the response includes `SEMANTIC_SEARCH_UNAVAILABLE`.
2. **Expand matches.** Bring in comparable memories with the same relationship and qualifiers, as well as saved conflict partners. This can surface a JavaScript requirement that missed both searches when the matches include a TypeScript requirement for the same backend.
3. **Filter candidates.** Keep active, currently valid, unsuppressed memories. Apply `filters.categories` if supplied, and remove inferred memories when `filters.includeInferred` is `false`.
4. **Check conflicts and confidence.** Check saved conflicts among the remaining candidates. In `combined` mode, also check for direct contradictions between the two scopes. The default confidence cutoff is `0.80`, which `filters.minConfidence` can override. If either member of a conflict meets the cutoff, add one `UNRESOLVED_MEMORY_CONFLICT` warning to the response. Both sides are withheld by default. With `filters.includeConflicts` set to `true`, members that meet the cutoff can appear and the warning still applies.
5. **Rank and limit.** Add the word overlap score and any positive cosine similarity to get relevance. Break ties by freshness (`observedAt`), confidence, evidence authority, importance, then memory ID. Apply `limits.maxMemories` after ranking and after warnings are determined. The default limit is 10.

Suppose two candidates for the Atlas backend require different languages. The explicit TypeScript requirement has confidence `0.96` and the inferred JavaScript requirement has confidence `0.55`. The engine finds the conflict before applying the `0.80` cutoff. Default retrieval withholds both and warns because the TypeScript requirement meets the cutoff. Set `filters.includeInferred` to `false` and the JavaScript requirement drops out before conflict evaluation. The TypeScript requirement can then appear without a conflict warning.

The context package includes ranked `context` items and `warnings`. The Atlas app turns the items' `content` into bullet text for its answer model. [Retrieval contract](../user_context_engine_prd.md#appendix-b-retrieval-contract) · [Retrieval implementation](../src/retrieval.js)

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
