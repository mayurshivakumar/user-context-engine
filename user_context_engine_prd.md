# User Context Engine — Product Requirements Document

**Version:** 1.7\
**Date:** December 15, 2026\
**Status:** Proposed for proof of concept (POC)\
**Repository:** `user-context-engine`

## 1. Executive summary

User Context Engine turns user interactions into an evolving, structured profile backed by traceable evidence. The developer-first POC runs on a laptop with a local REST API. It prioritizes a working integration and a small benchmark. Scaling follows the POC.

1. **Ingest memories.** Send conversation turns or profile fields to `POST /v1/events`. The engine extracts durable claims, reconciles them with existing memories, and returns the event and memory IDs after commit.
2. **Retrieve context.** Send a later question to `POST /v1/context/retrieve`. The engine returns ranked memory summaries and warnings. The application uses the context in its own model call.
3. **Summarize a profile.** Request concise statements with citations to current memories in one scope.
4. **Manage memories.** Inspect a memory's evidence, correct it, or suppress, archive, or delete it. A local operator can purge a user's memory across all scopes.

See the [API contract](#9-rest-api) for integration, the [benchmark](#11-evaluation-and-metrics) for quality targets, and the [acceptance criteria](#12-acceptance-criteria) for expected behavior.

## 2. Problem and opportunity

Ad hoc prompt history, vector search, and profile tables leave apps to handle duplicate facts, stale preferences, weak provenance, conflicts, excessive context, and unclear user controls. A shared extraction, memory lifecycle, retrieval, and evaluation pipeline with inspectable memories should improve relevance and continuity while reducing repeated explanations and irrelevant prompt context.

## 3. Vision, goals and non-goals

A self-hostable context layer helps AI applications understand users over time while preserving transparency and user control.

### Goals

- Extract useful facts, preferences, goals, constraints, decisions, and project context. Store them with category, provenance, confidence, timestamps, and lifecycle state.
- Handle duplicates, updates, contradictions, and stale information.
- Retrieve compact, question-specific context with exact scope matching by default and opt-in retrieval across user and application scopes.
- Expose memory inspection and controls through the local REST API, including user-wide purge.
- Measure extraction and retrieval quality, memory freshness, correction rates, and effects on final model answers.

### POC non-goals

Standalone chatbot functionality, foundation-model training, regulated-domain decision-making, a universal knowledge graph, and a complex autonomous agent framework.

## 4. Users and use cases

| Persona | Use |
|---|---|
| AI developer | Add memory without building a pipeline, using the REST API, docs, and local setup. |
| AI product owner | Improve relevance across sessions with context retrieval and benchmark results. |
| End user | Review source evidence and control what is remembered through the integrating application. |

Use cases include continuity across conversations, preference adaptation, project awareness, profile evolution, and correction of stored facts.

## 5. Principles and terminology

- Make memories inspectable, correctable, and deletable, with traceable sources and timestamps.
- Retrieve the smallest useful subset of memories.
- Give direct user statements and clear confirmations higher evidence authority than inferences. Track observation and validity separately, and require clear evidence of a change to supersede a memory.

A **memory** is a normalized durable item. A **profile** is a derived view of current, eligible memories within a scope. An **episodic memory** records a specific event or decision. A **semantic memory** captures a generalized fact or preference. A **context package** contains ranked memory summaries and retrieval warnings for a query.

## 6. Core workflows

### Ingest and extract

1. The application submits a scoped [event](#ingestion-request). The engine validates it and checks for a [committed receipt](#ingestion-idempotency).
2. For a new attempt, extract atomic claims with OpenAI from `messages` or `profileFields`. Send conversation turns together in array order for one extraction based on user evidence. [Validate citations](#ingestion-failures-and-retries) before generating embeddings. Skip embedding generation for an empty extraction.
3. Finish OpenAI calls within the request, outside PostgreSQL transactions. Open one write transaction to [reconcile](#claim-comparison-and-timing) against active and historical memories in the exact scope and merge duplicates. Commit event metadata, memory changes, evidence, conflicts, embeddings, and any idempotency record together.
4. After commit, return the [receipt](#ingestion-response), including eligible generated `profileFields` for message input. [Discard raw input](#source-evidence-and-retention) when ingestion ends.

### Retrieve context

1. Send a user ID and question with optional application ID, mode, filters, and memory limit. See [retrieval options](#retrieval-options).
2. Search the selected scopes and expand matches. Filter candidates, evaluate conflicts and confidence, determine warnings, then rank and limit results. See [Appendix B](#appendix-b-retrieval-contract).
3. Return the ranked `context` array and `warnings` for the application to use in its model request. Use `memoryId` to inspect a memory's evidence when needed.

### Summarize a profile

1. Read the eligible profile and its warnings in a read-only snapshot of the exact scope.
2. Close the snapshot, then use the configured text model to generate cited statements from a bounded selection of eligible memories. Return an empty summary immediately when the selection is empty.
3. Reevaluate the selection in a fresh snapshot. Return the draft if its inputs still match. See the [profile summary contract](#profile-summary) for the response and retry behavior.

### Correct or forget

The [REST API](#9-rest-api) exposes evidence and supports corrections, suppression, archiving, and deletion. A correction creates a version. [Individual deletion](#memory-correction-and-deletion) removes the memory and related data atomically. A local operator can [purge](#user-wide-memory-deletion) engine-owned memory data for a user across all scopes in one operation.

## 7. Functional requirements

P0 is required for the POC, P1 is for the next increment, and P2 is for later work.

| ID | Capability | Priority | Requirement |
|---|---|---:|---|
| FR-001 | Ingestion | P0 | Extract and persist within the REST request for user-only, mixed-role, and explicit profile inputs. See the [ingestion workflow](#ingest-and-extract). |
| FR-002 | Identity and scope | P0 | Use exact scope for ingestion, reconciliation, lists, profiles, and default retrieval. Allow [combined retrieval](#retrieval-options) for the same user. |
| FR-003 | Extraction | P0 | Use OpenAI to extract cited atomic claims with category, content, `sourceType`, `confidence`, and [`importance`](#memory-importance). Start valid memories as active at any confidence. |
| FR-004 | Categories | P0 | Support profile, preferences, skills, interests, goals, constraints, projects, decisions and events. |
| FR-005 | Provenance | P0 | Record [source evidence and extraction details](#source-evidence-and-retention). Retain raw input only during ingestion. |
| FR-006 | Deduplication | P0 | Avoid redundant active records through [claim comparison](#claim-comparison-and-timing). |
| FR-007 | Conflict handling | P0 | Reconcile stated or clearly confirmed replacements within scope. Track unresolved conflicts separately from lifecycle status and [handle them at retrieval](#appendix-b-retrieval-contract), including in `combined` mode. |
| FR-008 | Temporal state | P0 | Track observed, valid-from, optional valid-until, created and updated timestamps. |
| FR-009 | Confidence and authority | P0 | Store `sourceType`, `confidence`, and `evidenceAuthority`. Apply a [configurable retrieval cutoff](#retrieval-options) with a per-request override. |
| FR-011 | Retrieval | P0 | Combine semantic and structured search with filtering and ranking. |
| FR-013 | Inspection | P0 | List, search, and read memories with source, status, suppression state, and `importance`. |
| FR-014 | Memory management | P0 | Correct, suppress, archive, and delete memories through REST. Exclude suppressed memories from context and profiles. Support atomic [user-wide purge](#user-wide-memory-deletion). |
| FR-019 | Idempotency | P0 | Support key-backed replay for ingestion and individual memory mutations. Each user-wide purge acts on current data. |
| FR-022 | Memory review | P1 | Let users review stored low-confidence or conflicting memories after ingestion. |
| FR-024 | Profile summaries | P1 | Generate a fresh, cited [profile summary](#profile-summary) on demand for the exact scope. Confirm the model inputs still match before returning the summary. |
| FR-026 | Relationships | P2 | Represent relationships among projects, decisions, people and events. |
| FR-027 | Server-side profile summary caching | P2 | Reuse generated summaries while preserving the [profile summary freshness rules](#profile-summary). |

## 8. Data model

Core entities include `User`, `Application`, `ConversationEvent`, `Memory`, `MemoryEvidence`, `MemoryVersion`, `MemoryConflict`, and `Embedding`.

A **scope** consists of `userId` and an optional `applicationId`. Events and memories belong to the submitted scope. Reconciliation, lists, and profiles use exact scope. Retrieval always matches `userId` and selects scopes by [mode](#retrieval-options).

A **memory** is atomic. It has a stable ID, scope, category, topic, content, source evidence, `sourceType`, `confidence`, `evidenceAuthority`, `importance`, and lifecycle status. Timestamps cover creation, observation, updates, and validity. Tags, entities, and embedding metadata are optional.

### Claim comparison and timing

A **claim** is a relationship, a value, and any qualifiers such as project or task. A small, versioned catalog defines supported qualifiers and value types. Find potential matches by semantic similarity, then compare claims for equivalence, compatibility, or contradiction. Keep valid out-of-catalog memories searchable and deduplicate exact normalized repeats.

| Initial relationship catalog | Qualifiers | Coexistence |
|---|---|---|
| Language preference | Project and task, when stated | Different single-language preferences conflict under matching qualifiers. |
| Language requirement | Project and task, when stated | Different single-language requirements conflict under matching qualifiers. |
| Project technology | Project, component, and technology role | Technologies in different roles or stated to coexist are compatible. Different values conflict when both claims name one technology for the same role and qualifiers. |
| Skill membership | Skill | Distinct skills can coexist. |

Evaluate disagreements where validity periods overlap. A claim and its direct negation conflict under matching qualifiers.

Supersede a claim when the user states or clearly confirms its replacement. A contradictory assertion alone or an inferred change leaves both memories active with an unresolved conflict. Order replacements by stated effective time, falling back to observation time. Reconcile late reports into the historical periods they describe so later changes stay current.

Set evidence `observedAt` from the cited user turn (the reply for a confirmation), then fall back to event `observedAt` and then receipt time. Profile fields use event time, then receipt time.

Interpret a date without a time as midnight in the event's `timeZone` (UTC by default). Resolve relative dates in that zone from the turn that supplies the date, then event time, then receipt time. For “Did you switch yesterday?” confirmed after midnight, use the assistant's turn to resolve “yesterday.” Profile fields use event time, then receipt time.

Validity includes `validFrom` and excludes `validUntil` when set. A scheduled replacement ends the old claim at the new `validFrom` or the old claim's original end, whichever comes first. Eligibility switches at the scheduled time without another event. Archiving or deleting the replacement before the switch cancels the transition and restores the predecessor's original validity. After the switch, removing the replacement leaves the predecessor historical.

### Lifecycle and retrieval eligibility

All valid new memories start `active`, including low-confidence memories. They can become `superseded` or `archived`. Deletion removes the memory from the store. Keep canonical memories separate from evidence and version history. See [Appendix B](#appendix-b-retrieval-contract) for context eligibility.

Store suppression only as the nullable `suppressedAt` timestamp on the canonical `Memory`. It starts as `null`. Setting it excludes that ID from context and profiles for its lifetime, independent of status. Include active suppressed memories in reconciliation and reuse their IDs for equivalent statements in the same scope. Replacements and equivalent memories in another scope have their own IDs and suppression states.

Only corrections create `MemoryVersion` entries. A correction preserves the ID and suppression state. Keep the validity window unless the operator explicitly corrects the dates. Record correction time separately from validity. Ingest a change to the underlying fact as a replacement.

- When the operator supplies or explicitly reaffirms a claim, use the correction as current claim evidence and retain the earlier evidence with its historical version.
- On a validity-only correction, carry the current claim evidence, `sourceType`, `evidenceAuthority`, and `confidence` into the new version. Record separate evidence for the date change.

Reevaluate corrected memories against other active claims in scope. An operator can archive a competing memory to resolve a remaining dispute.

A `MemoryConflict` links memories with an unresolved disagreement within one scope. Reevaluate links on corrections and lifecycle changes. Ingestion can use stored links involving suppressed memories. Python and JavaScript preferences for the same task can both stay active with a conflict link when evidence is inconclusive.

### Source evidence and retention

`sourceType` describes how evidence supports a claim. `evidenceAuthority` sets precedence based on how it was supplied. `confidence` ranges from `0` through `1` and measures the extractor's certainty that the claim faithfully reflects the evidence. Scores for conversation evidence and profile prose are illustrative.

| Evidence | `sourceType` | `evidenceAuthority` | `confidence` |
|---|---|---|---:|
| Direct user statement or request about future interactions or ongoing work. An earlier turn can resolve a reference. | `explicit` | `explicit` | `0.99` |
| Clear assent to a specific earlier proposition in the same batch. | `confirmed` | `explicit` | `0.98` |
| Narrow, unstated conclusion supported by one or more user turns in the event. | `inferred` | `inferred` | `0.75` |
| Direct mapping from a submitted profile field. | `explicit` | `explicit` | `1.0` |
| Fact stated in a submitted prose field. | `explicit` | `explicit` | `0.96` |
| Claim supplied or explicitly reaffirmed in an operator correction. | `explicit` | `correction` | `1.0` |

Extract claims useful in later interactions, including ongoing work. Skip one-off lookups and directions limited to the current answer, including subjects, date ranges, filters, result fields, and formatting. Use user evidence of ongoing work or a recurring need to extract continuing goals or requirements. Preserve durable claims alongside a lookup and qualifiers the user states or endorses. Capture only the endorsed part of a proposition. Skip assistant-only claims, generic acknowledgments, ambiguous assent, and replies that depend on missing turns.

- For **conversation evidence**, assign temporary references in array order to resolve citations during ingestion. Cite a primary user turn and any turns needed to interpret it. Confirmations cite the earlier turn supplying the proposition. Inferences cite the user turns that together support them. Store the primary turn's submitted `role` and smallest supporting verbatim `excerpt`, plus the minimum supporting excerpts and their submitted roles in `context` on the same record.
- For **profile evidence**, extract only stated claims. The model may normalize structured values and split prose into atomic claims. A direct mapping uses the field name and value (such as `"preferredLanguage": "TypeScript"`) and fixed confidence `1.0`. Use model confidence for prose. Store a nonempty `fields` array with JSON Pointer `path` values rooted at `profileFields` for submitted fields or array items. Include the submitted JSON `value` or the smallest supporting verbatim `excerpt` from prose. Reconcile these claims under the same rules as conversation claims.

Each ingested evidence record carries its source event ID, `sourceType`, `evidenceAuthority`, `confidence`, observation and extraction timestamps, and extraction method. For model extraction, record the actual model ID and prompt version.

When an equivalent claim reuses a memory ID, append its evidence to the current version. For representative evidence, prefer `correction`, then `explicit`, then `inferred` authority. At equal authority, prefer higher confidence. Keep the existing representative on an exact tie. Use the representative's `sourceType`, `evidenceAuthority`, and `confidence` for the memory. Set the memory's `observedAt` and retrieval freshness from the latest observation of the current claim at that authority.

Hold raw input in request memory and discard it on success or failure. Persist event metadata and supporting evidence on commit. Log request IDs and processing metadata.

Set `store: false` on OpenAI extraction requests. OpenAI applies separate retention controls to data it receives. [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

### Memory importance

The extractor uses `importance` to estimate how much each claim will matter in later interactions.

| `importance` | What the claim captures |
|---|---|
| `high` | A stated or clearly confirmed long-term preference, a standing constraint that shapes future answers, an active project, or an active goal. |
| `medium` | A detail useful to later work on an ongoing task, a skill, or a stable profile fact. |
| `low` | Incidental information. |

Assign one level per new memory, including replacements. Direct profile mappings use `medium`. Profile prose follows the rubric. Equivalent evidence and corrections preserve the existing level.

## 9. REST API

The loopback `/v1` API serves JSON over HTTP with pagination, request IDs, and standard errors. It trusts the operator and integrating applications across all users and application scopes. Ingestion and retrieval require `userId` and accept optional `applicationId`. Memory lists and profiles accept `applicationId` as an optional query parameter.

Ingestion and individual memory mutations support idempotency keys scoped to operation and target. The ingestion target is the exact user and application scope. Digest validated client input as canonical JSON before assigning server timestamps. Canonical JSON orders object keys consistently and preserves array order.

| Method/path | Purpose |
|---|---|
| `POST /v1/events` | Store memories from messages or profile inputs and return a receipt with generated `profileFields` for messages |
| `POST /v1/context/retrieve` | Retrieve relevant context using `exact` or `combined` mode |
| `GET /v1/users/{userId}/memories` | List or search memories within the requested scope |
| `DELETE /v1/users/{userId}/memories` | Purge all memory data for the user across scopes |
| `GET /v1/memories/{memoryId}` | Read memory and provenance |
| `PATCH /v1/memories/{memoryId}` | Correct a memory and record a version, or archive a memory |
| `POST /v1/memories/{memoryId}/suppress` | Suppress a memory in future context and profiles |
| `DELETE /v1/memories/{memoryId}` | Delete memory and derived data |
| `GET /v1/users/{userId}/profile` | Read the structured profile for the requested scope |
| `GET /v1/users/{userId}/profile/summary` | Generate a cited profile summary for the requested scope |

### Ingestion request

`POST /v1/events` takes exactly one of a `messages` array or a `profileFields` object of field names and values. Both accept optional event-level `observedAt` and `timeZone`.

Messages follow array order. Each has a `role` (`user` or `assistant`), `content`, and optional `observedAt`. Require at least one `user` turn. Return `400 Bad Request` for an empty or assistant-only batch.

A user-only batch with a direct preference.

```json
{
  "userId": "usr_123",
  "applicationId": "app_ide_assistant",
  "observedAt": "2026-11-25T15:30:00Z",
  "timeZone": "America/Chicago",
  "messages": [
    {
      "role": "user",
      "content": "For application code, I prefer JavaScript over TypeScript."
    }
  ]
}
```

A mixed batch with confirmation evidence. See [Appendix A](#appendix-a-example-memory).

```json
{
  "userId": "usr_123",
  "applicationId": "app_ide_assistant",
  "observedAt": "2026-11-25T15:35:00Z",
  "messages": [
    {
      "role": "assistant",
      "content": "Do you prefer TypeScript for ongoing work on the Atlas backend?",
      "observedAt": "2026-11-25T15:34:00Z"
    },
    {
      "role": "user",
      "content": "Yes.",
      "observedAt": "2026-11-25T15:34:30Z"
    }
  ]
}
```

A structured profile field with a preference.

```json
{
  "userId": "usr_123",
  "observedAt": "2026-11-25T15:36:00Z",
  "profileFields": {
    "preferredLanguage": "TypeScript"
  }
}
```

### Ingestion response

Return `201 Created` with `eventId` and `memoryIds` after the event and memory changes commit. Include new and reused IDs. An empty extraction yields `memoryIds: []`.

For `profileFields` input, the receipt contains `eventId` and `memoryIds`. For `messages` input, also generate `profileFields` from current memories.

1. Apply the [structured profile rules](#structured-profile) to the full exact scope before selecting eligible memories in `memoryIds`.
2. Group the claims by relationship in `memoryIds` order within each group. Include `memoryId`, `value`, `qualifiers`, any `negated` or `cardinality` flags, and the current `sourceType` and `confidence`.
3. Return `profileFields: {}` when the receipt has no eligible claims.

Example response for the mixed batch.

```json
{
  "eventId": "evt_789",
  "memoryIds": ["mem_001"],
  "profileFields": {
    "preferredLanguage": [
      {
        "memoryId": "mem_001",
        "value": "TypeScript",
        "qualifiers": { "project": "Atlas", "task": "backend" },
        "sourceType": "confirmed",
        "confidence": 0.98
      }
    ]
  }
}
```

### Ingestion failures and retries

Pass through OpenAI extraction and embedding HTTP errors with their status and unchanged JSON body. For plain text, keep the status and include the original text in the standard JSON error. Pass through `Retry-After` when present and include the engine's `X-Request-Id` on ingestion errors.

Use the standard REST error body for engine-detected failures.

| Failure | Response |
|---|---|
| Configured OpenAI deadline expires while waiting for a response | `504 Gateway Timeout` |
| Connection failure prevents a response | `503 Service Unavailable` |
| Successful OpenAI response contains unusable extraction or embedding output | `502 Bad Gateway` |

The extractor determines what the evidence states or endorses. The engine validates citations before generating embeddings.

- For messages, verify that each cited turn exists, the primary turn's submitted `role` is `user`, and each excerpt is nonempty and verbatim. A `confirmed` candidate cites an earlier turn in array order as context.
- For `profileFields`, require at least one citation per candidate. Resolve each `path` against the submitted object. The cited `value` must match the submitted JSON value or the nonempty `excerpt` must appear verbatim in the cited string.
- A missing or invalid citation fails the entire attempt with `502 Bad Gateway` before durable writes. The caller can retry with the original payload and key.

Return the first failure, including a required embedding failure after extraction succeeds. Disable automatic ingestion retries in the engine and OpenAI SDK. Discard raw input and intermediate results. Roll back the whole write transaction on persistence failure. Failed attempts leave no durable ingestion or idempotency records.

Callers can retry timeouts, temporary connection failures, upstream outages, and temporary rate limits with the same payload and key. Resolve quota and configuration errors before retrying. [OpenAI error codes](https://developers.openai.com/api/docs/guides/error-codes)

### Ingestion idempotency

For keyed requests, look up the committed record before calling OpenAI. A matching digest replays the original `201 Created` and receipt. A different digest returns `409 Conflict`. A missing record starts a fresh attempt with extraction and any required embeddings.

Save the digest, `201` status, and receipt containing `eventId` and `memoryIds` in the same commit as the event and memory changes. For message replays, including previously committed receipts, recompute `profileFields` from current memories in the snapshot or transaction that reads the receipt.

Allow one successful commit per key in the exact scope. If another attempt commits first in that scope, resolve the current attempt against its record with the same digest check.

### Retrieval options

| Option | Default | Behavior |
|---|---|---|
| `mode` | `exact` | Search the exact `userId` and optional `applicationId` scope. `combined` adds the user-level scope to the requested application scope. Omitting `applicationId` selects user-level memories in both modes. |
| `filters.minConfidence` | Configurable service cutoff of `0.80` | Override the cutoff for this request with a number from `0` through `1` inclusive. All source types pass this check at or above the effective cutoff. |
| `filters.includeInferred` | `true` | Set to `false` to exclude inferences before conflict evaluation. Explicit and confirmed memories pass this filter. |
| `filters.includeConflicts` | `false` | Set to `true` to lift conflict exclusion. Confidence, limits, and the [warning rule](#appendix-b-retrieval-contract) apply with either setting. |

For a Node.js design question from Application A, `exact` can return “Working on an AI coding assistant.” With `combined`, it can also return the user-level “Experienced Node.js developer.” “Building a financial portfolio application” stays in Application B's scope.

### Example retrieval request

```json
{
  "userId": "usr_123",
  "applicationId": "app_ide_assistant",
  "mode": "combined",
  "query": "Help me design a Node.js AI service",
  "filters": { "categories": ["skills", "preferences", "projects"], "minConfidence": 0.75 },
  "limits": { "maxMemories": 10 }
}
```

### Memory suppression

`POST /v1/memories/{memoryId}/suppress` atomically sets a `null` `suppressedAt` to the current timestamp. Return `204 No Content` after commit and for already suppressed memories. Show `suppressedAt` in list, search, and detail responses.

### Memory correction and deletion

A `PATCH` that edits only `validFrom`, `validUntil`, or both follows the [validity-only evidence rules](#lifecycle-and-retrieval-eligibility).

Return `409 Conflict` with the existing ID if a correction would duplicate another active memory in the same scope.

Generate any required replacement embedding before the write transaction. Return embedding errors and allow retries with the same key. On success, commit the corrected claim, version, evidence, affected conflict links, embedding, and any idempotency record together.

`DELETE /v1/memories/{memoryId}` atomically removes the memory, evidence, versions, embedding and derived index entries, and affected conflict links. Update any scheduled replacement in the same transaction. Return `204 No Content` after commit.

Preserve source event metadata and ingestion idempotency records. Replay the original receipt including deleted IDs, with generated `profileFields` from surviving eligible memories. `GET /v1/memories/{memoryId}` returns `404 Not Found` for a deleted ID.

### Structured profile

`GET /v1/users/{userId}/profile` uses active, currently valid, unsuppressed memories in the exact scope. Apply the configured default confidence cutoff and [default conflict exclusion and warnings](#appendix-b-retrieval-contract). Inspect the underlying records through the memory list.

### Profile summary

`GET /v1/users/{userId}/profile/summary` has no request body. Omit `applicationId` for the user-level scope or supply it to select that application's scope for the user.

`HEAD` returns a bodyless `405 Method Not Allowed` with `Allow: GET` before reading the profile or calling the model.

```http
GET /v1/users/usr_123/profile/summary?applicationId=app_ide_assistant
```

Apply [structured profile eligibility](#structured-profile) to the full scope, including conflict exclusion and warnings, before selecting up to 20 memories. Rank by descending `importance`, `observedAt`, `confidence`, and `evidenceAuthority` precedence, then ascending memory ID. Importance gives standing preferences, active projects, goals, and constraints priority.

For a nonempty selection, make one fresh `OPENAI_TEXT_MODEL` call with Structured Outputs and `store: false`. Send the selected memory IDs, categories, normalized content, claims with qualifiers, and source types. The model treats those fields as data, generates one or more statements, and preserves claim qualifiers in the prose. Each statement cites every memory it needs for support. The engine checks that each statement cites at least one ID and that every ID was in the selected inputs. Unusable output returns `502 UNUSABLE_MODEL_OUTPUT`. Apply the same [OpenAI error mapping as ingestion](#ingestion-failures-and-retries).

After generation, evaluate the same scope in a new read-only snapshot using the current clock. Compare the ordered memory IDs and all fields sent to the model. A correction can change those fields under the same ID, and a scheduled replacement can take effect without a write. If the inputs changed, discard the draft and return `409 PROFILE_SUMMARY_INPUTS_CHANGED` in the standard engine error body. The caller can retry the GET to generate a fresh summary. Server-side summary caching is P2.

Return `200 OK` with `Cache-Control: no-store`. The `asOf` field is the confirming snapshot's evaluation time in UTC, and `warnings` come from that snapshot. An empty selection skips the model and returns an empty `summary` with the initial snapshot's `asOf` and `warnings`.

```json
{
  "asOf": "2026-12-29T16:00:00.000Z",
  "summary": [
    { "text": "Prefers TypeScript for the Atlas backend.", "memoryIds": ["mem_101"] },
    { "text": "The Atlas backend uses Hapi and PostgreSQL.", "memoryIds": ["mem_102", "mem_103"] },
    { "text": "Prefers concise code examples.", "memoryIds": ["mem_104"] }
  ],
  "warnings": []
}
```

```json
{
  "asOf": "2026-12-29T16:00:00.000Z",
  "summary": [],
  "warnings": [{ "code": "UNRESOLVED_MEMORY_CONFLICT" }]
}
```

### User-wide memory deletion

`DELETE /v1/users/{userId}/memories` lets a local operator purge all scopes in one transaction. Remove the user's engine-owned memories, evidence, versions, embeddings and derived index entries, conflicts, event metadata, and idempotency records. Return `204 No Content` after commit, including for repeated calls with no data. Return `400 Bad Request` if the request includes `applicationId`.

Each purge acts on current data, including calls that reuse a key.

If a purge blocks an earlier ingestion commit, return `409 Conflict` with `INGESTION_INVALIDATED_BY_PURGE`. The attempt leaves no durable data. The caller discards the submission, and the purging application discards its queued retries for that user. After the purge, submissions without a committed key record start fresh, including retries with erased keys.

## 10. Technical architecture

| Component | Direction |
|---|---|
| API | Node.js with Hapi, running directly on the laptop |
| Database | PostgreSQL with pgvector in Docker on the same laptop. It is the system of record, reached by PostgreSQL connection string. |
| Search | Combine pgvector similarity with structured search. |

Set `MODEL_PROVIDER=openai` and configure OpenAI credentials separately from the database connection string.

| Model setting | Use |
|---|---|
| `OPENAI_TEXT_MODEL` | Structured Outputs for extraction, profile summaries, sample answers, benchmark answers, and grading |
| `OPENAI_REASONING_EFFORT` | Leave blank for the model's OpenAI default. A configured effort applies to all text calls. |
| `OPENAI_EMBEDDING_MODEL` | 1,536-dimensional memory and query embeddings |

## 11. Evaluation and metrics

Validate the proposed scope and these initial POC targets with the benchmark and developer feedback.

| Metric | Initial target |
|---|---:|
| Extraction precision | ≥ 90% |
| Extraction recall | ≥ 80% |
| Retrieval Precision@5 | ≥ 85% |
| Conflict resolution accuracy | ≥ 85% |
| Stale-memory rate | < 5% on temporal test set |
| Memory usefulness | ≥ 80% on curated benchmark |

Use a versioned benchmark of 20 synthetic or de-identified multi-turn scenarios with annotated claims and source types. Cover explicit statements, confirmations, inferences including weak ones, duplicates, preference changes, same-scope and cross-scope contradictions, temporal validity, corrections, and deletions. Include exact and combined requests across users and applications, including requests without an application ID.

### Extraction comparison

Run each transcript with all turns and again with user turns only. For both variants, score recall against the same annotated confirmed claims. Match claims and qualifiers independently of `sourceType`, then score source-type accuracy for matches against the evidence available to each variant. Report the count of claims unsupported by the submitted turns and the extraction input tokens per variant. Use full transcripts for overall extraction and end-to-end results.

### Conflicts with below-cutoff inferences

Before ranking and applying `limits.maxMemories`, count the `explicit` and `confirmed` candidates expected in context that meet the cutoff. Report the share blocked by default that would pass if conflicts with below-cutoff inferred candidates were ignored.

### End-to-end personalization

Generate two answers per scenario question with the same model, base prompt, and generation settings. Supply retrieved context to one and leave the other's memory section empty. Use default conflict handling and test conflict opt-in separately. Score both on correctness, relevance, and continuity on a 1–5 scale against the same scenario criteria. Record fixture, rubric, model, and prompt versions and retrieval settings.

Report the following as POC baselines alongside the existing quality targets.

| Metric | Measurement |
|---|---|
| Personalization improvement | Mean quality-score difference across response pairs, calculated as the score with memory minus the score without memory. |
| Irrelevant context rate | Percentage of returned memories that are irrelevant to the evaluation question. |
| Contradiction rate | Percentage of requests evaluated with memory that supply the model with at least one pair of contradictory facts. |
| Context token overhead | Mean number of model input tokens added by rendered memory context per request evaluated with memory. |
| Retrieval latency | p50 and p95 elapsed time from sending the retrieval request to receiving the context package. |

## 12. Acceptance criteria

### Local setup and sample integration

- Follow the [quickstart](README.md#quickstart) to run Hapi on the laptop's loopback interface and connect to PostgreSQL with pgvector in Docker via a connection string. Require the provider and both model IDs in the environment. With a blank OpenAI key, allow memory inspection and structured retrieval.
- Run the sample application. It submits turns to `POST /v1/events`, calls `POST /v1/context/retrieve`, and passes the returned memory content to its model as bullets.

### Ingestion and replay

- Submit a user-only batch, a mixed user and assistant batch, and structured profile input. Accept one form per event and return `400 Bad Request` for empty or assistant-only batches.
- Return `201 Created` with the persisted event ID and resulting memory IDs. For messages, check that `profileFields` groups eligible claims by relationship with qualifiers and source metadata. Include conflicts outside the receipt when checking profile eligibility. Empty extraction still commits the event with `memoryIds: []` and, for messages, `profileFields: {}`, without calling embeddings.
- Retain event metadata, verbatim evidence, and source and extraction details on success. Discard the raw payload on success or failure.
- Simulate an OpenAI `429`. Preserve its status, JSON body, and `Retry-After`, and include `X-Request-Id`. For plain text, preserve the status and text in a JSON error. Fail embedding after extraction succeeds and return the error without automatic retry or durable ingestion or replay records.
- Simulate an expired OpenAI deadline and verify `504`, no automatic retry, and no durable writes. Check `503` for a connection failure and `502` for unusable output after a successful OpenAI response.
- Start the write transaction only after OpenAI calls succeed. Force a database failure after writes start and verify full rollback. After OpenAI or database recovery, retry the same payload and key. Repeat extraction and required embedding and commit once.
- Simulate a lost success response and concurrent identical submissions using the same key. Commit once and replay the original `201` and receipt. With the same key and a different payload, return `409`. Replay a message event after correction with stable receipt IDs and fields from the updated claim. The stored replay body contains only the receipt.
- Reuse a key in two application scopes and commit both events independently. Check that memory mutation keys are scoped by operation and target.
- Reorder JSON fields and change whitespace, then replay the original result. Reorder messages and expect `409` for the same key.

### Extraction and evidence

- Send the same direct user assertion in user-only and mixed batches and get `explicit` in both. A short confirmation yields `confirmed`, the user's excerpt, and the earlier proposition under `context`. Keep the Atlas qualifier when the user endorses the preference only for Atlas.
- Phrase an ongoing task constraint as a question and include a one-off instruction. Store the ongoing constraint as `explicit` and skip the one-off instruction. Infer a scoped language requirement from two user turns and cite both.
- Submit a one-time lookup with a date range and result fields, with and without an assistant reply. Expect `201 Created` with `memoryIds: []` and `profileFields: {}`. A reporting requirement for recurring review alongside a lookup is stored.
- Pair an assistant claim with an unrelated user turn, a generic acknowledgment, or ambiguous assent. The engine skips the assistant's claim in each case. Send “Yes” alone and get `201 Created` with empty `memoryIds` and no embedding call.
- Test missing or unresolved conversation citations, empty or nonverbatim excerpts, assistant turns as primary evidence, and confirmations with no context or only later turns. Include valid candidates in each result. Expect `502` before embeddings or durable writes and a fresh attempt on retry with the same key.
- Submit a structured language preference and a prose field with two stated facts. Check that OpenAI extracts the stated claims with `explicit` source type and authority, paths, values or excerpts, model ID, and prompt version. Expect `1.0` confidence and `medium` importance for direct mapping and model confidence and rubric-based importance for prose. Include a plausible inference in the fixture and retain only stated claims.
- Test missing profile citations, unresolved paths, mismatched values, and excerpts absent from the cited string. Pair each error with a valid candidate. Expect `502` before embeddings or durable writes and a fresh attempt on retry with the same key.
- Test the importance rubric on a long-term preference, active project or goal, standing constraint, skill, temporary task detail, and incidental information. Equivalent evidence with a different assigned level preserves the original level. A replacement gets its own assigned level.

### Reconciliation and effective time

- Start valid memories as `active`, including low-confidence ones. Reuse the active memory for equivalent statements in scope. Clear changes supersede older memories and keep them as history.
- For equivalent claims, submit a `0.55` inference followed by a `0.95` explicit statement, then test a `0.95` inference followed by a `0.90` explicit statement. In both cases reuse the ID, expose both evidence records, and adopt the explicit source type, authority, and confidence.
- Follow a `0.90` explicit statement with a `0.95` equivalent confirmation. Reuse the ID, expose both evidence records, and adopt `confirmed` with `0.95` confidence at shared `explicit` authority.
- Follow a direct statement with a later equivalent confirmation at the same confidence. Keep the direct statement representative and use the confirmation's observation time for freshness. A newer inference of the same claim leaves that freshness time intact.
- Ingest incompatible assertions in one scope at different times with no evidence of change. Both remain active with an unresolved conflict link. Deduplicate exact normalized repeats outside the catalog and keep them searchable.
- Treat a contradictory same-scope profile field as explicit evidence. Record an unresolved conflict when the field gives no evidence of replacement.
- Check that corrections and lifecycle changes update stored conflict links.
- Give the assistant turn, confirmation, event, and receipt distinct times. Evidence uses the user's reply time when present, then event time, then receipt time.
- In UTC, ask “Did you switch the Atlas backend from JavaScript to TypeScript yesterday?” at `2026-11-28T23:59:00Z`. Confirm at `2026-11-29T00:01:00Z`. Expect `validFrom` of `2026-11-27T00:00:00Z` and evidence `observedAt` at the user's reply.
- Confirm a JavaScript-to-TypeScript switch for the Atlas backend and supersede the older preference at the effective time. Confirm only the new preference or infer the switch in separate cases, each yielding an unresolved conflict.
- Report an earlier state after a clear change. Retrieval still reflects the change and the late report is available as history.
- Schedule a replacement. Retrieve the old memory just before the start and the replacement at the effective time.
- Apply a date-only change at midnight in the supplied time zone, defaulting to UTC. Resolve a relative date in a delayed submission from its observation time.
- Remove a scheduled replacement before the switch to restore its predecessor's original validity. Remove it after the switch to keep the predecessor historical.

### Retrieval and profiles

- In the [Node.js example](#retrieval-options), Application A's default `exact` results can include its coding project. `combined` can also include the user's Node.js experience. Test omitted application IDs in both modes, exact-scope lists and profiles, and isolation from Application B and other users.
- At the default cutoff, pass a `0.99` explicit statement, `0.92` confirmation, and `0.85` inference. A `0.75` inference about an active project stays active with `high` importance. The cutoff excludes it from default context. Test the configurable cutoff and request overrides, including equality. `includeInferred=false` removes inferences before conflict evaluation and keeps otherwise eligible explicit and confirmed memories.
- Give three compatible, eligible memories equal relevance, freshness, confidence, and authority. Rank by `high`, `medium`, then `low` importance. Return the `high` memory with `limits.maxMemories=1`. Raise the `low` memory's relevance while keeping other signals equal and verify it ranks first.
- Set passing confidence scores and allow room for a general JavaScript preference and an instruction to use TypeScript for Atlas. Return both with `warnings: []` in one scope and across scopes in `combined` mode.
- Verify that Python and TypeScript skills coexist, as do TypeScript and PostgreSQL in different roles on one component. A claim and its direct negation conflict under matching qualifiers and overlapping validity.
- Give two conflicting memories passing confidence scores and put one outside the initial shortlist. Comparable-memory expansion finds it, and default retrieval excludes both with a warning.
- Fail query embedding and return structured results with `SEMANTIC_SEARCH_UNAVAILABLE`, applying the same conflict rules.
- Return `context` and `warnings` in the `200 OK` body and `X-Request-Id` in the headers. Check each context item against [Appendix B](#appendix-b-retrieval-contract) and inspect its evidence through `GET /v1/memories/{memoryId}`. Compare the HTTP response with the schema and examples from `/swagger.json`.
- Honor validity and request filters. Exclude archived, superseded, and deleted memories even with `filters.includeConflicts=true`.
- Apply current validity, default confidence, conflict exclusion, and warnings in the exact-scope profile. Expose the underlying records through the memory list.
- Exclude suppressed memories from profiles and `context` in `exact` and `combined` mode, including with `filters.includeConflicts=true`. Suppress one member of an isolated conflict within or across scopes. Return the otherwise eligible member with `warnings: []`.

#### Conflict cases

Run each case within one scope and across user and application scopes in `combined` mode. Use an isolated conflict between an explicit JavaScript requirement and an inferred TypeScript requirement for the Atlas backend. Set the cutoff to `0.80` with room for both memories unless specified. A conflict warning is one `UNRESOLVED_MEMORY_CONFLICT` entry.

| Case | Default context | Context with `filters.includeConflicts=true` | `warnings` for both |
|---|---|---|---|
| Explicit `0.96`, inferred `0.55` | Empty | Explicit memory | Conflict warning |
| Same scores with `filters.includeInferred=false` | Explicit memory | Explicit memory | `[]` |
| Both scores below cutoff | Empty | Empty | `[]` |
| Both meet cutoff with `limits.maxMemories=1` | Empty | Higher-ranked memory | Conflict warning |
| Same cutoff and limit, plus a conflict-free candidate ranked above both members | Conflict-free memory | Conflict-free memory | Conflict warning |

### Profile summaries

- Request the user-level and an application-level summary. Verify that each model input contains only eligible memories in the requested scope, isolated from any other scope or user. With more than 20 eligible memories, check the importance order, stable tie-breaks, and full-scope conflict warnings.
- Verify that `HEAD` returns `405 Method Not Allowed` with `Allow: GET` and an empty body. Make zero model calls.
- An empty selection returns `200 OK` with `summary: []`, the evaluation time, and any conflict warning. Make zero model calls. For five identical requests with a nonempty selection, make five model calls. Check `Cache-Control: no-store` on both populated and empty responses.
- Preserve qualifiers in prose and cite all supporting IDs in a statement that combines memories. Reject unusable output and any missing or out-of-selection citation with `502 UNUSABLE_MODEL_OUTPUT`.
- Pause generation, then suppress a selected memory, purge the user, correct a selected memory under the same ID, or advance the clock through a scheduled replacement in separate cases. Each changed selection returns `409 PROFILE_SUMMARY_INPUTS_CHANGED` without exposing the draft. When inputs still match, return the confirming snapshot's warnings and time.
- Compare the GET route, optional `applicationId` query parameter, headers, response schemas, and examples in `/swagger.json` with HTTP behavior. Verify the configured text model, Structured Outputs, and error mapping with a loopback provider fixture.

### Memory controls and purges

- List, search, inspect, correct, suppress, archive, and delete through REST.
- Suppress an active memory twice and get `204 No Content` both times. List, search, and detail show the first timestamp. Detail shows the version from before suppression. Re-ingesting an equivalent statement in scope and correcting the memory both retain its ID and suppression.
- When a correction supplies or explicitly reaffirms the claim, expect `explicit` source type, `correction` authority, and `1.0` confidence.
- Correct a claim. Check that the correction supports the new version and earlier claim evidence belongs to the historical version. Verify the correction timestamp, preserved validity window, and original importance.
- Edit only `validUntil` on a `0.55` inference. The new version carries original claim evidence plus separate validity evidence. The inferred classification, authority, and confidence persist. Lower the cutoff to check the corrected validity window and verify exclusion with `filters.includeInferred=false`.
- Correct a disputed claim to a value that still conflicts. The engine versions the memory and reevaluates the remaining conflict.
- Fail a required correction embedding. The prior claim, evidence, version, conflict links, and embedding stay visible. Retry with the same key and commit the updates together.
- Correct a claim to duplicate another active memory in scope and get `409` with the existing ID.
- Delete one of two memories from an event. At `204`, its evidence, versions, embedding, index entries, and affected conflict links are gone. Reading its ID returns `404`. The other memory remains readable. Replay the original receipt with fields from surviving eligible memories.
- Purge across all scopes. At `204`, the user's memories, evidence, history, event and replay records, conflicts, and derived data are gone. Check repeat deletion, rejection of application selectors, and preservation of another user's data.
- Purge while ingestion awaits OpenAI. The earlier attempt returns `409 INGESTION_INVALIDATED_BY_PURGE` with no durable records. A new event submitted after the purge succeeds.
- Retry an earlier event with a key erased by a purge and start a new ingestion attempt.
- Purge, ingest new data, then reissue the purge with the same key. The second purge removes the new data.

### Automated tests and benchmark

- Cover ingestion success, empty results, rollback and retry safety, extraction, conflict handling, retrieval, and memory mutations with automated tests.
- Report both extraction variants for all 20 scenarios, including confirmed-claim recall and separate source-type accuracy. Include the conflict-loss share before ranking and limits, results against the quality targets, and all five end-to-end baselines.

## 13. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Incorrect extraction | Confidence cutoff, provenance, and benchmark evaluation |
| Stale or conflicting facts | Temporal validity, supersession, and default exclusion of unresolved conflicts with a warning |
| Intrusive personalization | Query-based retrieval, filters, and suppression |
| Wrong-scope results | Exact matching by default and isolation tests for both retrieval modes |
| Model drift | Versioned prompts and reproducible evaluations |
| Vector search misses exact facts | Hybrid search and deterministic lookups |
| Failed or repeated ingestion | Atomic writes, REST errors, and idempotent client retries |
| Deletion gaps | In-memory raw input, atomic user-wide purge, and tests for evidence and derived data removal |

## 14. Assumptions

The initial distribution is open source and self-hosted. Integrating applications supply user IDs and optional application IDs and own the final model call.

## Appendix A. Example memory

```json
{
  "id": "mem_001",
  "userId": "usr_123",
  "applicationId": "app_ide_assistant",
  "category": "preferences",
  "content": "Prefers TypeScript for ongoing work on the Atlas backend",
  "claim": {
    "relationship": "preferredLanguage",
    "qualifiers": {"project": "Atlas", "task": "backend"},
    "value": "TypeScript"
  },
  "sourceType": "confirmed",
  "confidence": 0.98,
  "evidenceAuthority": "explicit",
  "importance": "high",
  "status": "active",
  "suppressedAt": null,
  "observedAt": "2026-11-25T15:34:30Z",
  "validFrom": "2026-11-25T15:34:30Z",
  "validUntil": null,
  "evidence": [
    {
      "eventId": "evt_789",
      "role": "user",
      "excerpt": "Yes.",
      "context": [
        {
          "role": "assistant",
          "excerpt": "Do you prefer TypeScript for ongoing work on the Atlas backend?"
        }
      ],
      "sourceType": "confirmed",
      "evidenceAuthority": "explicit",
      "confidence": 0.98,
      "observedAt": "2026-11-25T15:34:30Z",
      "extractedAt": "2026-11-25T15:35:02Z",
      "extractionMethod": "model",
      "extractionModelId": "<configured-model-id>",
      "promptVersion": "v1"
    }
  ],
  "version": 1
}
```

### Profile evidence

The structured profile example in §9 can produce the following evidence record for the preferred language.

```json
{
  "eventId": "evt_790",
  "fields": [
    {
      "path": "/preferredLanguage",
      "value": "TypeScript"
    }
  ],
  "sourceType": "explicit",
  "evidenceAuthority": "explicit",
  "confidence": 1.0,
  "observedAt": "2026-11-25T15:36:00Z",
  "extractedAt": "2026-11-25T15:36:02Z",
  "extractionMethod": "model",
  "extractionModelId": "<configured-model-id>",
  "promptVersion": "v1"
}
```

## Appendix B. Retrieval contract

1. Run structured and semantic search in the [selected scopes](#retrieval-options). Expand matches with comparable memories in those scopes. If query embedding fails, use structured matches for the same pipeline and add `SEMANTIC_SEARCH_UNAVAILABLE`.
2. Keep candidates that are active, currently valid, unsuppressed, and pass the category and inference filters.
3. Evaluate conflicts only between candidates. Use stored unresolved links within each scope. In `combined` mode, also check for direct contradictions on the same topic between the user-level and application-level scopes using the [same claim comparison](#claim-comparison-and-timing), including qualifiers. A general JavaScript preference can coexist with an instruction to use TypeScript for Atlas. Cross-scope findings apply to the request. Block both members of unresolved conflicts by default. Setting `filters.includeConflicts=true` lifts the block.
4. Apply the effective confidence cutoff to all candidates, including blocked ones. A candidate that meets the cutoff is otherwise eligible. Return one `UNRESOLVED_MEMORY_CONFLICT` warning if at least one otherwise eligible memory belongs to an unresolved conflict for the request. Determine the warning before ranking and limits, with either value of `filters.includeConflicts`. If conflict exclusion removes all otherwise eligible memories, return empty context with the warning.
5. Rank candidates allowed by the conflict and confidence rules by relevance, freshness, `confidence`, and `evidenceAuthority`. Use `importance` as the final tie-breaker in the order `high`, `medium`, `low`. Then apply `limits.maxMemories`.

Return `200 OK` with two fields. `context` lists the selected memories in ranked order. Each item contains `memoryId` and the stored `category`, `content`, `confidence`, and `sourceType` (`explicit`, `confirmed`, or `inferred`). `warnings` is an array of objects with a `code`. The fallback and conflict warnings can appear together. Read the request ID from the `X-Request-Id` header and use `GET /v1/memories/{memoryId}` for evidence and other memory details.

```json
{
  "context": [
    {
      "memoryId": "mem_001",
      "category": "preferences",
      "content": "Prefers TypeScript for Atlas backend work",
      "confidence": 0.99,
      "sourceType": "explicit"
    }
  ],
  "warnings": []
}
```

When no memories are selected, return `context: []` with any warnings for the request.

```json
{
  "context": [],
  "warnings": [{ "code": "UNRESOLVED_MEMORY_CONFLICT" }]
}
```

The integrating application owns the final model call. It decides how to use context and can omit it if retrieval fails.
