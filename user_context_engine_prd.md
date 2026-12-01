# User Context Engine — Product Requirements Document

**Version:** 1.5\
**Date:** November 29, 2026\
**Status:** Proposed for proof of concept (POC)\
**Repository:** `user-context-engine`

## 1. Executive summary

User Context Engine is a developer-first service that turns user interactions into a structured, evolving profile and supplies relevant context to AI applications in later conversations. It stores memories with traceable source evidence.

The POC runs on a developer's laptop and exposes a local REST API. It prioritizes a working integration and a small evaluation benchmark. Scaling follows the POC.

A developer can submit conversation turns, retrieve relevant context for a later question, pass it to a model, and inspect or update the underlying memories through the API.

## 2. Problem and opportunity

Applications commonly implement memory using ad hoc prompt history, vector search or profile tables. These approaches create duplicated facts, stale preferences, weak provenance, poor conflict resolution, excessive context and unclear user controls. User Context Engine provides reusable extraction, memory lifecycle, retrieval, and evaluation infrastructure.

A small, reliable integration with inspectable memories should improve answer relevance and continuity while reducing repeated user explanations and irrelevant context in prompts.

## 3. Vision, goals and non-goals

A self-hostable context layer helps AI applications understand what matters about a user over time while preserving transparency and user agency.

### Goals

- Extract useful facts, preferences, goals, constraints, decisions and project context.
- Maintain structured memories with category, provenance, confidence, timestamps and lifecycle state.
- Handle duplicates, updates, contradictions and stale information.
- Retrieve compact context relevant to a specific question, with exact scope matching by default and opt-in retrieval across user and application scopes.
- Support inspection, correction, suppression, archiving, and deletion through the REST API, including a user-wide memory purge.
- Provide a local REST API for integrating applications.
- Measure extraction and retrieval quality, memory freshness, correction rates, and the effect of memory on the final model response.

### POC non-goals

Standalone chatbot functionality, foundation-model training, regulated-domain decision-making, a universal knowledge graph, and a complex autonomous agent framework.

## 4. Users and use cases

| Persona | Need | User Context Engine value |
|---|---|---|
| AI developer | Add memory without building a pipeline | REST API, docs, local setup |
| AI product owner | Improve relevance across sessions | Context retrieval and benchmark results |
| End user | Know and control what is remembered | Source evidence and memory controls through the integrating application |

Primary use cases include continuity across conversations, preference adaptation, project awareness, profile evolution, and user correction of stored facts.

## 5. Principles and terminology

- Make memory inspectable, correctable, and deletable.
- Trace each memory to its source and timestamps.
- Retrieve the smallest useful subset of memories.
- Give direct user statements and clear confirmations higher evidence authority than inferences.
- Distinguish when information was observed from when it is valid.
- Require clear evidence of a change before a new memory supersedes an existing one.

A **memory** is a normalized durable item. A **profile** is a derived view of current, eligible memories within a scope. An **episodic memory** records a specific event or decision. A **semantic memory** captures a generalized fact or preference. A **context package** contains ranked memories, their provenance, and retrieval warnings for a query.

## 6. Core workflows

### Ingest and extract

1. The application submits messages or explicit profile data with a user ID and an optional application ID to `POST /v1/events`.
2. The API validates the payload and checks for a committed idempotency record. For a new attempt, it uses OpenAI to extract atomic claims from the submitted `messages` or `profileFields`. For conversation batches, the engine sends all turns in array order through one extraction path and asks the model for claims grounded in user evidence. The engine validates citations before generating embeddings for either input form. A valid extraction with no memories skips embedding generation.
3. After the OpenAI calls succeed, the engine opens a PostgreSQL write transaction and compares the extracted memories with active and historical memories in the same scope. It merges duplicates and activates every valid new memory, including low-confidence memories. The engine applies clear changes according to their effective time and preserves the older memories as history. When the evidence leaves a contradiction unresolved, the engine records the conflict and keeps both memories active.
4. The API commits the event metadata, memory changes, evidence, conflict records, embeddings, and any idempotency record together. It returns the event ID and resulting memory IDs after the commit. For message input, the response includes generated `profileFields` from the resulting memories that are eligible for the current structured profile. The engine discards the raw input when ingestion finishes.

### Retrieve context

1. The application submits the user ID and question, with an optional application ID, retrieval mode, filters, and limit on the number of memories.
2. The engine selects scopes using the requested mode and finds relevant memories in those scopes with structured and semantic search. It expands those search matches with comparable memories from the selected scopes. A candidate must be active, currently valid, and unsuppressed. It must also pass the request's category and inference filters.
3. The engine evaluates conflicts only between candidates. It uses stored unresolved conflict links within each selected scope and checks for direct contradictions across the selected scopes in `combined` mode. By default, an unresolved conflict blocks both members from retrieval. `filters.includeConflicts=true` lifts that block.
4. The engine applies the effective confidence cutoff to all candidates, including those blocked by a conflict, and determines the warning as defined in Appendix B.
5. The engine ranks the candidates allowed through by the conflict and confidence rules using relevance, freshness, `confidence`, and `evidenceAuthority`. Use `importance` as the final tie-breaker in the order `high`, `medium`, `low`. The engine then applies `limits.maxMemories`.
6. The API returns a compact context package with memory IDs, provenance, and any conflict warning. The application decides how to include the context in its model request.

### Correct or forget

Developers can inspect source evidence and correct, suppress, archive, or delete a memory through the REST API. Corrections create versions. An individual delete atomically removes the memory and its related data, including index entries.

A local operator can purge all engine-owned memory data for a user across the user-level scope and every application scope in one operation.

## 7. Functional requirements

P0 is required for the POC, P1 is for the next increment, and P2 is for later work.

