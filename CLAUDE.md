# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Repository state

`src/server.js` composes the Hapi application with injected provider and persistence interfaces. Start the service and run verification using the commands in `README.md`.

## How the documents fit together

- `user_context_engine_prd.md` is the source of truth. Its header carries a version and date; recent commits bump the version for substantive changes.
- `CONTEXT.md` defines domain terms. Use them exactly (for example, **evidence authority** is not **confidence**, and **suppression** is not **archiving**).
- `docs/adr/` records claim comparison, purge fencing, candidate expansion, ingestion replay, validity correction, and timeline decisions.

## Cross-cutting behavior to keep consistent

Rules are stated in several PRD sections, so an edit in one place usually needs matching edits elsewhere: §6 (workflows), §7 (FR table), §8 (data model), §9 (REST), §12 (acceptance criteria), and Appendices A and B.

- In **ingestion** (`POST /v1/events`), the provider parses extraction against its strict schema. The handler checks citations and dates before generating embeddings. After the required OpenAI calls succeed outside any DB transaction, the handler commits the event, memories, evidence, conflicts, embeddings, and idempotency record in one write transaction. Raw input is never persisted. Failures leave no durable records, and OpenAI errors pass through to the caller.
- **Idempotency**: keys are scoped by operation and target (for ingestion, the exact user and application scope). The digest is computed over canonical JSON, with array order preserved, before server timestamps. Replays return the original response even if its memory IDs were later deleted (ADR 0004). A purge erases idempotency records and invalidates earlier in-flight ingestions with `INGESTION_INVALIDATED_BY_PURGE` (ADR 0002).
- **Memory model**: a memory's claim is a relationship, a value, and qualifiers, compared through the catalog in §8. Lifecycle `status` (`active`, `superseded`, `archived`), `suppressedAt`, and unresolved `MemoryConflict` links are three independent axes. A new contradictory assertion alone never supersedes. Only explicit evidence of a change does.
- **Memory timelines** reconcile by effective time within the exact scope. Late evidence belongs to the validity period it supports. An archive or delete before a scheduled switch takes effect rebuilds the affected pending transitions (ADR 0006).
- **Corrections** record a version and carry forward evidence that still applies. A validity-only correction carries forward the current claim evidence and records the date change separately (ADR 0005). Check the projected intervals for overlapping equivalent memories before committing changes.
- **Retrieval** (`POST /v1/context/retrieve`) searches, expands comparable memories, and applies candidate filters, conflict blocking, and the confidence cutoff before ranking and `limits.maxMemories`. It determines `UNRESOLVED_MEMORY_CONFLICT` before ranking and limits for either value of `includeConflicts`. The response contains the ranked `context` array and `warnings`. The benchmark uses `X-Request-Id` to match retrieval diagnostics. [ADR 0003](docs/adr/0003-expand-retrieval-candidates-for-conflicts.md) · [PRD Appendix B](user_context_engine_prd.md#appendix-b-retrieval-contract) · [PRD §12 conflict cases](user_context_engine_prd.md#conflict-cases)
- **Profile summaries** (`GET /v1/users/{userId}/profile/summary`) reuse full-scope profile eligibility before selecting model inputs. Complete the first read-only snapshot before calling OpenAI, then compare the ordered inputs against a new snapshot evaluated at the current time. A mismatch returns `PROFILE_SUMMARY_INPUTS_CHANGED`. [PRD profile summary contract](user_context_engine_prd.md#profile-summary)
- **Scope**: `exact` mode matches the exact scope. `combined` mode adds the user-level scope plus cross-scope contradiction checks. Memory lists, profiles, and reconciliation always use the exact scope.
