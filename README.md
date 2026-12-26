# User Context Engine

User Context Engine extracts and stores user memories with source evidence, then retrieves relevant context for an integrating application. The application owns the final model call. The local P0 implements the REST contract and retrieval rules in the [PRD](user_context_engine_prd.md).

## How it works

```mermaid
sequenceDiagram
  accTitle: From an earlier interaction to a later answer
  accDescr: The application submits an event and later retrieves context from the engine for its own model call.
  participant App as Application
  participant Engine as Local Hapi engine
  participant DB as PostgreSQL<br/>with pgvector

  App->>Engine: Submit turns or profile fields
  Engine->>DB: Save scoped memories and evidence
  Engine-->>App: Event and memory IDs
  App->>Engine: Request context for a new question
  Engine->>DB: Search selected scopes
  DB-->>Engine: Candidate memories and evidence
  Engine-->>App: Ranked memories and warnings
  Note over App: App calls its<br/>answer model
```

Follow a project preference from one conversation to a later answer, then see how to correct or remove it. [Atlas walkthrough](docs/visual-guide.md)

## Quickstart

Run these commands with Docker running locally and Node.js 24 selected. PostgreSQL runs in Docker. Hapi runs directly on the laptop.

```sh
nvm use
npm ci --registry=https://registry.npmjs.org
cp .env.example .env  # First run only
docker compose pull
docker compose up -d --wait
npm run db:migrate
npm start
```

