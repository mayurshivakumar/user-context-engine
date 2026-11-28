# User Context Engine — Product Requirements Document

**Version:** 1.1\
**Date:** November 27, 2026\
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
- Give explicit user statements greater weight than weak inferences.
- Distinguish when information was observed from when it is valid.
- Require clear evidence of a change before a new memory supersedes an existing one.

A **memory** is a normalized durable item. A **profile** is a derived view of active memories within a scope. An **episodic memory** records a specific event or decision. A **semantic memory** captures a generalized fact or preference. A **context package** contains ranked memories, their provenance, and retrieval warnings for a query.

## 6. Core workflows

### Ingest and extract

1. The application submits messages or explicit profile data with a user ID and an optional application ID to `POST /v1/events`.
2. The API validates the payload, extracts atomic statements with OpenAI, and normalizes them into memories with source evidence.
3. The engine compares the extracted memories with active and historical memories in the same scope. It merges duplicates and activates every valid new memory, including low-confidence memories. Clear changes supersede older memories and preserve their history. When the evidence leaves a contradiction unresolved, the engine records the conflict and keeps both memories active.
4. The API commits the event metadata, memory changes, evidence, conflict records, and required embeddings together. It returns the event ID and resulting memory IDs after the commit. The engine discards the raw input when ingestion finishes.

### Retrieve context

1. The application submits the user ID and question, with an optional application ID, retrieval mode, filters, and limit on the number of memories.
2. The engine selects scopes using the requested mode and finds relevant active, currently valid memories with structured and semantic search.
3. The engine checks stored conflicts and, in `combined` mode, checks for direct contradictions across the selected scopes before applying the confidence cutoff and result limit.
4. The engine applies the eligibility rules, ranks the remaining memories by relevance, freshness, confidence, importance, and evidence authority, and applies `limits.maxMemories`.
5. The API returns a compact context package with memory IDs, provenance, and any conflict warning. The application decides how to include the context in its model request.

### Correct or forget

Developers can inspect source evidence and correct, suppress, archive, or delete a memory through the REST API. Corrections create versions. Deletion immediately excludes the memory from retrieval. Cleanup removes the canonical memory and its derived data, including index entries.

A local operator can purge all memory data for a user across the user-level scope and every application scope in one operation.

## 7. Functional requirements

P0 is required for the POC, P1 is for the next increment, and P2 is for later work.

| ID | Capability | Priority | Requirement |
|---|---|---:|---|
| FR-001 | Ingestion | P0 | Accept messages and explicit profile inputs through the local REST API. Complete extraction and persistence within the request. |
| FR-002 | Identity/scope | P0 | Match the exact user and optional application scope for ingestion, reconciliation, memory lists, profiles, and default retrieval. Allow requests to opt into `combined` retrieval for the same user. |
| FR-003 | Extraction | P0 | Extract atomic statements with category, content, confidence, and source. Every valid new memory starts active, including low-confidence memories. |
| FR-004 | Categories | P0 | Support profile, preferences, skills, interests, goals, constraints, projects, decisions and events. |
| FR-005 | Provenance | P0 | Store the source event ID, verbatim supporting excerpt, observed and extracted timestamps, and extraction method. Record the message role for conversation evidence and the model ID and prompt version for model-based extraction. Keep raw input in memory during ingestion. |
| FR-006 | Deduplication | P0 | Detect equivalent memories and avoid redundant active records. |
| FR-007 | Conflict handling | P0 | Reconcile memories within the same scope and supersede older memories when the evidence shows a clear change. Record unresolved conflicts separately from lifecycle status. Check for cross-scope contradictions in `combined` retrieval. Exclude unresolved facts by default, warn the caller, and allow explicit opt-in. |
| FR-008 | Temporal state | P0 | Track observed, valid-from, optional valid-until, created and updated timestamps. |
| FR-009 | Confidence/authority | P0 | Store confidence and evidence authority separately. Apply a configurable confidence cutoff to retrieval, with a per-request override. |
| FR-011 | Retrieval | P0 | Hybrid semantic and structured retrieval with filtering and ranking. |
| FR-013 | Inspection | P0 | List, search and read memories with source and status. |
| FR-014 | Memory management | P0 | Correct, suppress, archive, and delete individual memories through REST. Support atomic deletion of a user's memory data across all scopes. |
| FR-019 | Idempotency | P0 | Support idempotency for ingestion and mutations. |
| FR-022 | Memory review | P1 | Let users review stored low-confidence or conflicting memories after ingestion. |
| FR-024 | Profile summaries | P1 | Generate refreshable human-readable summaries. |
| FR-026 | Relationships | P2 | Represent relationships among projects, decisions, people and events. |

## 8. Data model

Core entities include `User`, `Application`, `ConversationEvent`, `Memory`, `MemoryEvidence`, `MemoryVersion`, `MemoryConflict`, and `Embedding`.