| ID | Capability | Priority | Requirement |
|---|---|---:|---|
| FR-001 | Ingestion | P0 | Accept user-only batches, batches with both roles, and explicit profile inputs through the local REST API. Complete extraction and persistence within the request. |
| FR-002 | Identity/scope | P0 | Match the exact user and optional application scope for ingestion, reconciliation, memory lists, profiles, and default retrieval. Allow requests to opt into `combined` retrieval for the same user. |
| FR-003 | Extraction | P0 | Use OpenAI to extract atomic statements with category, content, `sourceType`, and `confidence` from messages or structured profile inputs. Assign `importance` using the rules in §8. Require a citation to a user turn or supporting profile fields for each candidate. Every valid new memory starts active, including low-confidence memories. |
| FR-004 | Categories | P0 | Support profile, preferences, skills, interests, goals, constraints, projects, decisions and events. |
| FR-005 | Provenance | P0 | For ingested evidence, store the source event ID, verbatim supporting excerpts or field values, observed and extracted timestamps, and extraction method. Record message roles and attach excerpts needed to interpret conversation evidence. Record field paths for profile evidence. Record the model ID and prompt version for model-based extraction. Keep raw input in memory during ingestion. |
| FR-006 | Deduplication | P0 | Avoid redundant active records using the claim comparison rules in §8. |
| FR-007 | Conflict handling | P0 | Reconcile memories within the same scope and supersede older memories when the user states or clearly confirms a replacement. Record unresolved conflicts separately from lifecycle status. Evaluate unresolved conflicts among candidates as defined in the retrieval workflow, including cross-scope contradictions in `combined` mode. Exclude conflicting candidates by default, allow explicit opt-in, and warn according to Appendix B. |
| FR-008 | Temporal state | P0 | Track observed, valid-from, optional valid-until, created and updated timestamps. |
| FR-009 | Confidence/authority | P0 | Store `sourceType`, `confidence`, and `evidenceAuthority` as defined in §8. Apply a configurable confidence cutoff to retrieval, with a per-request override. |
| FR-011 | Retrieval | P0 | Hybrid semantic and structured retrieval with filtering and ranking. |
| FR-013 | Inspection | P0 | List, search, and read memories with source, status, suppression state, and `importance`. |
| FR-014 | Memory management | P0 | Correct, suppress, archive, and delete individual memories through REST. Exclude suppressed memories from context and structured profiles. Support atomic deletion of a user's memory data across all scopes. |
| FR-019 | Idempotency | P0 | Support key-backed replay for ingestion and individual memory mutations. Each user-wide purge acts on current data. |
| FR-022 | Memory review | P1 | Let users review stored low-confidence or conflicting memories after ingestion. |
| FR-024 | Profile summaries | P1 | Generate refreshable human-readable summaries. |
| FR-026 | Relationships | P2 | Represent relationships among projects, decisions, people and events. |

## 8. Data model

Core entities include `User`, `Application`, `ConversationEvent`, `Memory`, `MemoryEvidence`, `MemoryVersion`, `MemoryConflict`, and `Embedding`.

A scope consists of `userId` and an optional `applicationId`. Events and memories belong to the submitted scope. Reconciliation, memory lists, and profiles match the full scope exactly. Retrieval always matches the requested `userId` and selects application scopes by mode. Omitting `applicationId` selects the user-level scope in either mode.

A memory is atomic and includes a stable ID, scope, category, topic, content, source evidence, `sourceType`, `confidence`, `evidenceAuthority`, `importance`, and lifecycle status. Timestamps cover creation, observation, updates, and validity. Tags, entities, and embedding metadata are optional.

### Claim comparison and timing

Represent what a memory asserts as a relationship, a value, and any qualifiers such as project or task. Define a small, versioned catalog of relationships with supported qualifiers and value types. Use semantic similarity to find potential matches. Compare the structured claims to decide whether the memories are equivalent, compatible, or contradictory. Use the same comparison for direct contradictions across scopes in `combined` mode. Keep valid memories outside the catalog searchable and deduplicate their exact normalized repeats.

Use these relationships in the initial catalog.

| Relationship | Qualifiers | Coexistence |
|---|---|---|
| Language preference | Project and task, when stated | Different values conflict when both claims name a single preferred language for the same qualifiers. |
| Language requirement | Project and task, when stated | Different values conflict when both claims require a single language for the same qualifiers. |
| Project technology | Project, component, and technology role | Technologies in different roles or stated to coexist are compatible. Different values conflict when both claims name one technology for the same role and qualifiers. |
| Skill membership | Skill | Distinct skills can coexist. |

Evaluate disagreements for overlapping validity periods. A claim and its direct negation conflict when their qualifiers match.

Supersede an older claim when the user states or clearly confirms a transition that replaces it. If the evidence provides only a contradictory assertion or an inferred change, keep both claims active with an unresolved conflict. Order replacements by their stated effective time, using observation time when the evidence gives no effective date. Reconcile late reports with their historical period so that a report about an earlier state leaves a later effective change current.

Set the evidence's `observedAt` from the cited user turn, which is the user's reply for a confirmation. Fall back to the event's `observedAt`, then the time the engine received the request. A structured profile field uses the event time or receipt time in that order.

Interpret a date without a time of day as midnight in the event's `timeZone`, which defaults to UTC. Resolve a relative date in that time zone from the timestamp of the turn that supplies the date, using the event time and then receipt time as fallbacks. If an assistant asks “Did you switch yesterday?” and the user confirms after midnight, interpret “yesterday” from the assistant's turn. For a structured profile field, resolve relative dates from the event time or receipt time in that order.

