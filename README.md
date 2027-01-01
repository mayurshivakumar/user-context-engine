# User Context Engine

User Context Engine extracts and stores user memories with source evidence, then retrieves relevant context for an integrating application. The application owns the final model call. The local API also serves structured profiles and on-demand summaries. [PRD](user_context_engine_prd.md)

[Architecture and request journeys](https://mayurshivakumar.github.io/user-context-engine/)

## Quickstart

From the repository root, start Docker with Compose available and select Node.js 24. With nvm, run `nvm install` to install the version in `.nvmrc`, or `nvm use` if you already have it.

```sh
npm ci --registry=https://registry.npmjs.org
test -f .env || cp .env.example .env
docker compose up -d --wait
npm run db:migrate
npm start
```

Hapi runs on the laptop and PostgreSQL with pgvector runs in Docker. Both bind to `127.0.0.1`. The API trusts local callers with access to all user and application scopes.

Once Hapi logs its `listening` event, try the API operations or inspect their schemas and examples. [Swagger UI](http://127.0.0.1:3000/) · [OpenAPI JSON](http://127.0.0.1:3000/swagger.json)

### Verify without an OpenAI key

Leave `OPENAI_API_KEY` blank and send a retrieval request from a second terminal.

```sh
curl -fsS -i http://127.0.0.1:3000/v1/context/retrieve \
  -H 'Content-Type: application/json' \
  --data '{"userId":"quickstart-demo","query":"Atlas backend"}'
```

Expect `200 OK`, an `X-Request-Id` header, and this body for a fresh demo user.

```json
{
  "context": [],
  "warnings": [{ "code": "SEMANTIC_SEARCH_UNAVAILABLE" }]
}
```

### Run the live example

Set `OPENAI_API_KEY` in `.env`, check that your account can access the configured models, and restart Hapi. Run the sample in a second terminal.

```sh
npm run smoke:openai
```

The sample submits synthetic Atlas conversation turns, retrieves context, and passes it to a separate OpenAI answer call. It prints the event receipt, context package, and answer. [Integration example](examples/integration.js)

### Stop the service

Press Ctrl+C in the Hapi terminal, then run `docker compose stop`. Compose keeps the database in a named volume for the next run.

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

## Configuration and upgrades

`DATABASE_URL` in `.env` points to the Compose database. `npm run db:migrate` applies pending migrations, including `CREATE EXTENSION vector` on first run. If you change `PORT`, use the new port in the quickstart URLs.

When upgrading from schema version 1, stop any Hapi processes using the database, run `npm run db:migrate`, and start Hapi with the updated code. Version 2 initializes the purge epoch from existing generations.

Hapi requires `MODEL_PROVIDER=openai`, `OPENAI_TEXT_MODEL`, and `OPENAI_EMBEDDING_MODEL`. A new `.env` copied from `.env.example` includes these settings. In an existing `.env`, add the provider setting, rename `OPENAI_EXTRACTION_MODEL` to `OPENAI_TEXT_MODEL` if present, and fill any missing model values from `.env.example`. Restart Hapi after changing `.env`.

With a blank OpenAI key, Swagger, memory inspection, and empty profile summaries are available. Model-dependent writes and summaries with eligible memories return `503 OPENAI_NOT_CONFIGURED`. Retrieval falls back to structured search with `SEMANTIC_SEARCH_UNAVAILABLE`.

Memory extraction, profile summaries, sample answers, benchmark answers, and grading all use `OPENAI_TEXT_MODEL` with strict Structured Outputs and `store: false` on the OpenAI Responses API. Leave `OPENAI_REASONING_EFFORT` blank to use OpenAI’s default for the model. A configured effort applies to all of these calls. Choose a model that supports Structured Outputs and any effort you set. Choose an `OPENAI_EMBEDDING_MODEL` that supports 1,536 dimensions. OpenAI applies separate data retention controls to what it receives. [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

## Debug in VS Code

Start the database and apply migrations, then select **User Context Engine (nodemon)** in Run and Debug. The profile uses Node.js 24 on your `PATH`, loads `.env` from the workspace, and restarts Hapi when files in `src/` change. Stop any existing Hapi process on the same port before launching.

Run `npm run dev` to use nodemon from a terminal.

To see API response bodies in the terminal logs, set `LOG_RESPONSE_BODY=true` in `.env` and restart Hapi. JSON bodies from `/v1/` appear as `responseBody` on the request log line and can include stored memories, verbatim evidence, and provider error text. By default, logs contain only request metadata.

## API conventions

- `POST /v1/events` accepts either `messages` or `profileFields`. Message events return generated `profileFields` from the event's memories that qualify for the current profile. With the same input, `Idempotency-Key` replays the committed event and memory IDs and recomputes generated fields. Individual memory mutations also accept keys. The user-wide purge applies to current data every time. Supply real calendar timestamps with a UTC offset. Invalid timestamps return `400`.
- `GET /v1/users/{userId}/memories` takes optional `applicationId`, `q`, `limit`, and `offset`. The default page size is 25. List and detail responses expose lifecycle and suppression state. Detail includes the current `evidence`, `validityEvidence`, and prior `versions`.
- A memory is valid from `validFrom` until immediately before `validUntil`. Date-only and relative dates use the event’s `timeZone`, which defaults to UTC. A scheduled replacement takes effect at its start. Archiving or deleting it before then recalculates later scheduled transitions. [Timeline decision](docs/adr/0006-reconcile-memory-periods-by-effective-time.md)
- To correct or reaffirm a claim, `PATCH /v1/memories/{memoryId}` accepts `claim` and `content` together. To correct dates, supply `validFrom`, `validUntil`, or both. A `null` `validUntil` clears the original end. An overlapping equivalent active memory returns `409 MEMORY_ALREADY_EXISTS` with its ID in `error.details.existingMemoryId`. Send `{ "status": "archived" }` to archive a memory.
- `POST /v1/context/retrieve` returns a ranked `context` array and `warnings`. Use each item's `content` in the answer prompt and its `memoryId` to look up evidence through `GET /v1/memories/{memoryId}`. [Retrieval flow diagram](docs/visual-guide.md#retrieve-context)
- Retrieval defaults to exact scope, 10 memories, and the configured confidence cutoff of `0.80`. `combined` adds the user's top-level scope when `applicationId` is supplied. Conflict warnings are determined before ranking and limits. The profile uses the exact scope and the default eligibility rules.
- `GET /v1/users/{userId}/profile/summary` generates cited statements for the exact scope. Omit `applicationId` for the user-level scope. A successful response includes UTC `asOf`, `summary`, `warnings`, and `Cache-Control: no-store`. Retry a `409 PROFILE_SUMMARY_INPUTS_CHANGED` by issuing a fresh GET. [Profile summary contract](user_context_engine_prd.md#profile-summary)
- Responses carry `X-Request-Id`. Engine errors use `{ "error": { "code": "…", "message": "…" } }`, with details when applicable. A refused, incomplete, or invalid extraction returns `502 UNUSABLE_MODEL_OUTPUT`. Upstream JSON errors carry the provider's status and body. Use the request ID to correlate metadata in server logs.

Timeline reconciliation applies when an affected scope is written. For a record created by an earlier build, inspect its evidence and validity through the detail endpoint. Use a correction for a known validity window, or ingest the original supporting input with a new idempotency key if it needs to be captured for a different period.

## Tests and evaluation

```sh
npm run lint
npm test
npm run benchmark:check
```

The tests run with real PostgreSQL and pgvector and deterministic model fixtures. They create and drop temporary databases using the local Compose role. Set `TEST_DATABASE_URL` to use a separate PostgreSQL connection with those permissions. An unset or blank override uses `DATABASE_URL`. The provider adapter tests use a loopback HTTP server to verify the strict schemas and error handling. These checks run with a blank key.

Set `OPENAI_API_KEY` in `.env` to run the live benchmark.

```sh
npm run benchmark
```

The live benchmark runs its own loopback Hapi instance and a temporary database. It uses the [20 versioned synthetic scenarios](benchmark/scenarios.v3.json), compares extraction with all turns and user turns alone, and grades blinded answer pairs for correctness, relevance, and continuity. The grading schema requires an integer from 1 to 5 for each dimension. The JSON report in `.benchmark-results/` records model, prompt, and metric versions, scores, answer text, and the PRD metrics. Its reasoning effort fields are `null` when OpenAI supplies the default.

Extraction scoring uses decoded model claims, with separate counts for repeated and unsupported claims and separate reporting for validation and embedding failures. Confirmed-claim recall matches the claim and qualifiers independently of source type. Precision@5 measures relevant results among up to five returned slots and counts an empty result as a miss when the query expects relevant memories. Conflict loss uses the actual eligible set after conflict and confidence checks, before ranking and limits.

## Publish the documentation

In the GitHub repository, go to **Settings → Pages**, choose **Deploy from a branch**, then select `main` and `/docs`. The project site is served at [mayurshivakumar.github.io/user-context-engine](https://mayurshivakumar.github.io/user-context-engine/). [GitHub Pages setup](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

Editable diagram specifications live in [docs/assets/archify](docs/assets/archify). The site uses the adjacent Archify HTML viewers and PNG exports.