A scope consists of `userId` and an optional `applicationId`. Events and memories belong to the submitted scope. Reconciliation, memory lists, and profiles match the full scope exactly. Retrieval always matches the requested `userId` and selects application scopes by mode. Omitting `applicationId` selects the user-level scope in either mode.

A memory is atomic and includes a stable ID, scope, category, topic, content, source evidence, source type (explicit or inferred), confidence, evidence authority, importance, and lifecycle status. Timestamps cover creation, observation, updates, and validity. Tags, entities, and embedding metadata are optional.

### Lifecycle and retrieval eligibility

New memories start as `active` and can later become `superseded`, `archived`, or `deleted`. Retrieval requires an active, currently valid, unsuppressed memory that passes the confidence cutoff and request filters. Keep canonical memory separate from evidence and version history.

A `MemoryConflict` links memories whose disagreement remains unresolved within one scope. Reevaluate affected links on corrections and lifecycle changes. Retrieval applies links between active, currently valid memories. For example, memories that name Python and JavaScript as the preferred language for the same task can stay active with a conflict link when the evidence is inconclusive.

For `combined` retrieval, reuse the contradiction check for relevant user-level and application-level memories about the same topic. Account for qualifiers such as task and project when comparing facts. Keep these cross-scope conflict findings specific to the request.

### Source evidence and retention

Store event metadata and the smallest verbatim excerpt that supports each memory. For conversation evidence, record the source message role. For structured profile inputs, capture the supporting field value. Record the source event ID, observation and extraction timestamps, and extraction method. For model-based extraction, record the actual model ID and prompt version.

The engine holds raw input in request memory during ingestion and discards it on success or failure. Persist event metadata, supporting evidence, and the request digest and original response used for idempotency. Use request IDs and processing metadata in application logs.

## 9. REST API

The local REST API serves JSON over HTTP under `/v1`. It supports pagination, request IDs, standard errors, and idempotency keys for ingestion and mutations. Provide `userId` and an optional `applicationId` in ingestion and retrieval requests. Memory lists and profiles accept `applicationId` as an optional query parameter.

| Method/path | Purpose |
|---|---|
| `POST /v1/events` | Ingest messages or profile inputs, extract and persist memories, and return the event and memory IDs |
| `POST /v1/context/retrieve` | Retrieve relevant context using `exact` or `combined` mode |
| `GET /v1/users/{userId}/memories` | List or search memories within the requested scope |
| `DELETE /v1/users/{userId}/memories` | Purge all memory data for the user across scopes |
| `GET /v1/memories/{memoryId}` | Read memory and provenance |
| `PATCH /v1/memories/{memoryId}` | Correct a memory and record a version, or archive a memory |
| `POST /v1/memories/{memoryId}/suppress` | Exclude from retrieval |
| `DELETE /v1/memories/{memoryId}` | Delete memory and derived data |
| `GET /v1/users/{userId}/profile` | Read the structured profile for the requested scope |

### Example ingestion response

`POST /v1/events` returns `201 Created` after the event and memory changes commit. `memoryIds` includes IDs of newly stored memories and IDs reused during deduplication. When extraction finds no memories, the API returns an empty `memoryIds` array.

```json
{
  "eventId": "evt_789",
  "memoryIds": ["mem_001"]
}
```

If ingestion processing fails, the API returns a standard REST error and leaves no partial writes. Callers can retry with the same idempotency key. For a committed request, the API compares the retried payload against the stored digest and returns the original response when the key and payload match.

### Retrieval options

| Option | Default | Behavior |
|---|---|---|
| `mode` | `exact` | Search the exact `userId` and optional `applicationId` scope. Set `combined` to search user-level memories plus memories from the requested application. Both modes select the user-level scope when `applicationId` is omitted. |
| `filters.minConfidence` | Configurable service cutoff of `0.80` | Override the cutoff for this request. Accept a number from `0` through `1` inclusive. An explicit or inferred memory passes when its confidence is at least the effective cutoff. |
| `filters.includeInferred` | `true` | Set to `false` to exclude inferred memories. |
| `filters.includeConflicts` | `false` | Set to `true` to include unresolved conflict members that satisfy the other eligibility rules and result limit. The response still carries the conflict warning. |

For a Node.js design question from Application A, `exact` can retrieve the app-level memory “Working on an AI coding assistant.” With `combined`, the same request can also retrieve the user-level memory “Experienced Node.js developer.” The portfolio project “Building a financial portfolio application” belongs to Application B's scope.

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

### User-wide memory deletion

`DELETE /v1/users/{userId}/memories` is a local operator action. In one transaction, purge the user's memories, evidence, versions, embeddings and derived index entries, conflict records, event metadata, and idempotency records across all scopes. Return `204 No Content` after commit, including when a repeated call finds no data. Return `400 Bad Request` if the request supplies `applicationId`.

## 10. Technical architecture

| Component | Direction |
|---|---|
| API | Node.js with Hapi |
| Database | PostgreSQL as system of record. The app connects using a PostgreSQL connection string. |
| Semantic search | pgvector, supplemented by structured search |
| Model integration | Direct OpenAI integration for extraction and embeddings. Configure OpenAI credentials separately from the database connection string. |
| Deployment | The Node.js app runs directly on the laptop. PostgreSQL with pgvector runs in a Docker container on the same laptop. |