Validity starts at `validFrom` and ends immediately before `validUntil` when an end is set. For a future-dated replacement, end the old claim's validity at the new claim's `validFrom` or its original end, whichever comes first. Eligibility switches at the scheduled time without another event. Archiving or deleting the replacement before it takes effect cancels the transition and restores the predecessor's original validity. After the transition, removing the replacement leaves the predecessor as history.

### Lifecycle and retrieval eligibility

New memories start as `active` and can later become `superseded` or `archived`. Deletion removes the memory from the store. To appear in context, a memory must pass the candidate filters and confidence cutoff, satisfy the conflict rule, and fall within the result limit after ranking. Keep canonical memory separate from evidence and version history.

Store suppression exclusively as a nullable `suppressedAt` timestamp on the canonical `Memory`. New memories start with `null`. Setting the timestamp suppresses that ID for its lifetime, including through corrections. Reserve `MemoryVersion` entries for corrections.

A correction preserves the memory ID and suppression state. Keep the existing validity period unless the operator corrects it explicitly. Record the correction time separately from the validity period. When the underlying fact changes, ingest the change as a replacement.

When the operator supplies or explicitly reaffirms the claim, use the submitted correction as claim evidence for the current version and retain the earlier evidence with its historical version. A validity-only correction carries the current claim evidence, `sourceType`, `evidenceAuthority`, and `confidence` into the new version and records the date change as separate evidence for validity. Reevaluate the updated memory against other active claims in the scope. The operator can archive a competing memory to resolve any remaining disagreement.

Suppression is independent of lifecycle status. Active suppressed memories participate in ingestion reconciliation, and equivalent statements in the same scope reuse their IDs. A replacement memory or an equivalent memory in another scope has its own ID and suppression state.

A `MemoryConflict` links memories whose disagreement remains unresolved within one scope. Reevaluate affected links on corrections and lifecycle changes. Ingestion reconciliation can use stored links involving suppressed memories. Retrieval applies a stored link when both members are candidates for the request. For example, memories that name Python and JavaScript as the preferred language for the same task can stay active with a conflict link when the evidence is inconclusive.

For `combined` retrieval, apply the same candidate rules when checking for direct contradictions between user-level and application-level memories about the same topic. Account for qualifiers such as task and project when comparing facts. A general preference for JavaScript can coexist with a project-specific instruction to use TypeScript for Atlas. Keep cross-scope conflict findings specific to the request.

### Source evidence and retention

The `sourceType` field describes how the evidence supports a claim. The `evidenceAuthority` field gives precedence to evidence based on how it was supplied.

The `confidence` score ranges from `0` through `1` and measures how certain the extractor is that the claim faithfully captures what the evidence supports. Scores for conversation evidence and claims extracted from profile prose are illustrative.

| Evidence | `sourceType` | `evidenceAuthority` | `confidence` |
|---|---|---|---:|
| The user states the claim directly, including as a request about future interactions or ongoing work. A preceding turn can supply the meaning of a reference in the statement. | `explicit` | `explicit` | `0.99` |
| The user clearly assents to a specific proposition in a preceding turn of the same batch. | `confirmed` | `explicit` | `0.98` |
| The extractor draws a narrowly scoped, unstated conclusion supported by one or more user turns in the event. | `inferred` | `inferred` | `0.75` |
| The claim directly maps to a submitted profile field. | `explicit` | `explicit` | `1.0` |
| The claim is stated in prose in a submitted profile field. | `explicit` | `explicit` | `0.96` |
| The operator supplies or explicitly reaffirms the claim in a correction. | `explicit` | `correction` | `1.0` |

Extract claims that can inform later interactions, including work on an ongoing task. Skip one-off lookups and directions limited to the immediate answer, including their requested subjects, date ranges, filters, result fields, and formatting. Use user evidence of ongoing work or a recurring need to extract a continuing goal or requirement from a request. Preserve durable claims expressed alongside a lookup and the qualifiers the user stated or endorsed. If a reply endorses only part of a proposition, capture only the endorsed claim. Skip claims based solely on assistant text, generic acknowledgments, ambiguous assent, or replies whose meaning depends on a missing turn.

For conversation evidence, the extractor cites a primary user turn and any turns needed to interpret it. A confirmation cites the earlier turn that supplies the proposition. An inference cites the user turns that together support the conclusion. The engine assigns temporary references to submitted turns in array order and uses them to resolve citations during ingestion.

For `profileFields`, extract only claims explicitly stated in the submitted fields. The model can normalize structured values and split prose into atomic claims. A direct mapping takes its meaning from a field name and structured value, such as `"preferredLanguage": "TypeScript"`, and uses fixed confidence `1.0`. For claims stated in prose, use the model's confidence score. Reconcile all extracted profile claims under the same rules as conversation-derived claims.

Store the source event ID on each ingested evidence record. For conversation evidence, store the primary user turn's submitted `role` and smallest supporting verbatim `excerpt`. Store the minimum supporting excerpts and their submitted roles in `context` on the same evidence record. For profile evidence, store a nonempty `fields` array of citations. Each entry has a JSON Pointer `path` to a submitted field or array item, with `profileFields` as the root. Store the submitted JSON `value` or, for prose, the smallest supporting verbatim `excerpt` from the cited string.

Record `sourceType`, `evidenceAuthority`, `confidence`, observation and extraction timestamps, and extraction method. For model-based extraction, record the actual model ID and prompt version.

When an equivalent claim reuses a memory ID, add the new evidence to the current version. For representative claim evidence, prefer `correction` authority, then `explicit` authority, then `inferred` authority. Within the same authority, prefer the higher confidence score. Keep the existing representative on an exact authority and confidence tie. Use the representative evidence's `sourceType`, `evidenceAuthority`, and `confidence` for the memory. Use the latest `observedAt` among evidence supporting the current claim at that authority as the memory's `observedAt` and the basis for retrieval freshness.

