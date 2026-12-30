# Repository guidelines

## Project structure

The User Context Engine POC runs a local Hapi service backed by PostgreSQL with pgvector.

- Runtime code lives in `src/`, versioned migrations in `src/migrations/`, and integration tests in `test/`.
- For OpenAI text generation, define a strict Zod output schema and use the shared Responses parser in `src/provider.js`.
- Use `user_context_engine_prd.md` for product requirements, the REST API contract, and acceptance criteria.
- Use `CONTEXT.md` for domain terms such as scope, claim, and evidence authority. Update it when a domain definition changes.
- Consult `docs/adr/` before changing claim comparison, purge concurrency, retrieval conflicts, ingestion replay, or validity corrections. Name new decision records `NNNN-short-decision-title.md` using the next four-digit number.
- For changes to effective dates, memory ID reuse, or scheduled replacements, read PRD §8 and the timeline decision. [ADR 0006](docs/adr/0006-reconcile-memory-periods-by-effective-time.md)

## Local development

Use Node.js 24 and the public npm registry. Follow the `README.md` quickstart for Compose, `.env`, migrations, and VS Code. Run `git diff --check` on unstaged changes and `git diff --cached --check` on staged changes, including new files. Keep `.env` ignored and update `.env.example` when adding settings.

## Style and naming

Use sentence-case Markdown headings and two-space indentation in fenced `json` examples. Put API routes, fields, and error codes in backticks. Preserve the contract’s spelling and casing, such as `applicationId` and `UNRESOLVED_MEMORY_CONFLICT`.

## Verification and testing

Run `npm run lint` and `npm test` against the local Compose database. Use deterministic provider fixtures for endpoint tests. For provider changes, use loopback HTTP fixtures to verify structured requests and error mapping. Check behavior changes against PRD §12. For REST contract changes, verify the generated `/swagger.json` constraints and examples against HTTP behavior.

For retrieval changes, verify the response shape, candidate filters, and warnings against Appendix B. Check the sample integration and benchmark when changing the retrieval response. For evaluation changes, follow PRD §11 using synthetic or de-identified conversations, test the runner with deterministic fixtures, and run `npm run benchmark:check`.

When profile eligibility changes, check the structured profile, generated ingestion `profileFields`, and profile summary inputs. For summary changes, test eligibility across the full scope before the model input cap and recheck the inputs in a fresh snapshot after generation.

## Commits and pull requests

Start commit subjects with an imperative verb, as in `Refine retrieval workflow and conflict handling in Product Requirements Document`. In pull requests, summarize the behavior or decision affected, record how you verified the change, and link relevant PRD sections, decision records, or issues.