Open [Swagger UI](http://127.0.0.1:3000/) to see examples and try the nine P0 operations. The [OpenAPI document](http://127.0.0.1:3000/swagger.json) is available as JSON. Both Hapi and PostgreSQL bind to loopback. The local API trusts its callers with access to every user and application scope.

`DATABASE_URL` in `.env` points to the Compose database. `npm run db:migrate` applies pending migrations, including `CREATE EXTENSION vector` on first run. Compose uses a named volume to retain data across restarts. Stop the database with `docker compose stop`.

When upgrading from schema version 1, stop any Hapi processes using the database, run `npm run db:migrate`, and start Hapi with the updated code. Version 2 initializes the purge epoch from existing generations.

Hapi requires `MODEL_PROVIDER=openai`, `OPENAI_TEXT_MODEL`, and `OPENAI_EMBEDDING_MODEL`. A new `.env` copied from `.env.example` includes these settings. In an existing `.env`, add the provider setting, rename `OPENAI_EXTRACTION_MODEL` to `OPENAI_TEXT_MODEL` if present, and fill any missing model values from `.env.example`. Restart Hapi after changing `.env`.

Set `OPENAI_API_KEY` in `.env` for live model calls. With a blank key, Swagger and memory inspection are available, model-dependent writes return `503 OPENAI_NOT_CONFIGURED`, and retrieval falls back to structured search with `SEMANTIC_SEARCH_UNAVAILABLE`.

Memory extraction, sample answers, benchmark answers, and grading all use `OPENAI_TEXT_MODEL` with strict Structured Outputs and `store: false` on the OpenAI Responses API. Leave `OPENAI_REASONING_EFFORT` blank to use OpenAI’s default for the model. A configured effort applies to all of these calls. Choose a model that supports Structured Outputs and any effort you set. Choose an `OPENAI_EMBEDDING_MODEL` that supports 1,536 dimensions. OpenAI applies separate data retention controls to what it receives. [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

## Debug in VS Code

Start the database and apply migrations, then select **User Context Engine (nodemon)** in Run and Debug to restart Hapi when files in `src/` change. Select **User Context Engine** for a single launch. Both profiles use Node.js 24 on your `PATH` and load `.env` from the workspace. Stop any existing Hapi process on the same port before launching.

Run `npm run dev` to use nodemon from a terminal.

To see API response bodies in the terminal logs, set `LOG_RESPONSE_BODY=true` in `.env` and restart Hapi. JSON bodies from `/v1/` appear as `responseBody` on the request log line and can include stored memories, verbatim evidence, and provider error text. By default, logs contain only request metadata.

## API conventions

- `POST /v1/events` accepts either `messages` or `profileFields`. Message events return generated `profileFields` from the event's memories that qualify for the current profile. With the same input, `Idempotency-Key` replays the committed event and memory IDs and recomputes generated fields. Individual memory mutations also accept keys. The user-wide purge applies to current data every time. Supply real calendar timestamps with a UTC offset. Invalid timestamps return `400`.
- `GET /v1/users/{userId}/memories` takes optional `applicationId`, `q`, `limit`, and `offset`. The default page size is 25. List and detail responses expose lifecycle and suppression state. Detail includes the current `evidence`, `validityEvidence`, and prior `versions`.
- A memory is valid from `validFrom` until immediately before `validUntil`. Date-only and relative dates use the event’s `timeZone`, which defaults to UTC. A scheduled replacement takes effect at its start. Archiving or deleting it before then recalculates later scheduled transitions. [Timeline decision](docs/adr/0006-reconcile-memory-periods-by-effective-time.md)
- To correct or reaffirm a claim, `PATCH /v1/memories/{memoryId}` accepts `claim` and `content` together. To correct dates, supply `validFrom`, `validUntil`, or both. A `null` `validUntil` clears the original end. An overlapping equivalent active memory returns `409 MEMORY_ALREADY_EXISTS` with its ID in `error.details.existingMemoryId`. Send `{ "status": "archived" }` to archive a memory.
- `POST /v1/context/retrieve` returns a ranked `context` array and `warnings`. Use each item's `content` in the answer prompt and its `memoryId` to look up evidence through `GET /v1/memories/{memoryId}`.
- Retrieval defaults to exact scope, 10 memories, and the configured confidence cutoff of `0.80`. `combined` adds the user's top-level scope when `applicationId` is supplied. Conflict warnings are determined before ranking and limits. The profile uses the exact scope and the default eligibility rules.
- Responses carry `X-Request-Id`. Engine errors use `{ "error": { "code": "…", "message": "…" } }`, with details when applicable. A refused, incomplete, or invalid extraction returns `502 UNUSABLE_MODEL_OUTPUT`. Upstream JSON errors carry the provider's status and body. Use the request ID to correlate metadata in server logs.

Timeline reconciliation applies when an affected scope is written. For a record created by an earlier build, inspect its evidence and validity through the detail endpoint. Use a correction for a known validity window, or ingest the original supporting input with a new idempotency key if it needs to be captured for a different period.

## Tests and evaluation

```sh
npm run lint
npm test
npm run benchmark:check
```

The tests run with real PostgreSQL and pgvector and deterministic model fixtures. They create and drop temporary databases using the local Compose role. Set `TEST_DATABASE_URL` to use a separate PostgreSQL connection with those permissions. An unset or blank override uses `DATABASE_URL`. The provider adapter tests use a loopback HTTP server to verify the strict schemas and error handling. These checks run with a blank key.

After setting `OPENAI_API_KEY`, run the smoke test while Hapi is listening. It submits synthetic conversation turns, retrieves context, and sends the context to a separate OpenAI model call with a strict answer schema. The sample prints the event, context package, and answer string.

```sh
npm run smoke:openai
npm run benchmark
```

The live benchmark runs its own loopback Hapi instance and a temporary database. It uses the [20 versioned synthetic scenarios](benchmark/scenarios.v3.json), compares extraction with all turns and user turns alone, and grades blinded answer pairs for correctness, relevance, and continuity. The grading schema requires an integer from 1 to 5 for each dimension. The JSON report in `.benchmark-results/` records model, prompt, and metric versions, scores, answer text, and the PRD metrics. Its reasoning effort fields are `null` when OpenAI supplies the default.

Extraction scoring uses decoded model claims, with separate counts for repeated and unsupported claims and separate reporting for validation and embedding failures. Confirmed-claim recall matches the claim and qualifiers independently of source type. Precision@5 measures relevant results among up to five returned slots and counts an empty result as a miss when the query expects relevant memories. Conflict loss uses the actual eligible set after conflict and confidence checks, before ranking and limits.