The engine holds raw input in request memory during ingestion and discards it on success or failure. On a successful commit, persist event metadata and supporting evidence. For a request with an idempotency key, persist its digest, `201` status, and receipt containing `eventId` and `memoryIds` in the same commit. Generate response `profileFields` from the memory records. Use request IDs and processing metadata in application logs.

Set `store: false` on OpenAI extraction requests. OpenAI applies separate retention controls to data it receives. [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

### Memory importance

The `importance` field estimates how much a memory is likely to matter in future interactions. The extractor assigns one level per claim using this rubric.

| `importance` | What the claim captures |
|---|---|
| `high` | A stated or clearly confirmed long-term preference, a standing constraint that shapes future answers, an active project, or an active goal. |
| `medium` | A detail useful to later work on an ongoing task, a skill, or a stable profile fact. |
| `low` | Incidental information. |

Assign a level when creating a memory, including a replacement. Use `medium` for a directly mapped profile field and apply the rubric to claims extracted from profile prose. Equivalent evidence and corrections retain the level assigned to the existing memory.

## 9. REST API

The local REST API serves JSON over HTTP under `/v1`. It supports pagination, request IDs, standard errors, and idempotency keys for ingestion and individual memory mutations. Provide `userId` and an optional `applicationId` in ingestion and retrieval requests. Memory lists and profiles accept `applicationId` as an optional query parameter.

The POC listens on loopback. The operator and integrating applications are trusted with access across all users and application scopes.

Scope idempotency keys by operation and target. For `POST /v1/events`, the target is the exact user and application scope. Compute request digests from validated client input in a canonical JSON form that orders object keys consistently and preserves array order. Compute the digest before assigning server timestamps.

| Method/path | Purpose |
|---|---|
| `POST /v1/events` | Ingest messages or profile inputs, persist memories, and return a receipt with generated `profileFields` for message input |
| `POST /v1/context/retrieve` | Retrieve relevant context using `exact` or `combined` mode |
| `GET /v1/users/{userId}/memories` | List or search memories within the requested scope |
| `DELETE /v1/users/{userId}/memories` | Purge all memory data for the user across scopes |
| `GET /v1/memories/{memoryId}` | Read memory and provenance |
| `PATCH /v1/memories/{memoryId}` | Correct a memory and record a version, or archive a memory |
| `POST /v1/memories/{memoryId}/suppress` | Suppress a memory in future context and structured profiles |
| `DELETE /v1/memories/{memoryId}` | Delete memory and derived data |
| `GET /v1/users/{userId}/profile` | Read the structured profile for the requested scope |

### Ingestion request

`POST /v1/events` takes exactly one of a `messages` array or a `profileFields` object of field names and values. Either form accepts optional event-level `observedAt` and `timeZone` values.

The engine treats the submitted array order as conversation order. Each message has `role` (`user` or `assistant`), `content`, and an optional `observedAt`. A batch requires at least one `user` turn. An empty or assistant-only batch returns `400 Bad Request`.

A user-only batch can contain a direct preference.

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

The mixed batch below supplies the evidence for the confirmed memory in Appendix A.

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

The extractor can also read a preference from structured profile data.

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

`POST /v1/events` returns `201 Created` after the event and memory changes commit. `memoryIds` includes IDs of newly stored memories and IDs reused during deduplication. When extraction finds no memories, the API returns an empty `memoryIds` array.

For `messages` input, include a `profileFields` object built from the current memories referenced by `memoryIds`. Apply the [structured profile rules](#structured-profile) to the full exact scope before selecting the receipt's memories. Group eligible claims by relationship and order each group by `memoryIds`. Each entry carries `memoryId`, the claim's `value`, `qualifiers`, and any `negated` or `cardinality` flags, plus the current memory's `sourceType` and `confidence`. When the receipt has no eligible claims, return an empty `profileFields` object. For `profileFields` input, return the receipt with `eventId` and `memoryIds`.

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

When OpenAI returns an HTTP error during extraction or embedding generation, return its HTTP status and JSON error body unchanged. For a plain-text error, keep the OpenAI status and include the original text in the standard JSON error. Pass through `Retry-After` when OpenAI provides it. Include the engine request ID in `X-Request-Id` on ingestion errors.

Use the standard REST error response for failures detected by the engine. Return `504 Gateway Timeout` if the configured OpenAI deadline expires while waiting for a response, `503 Service Unavailable` if a connection failure prevents a response, and `502 Bad Gateway` if a successful OpenAI response contains unusable extraction or embedding output.

The extractor determines what the evidence states or endorses. The engine validates citation structure before generating embeddings.

For conversation batches, verify that each cited turn exists, the primary turn has the submitted role `user`, each excerpt is nonempty and verbatim, and a `confirmed` candidate cites an earlier turn in the submitted array as context.

For `profileFields`, verify that each candidate cites at least one field. Resolve every cited `path` against the submitted `profileFields` object and check that its `value` matches the submitted JSON value or its nonempty `excerpt` appears verbatim in the cited string.

A missing or invalid citation fails the entire attempt with `502 Bad Gateway` before any durable writes. The caller can retry the original payload and idempotency key.

Return the first failure to the caller. Disable automatic ingestion retries in the engine and the OpenAI SDK. Callers can retry timeouts, temporary connection failures, upstream outages, and temporary rate limits with the same payload and idempotency key. Quota and configuration errors require correction before retrying. [OpenAI error codes](https://developers.openai.com/api/docs/guides/error-codes)

Any extraction or required embedding failure ends the attempt, including an embedding failure after extraction succeeds. Discard the raw input and any intermediate extraction and embedding results. Roll back the entire write transaction if persistence fails. A failed attempt leaves no durable ingestion or idempotency records.

### Ingestion idempotency

For a supplied idempotency key, check for a committed record before calling OpenAI. If the request digest matches the stored digest, replay the original `201 Created` status and receipt. For message input, recompute `profileFields` from the current memories in the same database snapshot or transaction used to read the receipt. This applies to previously committed receipts. If the digest differs, return `409 Conflict`. If the key has no committed record, process the request from the beginning, including extraction and any required embeddings.

Enforce one successful commit per idempotency key in the exact scope. If another attempt commits the key in that scope before the current attempt can commit, resolve the current request against the committed record using the same digest check.

### Retrieval options

| Option | Default | Behavior |
|---|---|---|
| `mode` | `exact` | Search the exact `userId` and optional `applicationId` scope. Set `combined` to search user-level memories plus memories from the requested application. Both modes select the user-level scope when `applicationId` is omitted. |
| `filters.minConfidence` | Configurable service cutoff of `0.80` | Override the cutoff for this request. Accept a number from `0` through `1` inclusive. A memory of any source type passes when its confidence is at least the effective cutoff. |
| `filters.includeInferred` | `true` | Set to `false` to exclude inferred memories from the candidate set before conflict evaluation. Explicit and confirmed memories pass the inference filter. |
| `filters.includeConflicts` | `false` | Set to `true` to lift default conflict exclusion. The confidence cutoff, result limit, and warning rule in Appendix B apply with either setting. |

For a Node.js design question from Application A, `exact` can retrieve the app-level memory “Working on an AI coding assistant.” With `combined`, the same request can also retrieve the user-level memory “Experienced Node.js developer.” The portfolio project “Building a financial portfolio application” belongs to Application B's scope.

If query embedding fails, continue with structured search and include `SEMANTIC_SEARCH_UNAVAILABLE` in the context package warnings. Apply comparable-memory expansion, eligibility, conflict handling, and ranking to the available matches.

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

`POST /v1/memories/{memoryId}/suppress` atomically sets `suppressedAt` to the current timestamp when it is `null`. Return `204 No Content` after the update commits and on repeat calls for an already suppressed memory. Include `suppressedAt` in memory list, search, and detail responses.

### Memory correction and deletion

A `PATCH` that changes only `validFrom`, `validUntil`, or both records evidence for the new validity window and carries the current claim evidence into the new version as defined in §8.

Return `409 Conflict` with the existing memory ID when a proposed correction would duplicate another active memory in the same scope.

Generate any required replacement embedding before the correction's write transaction. Return an embedding error to the caller and allow a retry with the same key. On success, commit the corrected claim, version, evidence, affected conflict links, embedding, and any idempotency record together.

`DELETE /v1/memories/{memoryId}` removes the memory, evidence, versions, embedding and derived index entries, and affected conflict links in one transaction. Apply any changes to a scheduled replacement in that transaction. Return `204 No Content` after commit.

Preserve the source event metadata and ingestion idempotency records. A replay returns the original receipt, including any IDs deleted since the commit. Generated `profileFields` use surviving eligible memories. `GET /v1/memories/{memoryId}` returns `404 Not Found` for a deleted ID.

### Structured profile

`GET /v1/users/{userId}/profile` uses the active, currently valid, unsuppressed memories in the exact scope. Apply the configured default confidence cutoff and the default conflict exclusion and warning rules from Appendix B. The memory list exposes the underlying records for inspection.

### User-wide memory deletion

`DELETE /v1/users/{userId}/memories` is a local operator action on engine-owned records. In one transaction, purge the user's memories, evidence, versions, embeddings and derived index entries, conflict records, event metadata, and idempotency records across all scopes. Return `204 No Content` after commit, including when a repeated call finds no data. Return `400 Bad Request` if the request supplies `applicationId`.

Every purge call acts on the user's current data. A reissued call starts a new reset, including when it carries the same key as an earlier purge.

When a purge blocks the commit of an earlier ingestion, return `409 Conflict` with error code `INGESTION_INVALIDATED_BY_PURGE`. The attempt leaves no durable data and the caller discards the submission. Process submissions made after the purge as new attempts when their keys have no committed record, including retries with keys erased by the purge. The application that requests the purge discards its queued ingestion retries for that user.

## 10. Technical architecture

| Component | Direction |
|---|---|
| API | Node.js with Hapi |
| Database | PostgreSQL as system of record. The app connects using a PostgreSQL connection string. |
| Semantic search | pgvector, supplemented by structured search |
| Model integration | Select OpenAI with `MODEL_PROVIDER=openai`. Use `OPENAI_TEXT_MODEL` with Structured Outputs for extraction, sample answers, benchmark answers, and grading. Leave `OPENAI_REASONING_EFFORT` blank to use OpenAI’s default for the model. A configured effort applies to all text calls. Use `OPENAI_EMBEDDING_MODEL` for 1,536-dimensional memory and query embeddings. Configure OpenAI credentials separately from the database connection string. |
| Deployment | The Node.js app runs directly on the laptop. PostgreSQL with pgvector runs in a Docker container on the same laptop. |

The ingestion handler completes OpenAI extraction and embedding calls within the request and outside PostgreSQL transactions. It then opens one write transaction to reconcile against current records in the submitted scope and commit the ingestion changes with any idempotency record. The retrieval handler combines structured and semantic search and ranks eligible memories before returning a context package.

## 11. Evaluation and metrics

Use the benchmark to validate these initial POC targets.

| Metric | Initial target |
|---|---:|
| Extraction precision | ≥ 90% |
| Extraction recall | ≥ 80% |
| Retrieval Precision@5 | ≥ 85% |
| Conflict resolution accuracy | ≥ 85% |
| Stale-memory rate | < 5% on temporal test set |
| Memory usefulness | ≥ 80% on curated benchmark |

Build a versioned benchmark with 20 synthetic or de-identified multi-turn scenarios and annotate the expected claims and their source types. Cover explicit statements, confirmations, inferences, duplicates, changed preferences, contradictions within and across scopes, temporal validity, weak inferences, corrections, and deletions. Include exact and combined requests across different users, separate applications, and requests without an application ID.

For the extraction comparison, run the same benchmark transcripts with all turns and with user turns alone. Calculate each variant's recall against the same annotated confirmed claims by matching the claim and its qualifiers independently of `sourceType`. Score source-type accuracy separately for matched claims against the evidence available in each variant. Report the number of extracted claims unsupported by the submitted turns and the extraction input tokens for each variant. Use full transcripts for the overall extraction and end-to-end personalization results.

Measure conflicts with below-cutoff inferences before ranking and applying `limits.maxMemories`. Count the `explicit` and `confirmed` candidates that the benchmark expects in context and that meet the cutoff. Report the share of those candidates excluded by default conflict handling that would pass if the benchmark ignored their conflicts with `inferred` candidates below the cutoff.

### End-to-end personalization

For the evaluation question in each scenario, generate two responses using the same model, base prompt, and generation settings. Add the retrieved context to one prompt and leave the memory section empty in the other. Use default conflict handling for these runs and test conflict opt-in separately. Score both responses against the same scenario criteria for correctness, relevance, and continuity on a 1–5 scale. Record the versions of the fixtures, rubric, models, and prompts along with the retrieval settings.

Report the following as POC baselines alongside the existing quality targets.

| Metric | Measurement |
|---|---|
| Personalization improvement | Mean quality-score difference across response pairs, calculated as the score with memory minus the score without memory. |
| Irrelevant context rate | Percentage of returned memories that are irrelevant to the evaluation question. |
| Contradiction rate | Percentage of requests evaluated with memory that supply the model with at least one pair of contradictory facts. |
| Context token overhead | Mean number of model input tokens added by rendered memory context per request evaluated with memory. |
| Retrieval latency | p50 and p95 elapsed time from sending the retrieval request to receiving the context package. |

## 12. Acceptance criteria

- A developer can use the quickstart to run Hapi on loopback directly on the laptop and connect to PostgreSQL with pgvector in Docker using a connection string. Hapi requires the provider and both model IDs in the environment. A blank OpenAI key allows memory inspection and structured retrieval.
- `POST /v1/events` returns `201 Created` with the persisted event ID and resulting memory IDs. For message input, verify that `profileFields` groups eligible claims by relationship and preserves their qualifiers and source metadata. Check eligibility against the current profile, including conflicts involving memories outside the receipt. A valid extraction that yields no memories skips embedding generation, commits the event, and returns an empty `memoryIds` list and an empty `profileFields` object for message input.
- Simulate an OpenAI `429` and verify the response preserves its status, JSON error body, and `Retry-After` header and includes `X-Request-Id`. Verify that a plain-text OpenAI error preserves the status and text in a JSON response. Force embedding generation to fail after extraction succeeds and verify the error reaches the caller without an automatic retry or any durable ingestion or idempotency records.
- Simulate a local OpenAI deadline expiring and verify a `504` response, no automatic retry, and no durable writes. Verify `503` for a connection failure and `502` for unusable output in an otherwise successful OpenAI response.
- Verify that the write transaction starts only after all OpenAI calls succeed. Force a database failure after writes begin and verify full rollback. After recovery from an OpenAI or database failure, resubmit the same payload and key and verify that extraction and any required embedding generation run again and the request commits once.
- Simulate a lost success response and concurrent submissions with the same key and payload. Verify that one ingestion commits, matching requests replay its `201` status and receipt, and a different payload for the committed key returns `409`. Retry a previously committed message event after a correction. Verify that the receipt IDs stay stable, the generated field reflects the current claim, and the replay record contains only the receipt.
- Submit the same key in two application scopes and verify that each event commits independently. Verify that memory mutations scope their keys to the operation and target.
- Replay an ingestion with JSON fields reordered and whitespace changed. Verify it replays the original result. Reorder the messages and verify the same key returns `409`.
- Ingest a user-only batch, a mixed user and assistant batch, and a separate structured profile submission. Verify the API accepts one input form per event and returns `400 Bad Request` for an empty or assistant-only batch.
- Successful ingestion retains event metadata and verbatim evidence with source and extraction details. Verify that the engine discards the raw payload after success or failure.
- Submit the same direct user assertion in a user-only and a mixed batch. Verify `explicit` source type in both cases. Submit a short confirmation and verify `confirmed` source type with the user excerpt as evidence and the earlier proposition under `context`. For a user who confirms a preference only for Atlas, verify the claim retains the Atlas qualifier.
- Submit an ongoing task constraint phrased as a question and a one-off instruction for the current reply. Verify extraction stores the ongoing constraint as `explicit` and skips the one-off instruction. Submit two user turns that together imply a scoped language requirement. Verify extraction stores the requirement as `inferred` with citations to both turns.
- Submit a one-time lookup with a date range and requested result fields, with and without an assistant reply. Verify `201 Created` with `memoryIds: []` and `profileFields: {}`. Include a reporting requirement for a recurring review alongside a lookup and verify that the requirement is stored.
- Include an assistant claim alongside an unrelated user turn. Repeat with a generic acknowledgment or ambiguous reply and verify none of these cases yields a memory for the assistant’s claim. Submit “Yes” alone and verify `201 Created` with empty `memoryIds` and no embedding call.
- Return an otherwise successful extraction with a missing or unresolved citation, an empty or nonverbatim excerpt, or an assistant turn cited as primary evidence. Include cases where a confirmation lacks context or cites only later turns. Test each case with valid candidates in the same result. Verify `502`, no embedding calls or durable writes, and a fresh attempt on retry with the same key.
- Valid new memories become active by default, including low-confidence memories. Equivalent statements reuse the same active memory within a scope. Clear changes supersede older memories while preserving history.
- Ingest a `0.55` inference and then an equivalent explicit statement at `0.95`. Repeat with an inference at `0.95` and an explicit statement at `0.90`. In both cases, verify the ID is reused, both evidence records are inspectable, and the memory adopts the explicit statement's source type, authority, and confidence.
- Ingest a `0.90` explicit statement and then an equivalent confirmation at `0.95`. Verify the ID is reused, both evidence records are inspectable, and the memory adopts `confirmed` source type and confidence `0.95` at the shared `explicit` authority.
- Ingest a direct statement and a later equivalent confirmation at the same confidence. Verify that the direct statement remains representative and freshness uses the confirmation's observation time. Add a newer inference of the same claim and verify that freshness continues to use the confirmation's observation time.
- Submit a structured language preference and a prose profile field with two stated facts. Verify that OpenAI extracts the stated claims with `explicit` source type and authority and retains their cited paths, supporting values or excerpts, model ID, and prompt version. Verify `1.0` confidence and `medium` importance for the direct mapping and verify model confidence and rubric-based importance for the prose claims. Include a fixture with a plausible inference and verify that the output contains only the stated claims.
- Return a profile extraction with a missing citation, an unresolved path, a mismatched value, or an excerpt absent from the cited string. Test each case alongside a valid candidate. Verify `502`, no embedding calls or durable writes, and a fresh attempt on retry with the same key.
- Verify that a correction which supplies or explicitly reaffirms the claim has `explicit` source type, `correction` authority, and `1.0` confidence.
- Verify that the extractor assigns importance using the rubric. Cover a long-term preference, an active project or goal, a standing constraint, a skill, a temporary task detail, and incidental information. Submit equivalent evidence with a different assigned level and verify that the memory retains its original importance. Verify that a replacement gets the level assigned to its own claim.
- Ingest incompatible assertions about the same claim at different times with no evidence of a change. Verify that both remain active with an unresolved conflict. Deduplicate exact normalized repeats of a memory outside the catalog and verify it remains searchable.
- Submit a structured profile field that contradicts an existing memory in the same scope. Verify that reconciliation treats it as explicit evidence and records an unresolved conflict when the field gives no evidence of a replacement.
- Ingest a confirmation with distinct timestamps for the assistant turn, the user’s reply, the event, and receipt. Verify that evidence uses the user’s reply timestamp when supplied, then the event timestamp, then receipt time when both are absent.
- In UTC, submit “Did you switch the Atlas backend from JavaScript to TypeScript yesterday?” at `2026-11-28T23:59:00Z` and a confirmation at `2026-11-29T00:01:00Z`. Verify that the replacement's `validFrom` is `2026-11-27T00:00:00Z` and that the evidence's `observedAt` is the user's reply time.
- Confirm a specific switch from JavaScript to TypeScript for the Atlas backend. Verify that it supersedes the older preference at the effective time. In separate cases, confirm only the newer preference or infer the switch and verify an unresolved conflict.
- Ingest a clear change followed by a delayed report about the earlier state. Verify that retrieval still reflects the change and the delayed report is available as history.
- Ingest a future-dated replacement. Verify that retrieval uses the old memory immediately before the effective time and the replacement at the effective time.
- Verify that a date-only change takes effect at midnight in the supplied time zone and that the default is UTC. Resolve a relative date in a delayed submission from its observation time.
- Remove a scheduled replacement before the switch and verify that the predecessor's original validity applies. Remove a replacement after the switch and verify that the predecessor remains historical.
- In the Node.js example, Application A's default `exact` retrieval can return its coding project and `combined` can also return the user's Node.js experience. Scope tests cover omitted application IDs in both modes, exact memory lists and profiles, and isolation from Application B and other users.
- At the default cutoff, a `0.99` explicit statement, a `0.92` confirmation, and a `0.85` inference pass the confidence check. An inference about an active project with confidence `0.75` and `high` importance stays active. The confidence cutoff excludes it from default context. Test changes to the service cutoff and request overrides including equality at the cutoff. Verify that `includeInferred=false` retains otherwise eligible explicit and confirmed memories and excludes inferences before conflict evaluation.
- Give three compatible and eligible memories equal relevance, freshness, confidence, and evidence authority. Verify that retrieval orders them by `high`, `medium`, and `low` importance, and returns the `high` memory when `limits.maxMemories=1`. Give the `low` memory greater relevance with the other signals still equal and verify that it ranks first.
- Same-scope unresolved conflicts leave both memories active with a conflict link. Verify that corrections and lifecycle changes update stored conflicts.
- Run the following retrieval cases within one scope and across the user and application scopes in `combined` mode. Use an isolated conflict between an explicit instruction to use JavaScript for the Atlas backend and an inferred instruction to use TypeScript for the same backend. Set the effective cutoff to `0.80` and allow room for both memories unless the case specifies a limit.

  - With confidence scores of `0.96` for the explicit memory and `0.55` for the inference, default retrieval returns empty context with one `UNRESOLVED_MEMORY_CONFLICT` warning. `filters.includeConflicts=true` returns the explicit memory with the warning.
  - With the same confidence scores and `filters.includeInferred=false`, default and opt-in retrieval return the explicit memory with an empty `warnings` array.
  - With both scores below the cutoff, default and opt-in retrieval return empty context with an empty `warnings` array.
  - With both scores meeting the cutoff and `limits.maxMemories=1`, default retrieval returns empty context with the warning. Opt-in returns the higher-ranked memory with the warning.
  - With the same one-memory limit, add a candidate that ranks ahead of both members and has no conflicts. Default and opt-in retrieval return that memory with the warning.

- Give a general JavaScript preference and an instruction to use TypeScript for Atlas passing confidence scores and room in the result limit. Verify that retrieval returns both with an empty `warnings` array, within one scope and across scopes in `combined` mode.
- Verify that knowledge of Python and TypeScript, and use of TypeScript and PostgreSQL in different technology roles on one component, coexist. Verify that a claim and its direct negation with matching qualifiers and overlapping validity conflict.
- Give two contradictory memories passing confidence scores and place one outside the initial search shortlist. Verify that comparable-memory expansion discovers it and that default retrieval excludes both with a warning.
- Force query embedding to fail. Verify that retrieval returns structured results with `SEMANTIC_SEARCH_UNAVAILABLE` and still applies conflict handling.
- Retrieval honors validity and request filters and returns provenance for selected memories. Archived, superseded, and deleted memories are excluded, including with `filters.includeConflicts=true`.
- Verify that the structured profile applies current validity, the default confidence cutoff, and conflict exclusion with a warning in the exact scope. Verify that the memory list exposes the underlying records.
- Suppressed memories are absent from the structured profile and from context text, memory IDs, and provenance in `exact` and `combined` retrieval, including with `includeConflicts` enabled. For isolated conflicts within and across scopes, suppress one member and verify retrieval returns the otherwise eligible member with an empty `warnings` array.
- Suppress an active memory twice and verify both calls return `204 No Content`. Memory list, search, and detail responses show the first suppression timestamp, and the detail response shows the version from before suppression. Re-ingest an equivalent statement in the same scope and correct the memory. Verify that both operations use the same ID and that it stays suppressed.
- Correct a claim and verify that the submitted correction supports the new version and the earlier claim evidence belongs to its historical version. Verify the correction timestamp, the original validity window, and the retained importance.
- Edit only `validUntil` on a `0.55` inference. Inspect the new version for the original claim evidence and separate validity evidence. Verify that the memory keeps its inferred classification, authority, and confidence. Lower the cutoff and verify that retrieval honors the corrected validity window and still excludes the claim when `filters.includeInferred=false`.
- Correct a memory in an unresolved dispute to a value that still conflicts with the other memory. Verify that the engine versions the corrected memory and reevaluates the remaining disagreement.
- Force a required embedding to fail during correction. Verify that the prior claim, evidence, version, conflict links, and embedding remain visible. Retry with the same key and verify that the updated records commit together.
- Attempt a correction that would duplicate another active memory in the same scope. Verify `409` with the existing memory's ID.
- Developers can list, search, inspect, correct, suppress, archive, and delete memories through REST.
- Delete one of two memories from an event. At `204`, verify that the memory and its evidence, versions, embedding, index entries, and affected conflict links have been removed. Verify that replay returns the original receipt with fields generated from surviving eligible memories, reading the deleted ID returns `404`, and the other memory remains readable.
- User-wide deletion returns `204` after purging the user's memories, evidence, history, event and retry records, conflict records, and derived data across scopes. Test repeat deletion, rejected application selectors, and preservation of another user's data.
- Purge while an ingestion is waiting for OpenAI. Verify `409 INGESTION_INVALIDATED_BY_PURGE` for the earlier ingestion, no durable records from that attempt, and successful ingestion of a new event submitted after the purge.
- Retry an earlier event with an idempotency key erased by a purge. Verify that it starts a new ingestion attempt.
- Commit a purge, ingest new data, and reissue the purge with the same key. Verify that the second purge removes the new data.
- The sample application submits turns through `POST /v1/events`, calls `POST /v1/context/retrieve`, and passes the returned context to its model.
- Automated tests cover ingestion success, empty results, rollback and retry safety, extraction, conflict handling, retrieval, and memory mutations.
- The 20-scenario benchmark reports both extraction variants, including confirmed-claim recall and separate source-type accuracy. It reports the conflict-loss share before ranking and limits, the results against the POC quality targets, and all five end-to-end baselines.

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

Return a context package with `status`, `requestId`, compact `context` text, `memoryIds`, `provenance`, and `warnings`. For each selected memory, `provenance` includes its `memoryId` and the evidence supporting its current version. Distinguish evidence for the claim from any separate evidence for corrected validity. Appendix A shows an example of ingested claim evidence. Keep warning codes in `warnings` and include only selected memories in the context text, IDs, and provenance. A structured-search fallback may return `SEMANTIC_SEARCH_UNAVAILABLE` alongside the conflict warning.

A memory is otherwise eligible when it satisfies the candidate rules in the retrieval workflow and meets the effective confidence cutoff. Return one `UNRESOLVED_MEMORY_CONFLICT` warning when at least one otherwise eligible memory belongs to an unresolved conflict identified for the request. Determine the warning before ranking and applying `limits.maxMemories`, with either value of `filters.includeConflicts`. If conflict exclusion removes every otherwise eligible memory, return empty context with the warning.

```json
{
  "status": "ok",
  "requestId": "req_456",
  "context": "",
  "memoryIds": [],
  "provenance": [],
  "warnings": [{ "code": "UNRESOLVED_MEMORY_CONFLICT" }]
}
```

The integrating application owns the final model call and decides how to use the returned context. It can omit context if retrieval fails.

---

*Use the POC benchmark and developer feedback to validate the proposed scope and quality targets.*