The ingestion handler calls OpenAI within the request. The engine reconciles extracted statements within the submitted scope, then commits event metadata, memory changes, evidence, conflict records, embeddings, and the idempotency record in one PostgreSQL transaction. The retrieval handler combines structured and semantic search and ranks eligible memories before returning a context package.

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

Build a versioned benchmark with 20 synthetic or de-identified multi-turn scenarios and expected facts for each. Cover explicit and inferred facts, duplicates, changed preferences, contradictions within and across scopes, temporal validity, weak inferences, corrections, and deletions. Include exact and combined requests across different users, separate applications, and requests without an application ID.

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

- A developer can use the quickstart to run Hapi directly on the laptop, connect to PostgreSQL with pgvector in Docker using a connection string, and configure OpenAI credentials separately.
- `POST /v1/events` returns `201 Created` with the persisted event ID and resulting memory IDs. A valid event that yields no memories returns an empty `memoryIds` list.
- Failed ingestion leaves no partial writes. Successful ingestion retains event metadata and verbatim evidence with source and extraction details and discards the raw payload. A retry with the same idempotency key and payload returns the original committed response and reuses the existing records.
- Valid new memories become active by default, including low-confidence memories. Equivalent statements reuse the same active memory within a scope. Clear changes supersede older memories while preserving history.
- In the Node.js example, Application A's default `exact` retrieval can return its coding project and `combined` can also return the user's Node.js experience. Scope tests cover omitted application IDs in both modes, exact memory lists and profiles, and isolation from Application B and other users.
- At the default cutoff, a `0.99` explicit statement and a `0.85` inference pass the confidence check. A `0.45` inference stays active and is excluded from default context. Test changes to the service cutoff, request overrides including equality at the cutoff, and the `includeInferred` filter.
- Same-scope unresolved conflicts leave both memories active with a conflict link. Test default exclusion and warnings for relevant same-scope and cross-scope conflicts, including when exclusion leaves empty context. Test cross-scope conflicts with a member below the cutoff and with a one-memory limit. Test opt-in with confidence, lifecycle, and result limits, and verify that corrections and lifecycle changes update stored conflicts.
- Retrieval honors validity, suppression, and request filters and returns provenance for selected memories. Suppressed, archived, superseded, and deleted memories are excluded.
- Developers can list, search, inspect, correct, suppress, archive, and delete memories through REST. Corrections create versions, and deletion takes effect immediately in retrieval and removes derived index entries through the documented workflow.
- User-wide deletion returns `204` after purging the user's memories, evidence, history, event and retry records, conflict records, and derived data across scopes. Test repeat deletion, rejected application selectors, and preservation of another user's data.
- The sample application submits turns through `POST /v1/events`, calls `POST /v1/context/retrieve`, and passes the returned context to its model.
- Automated tests cover ingestion success, empty results, rollback and retry safety, extraction, conflict handling, retrieval, and memory mutations.
- The 20-scenario benchmark reports results against the POC quality targets and all five end-to-end baselines.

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

## 14. Assumptions and open questions

The initial distribution is open source and self-hosted. Integrating applications supply user IDs and optional application IDs and own the final model call.

### Open questions

- Which OpenAI models should the POC use for extraction and embeddings?

## Appendix A. Example memory

```json
{
  "id": "mem_001",
  "userId": "usr_123",
  "applicationId": "app_ide_assistant",
  "category": "preferences",
  "content": "Prefers JavaScript over TypeScript for application code",
  "sourceType": "explicit",
  "confidence": 0.99,
  "importance": 0.85,
  "status": "active",
  "observedAt": "2026-11-25T15:30:00Z",
  "validFrom": "2026-11-25T15:30:00Z",
  "validUntil": null,
  "evidence": [
    {
      "eventId": "evt_789",
      "role": "user",
      "excerpt": "For application code, I prefer JavaScript over TypeScript.",
      "observedAt": "2026-11-25T15:30:00Z",
      "extractedAt": "2026-11-25T15:30:02Z",
      "extractionMethod": "model",
      "extractionModelId": "<configured-model-id>",
      "promptVersion": "v1"
    }
  ],
  "version": 1
}
```

## Appendix B. Retrieval contract

Return a context package with `status`, `requestId`, compact `context` text, `memoryIds`, `provenance`, and `warnings`. For each selected memory, `provenance` includes its `memoryId` and `evidence` using the evidence fields in Appendix A. Keep warning codes in `warnings` and include only selected memories in the context text, IDs, and provenance.

Return one `UNRESOLVED_MEMORY_CONFLICT` warning when a relevant unresolved conflict involves a memory that passes the other eligibility filters. The warning applies both when the engine withholds conflicting facts and when the application opts in. If conflict exclusion removes every otherwise eligible memory, return empty context with the warning.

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
