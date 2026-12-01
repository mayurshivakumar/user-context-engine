# Prevent in-flight writes after a user purge

Ingestion calls OpenAI before it opens a write transaction, so a purge can finish while ingestion is still waiting to write. A user-wide purge removes committed memory data and prevents earlier ingestion requests from committing afterward. Requests submitted after the purge are new attempts when their previous idempotency records have been erased.

Reissuing a purge is a new reset of current data. The purge removes idempotency records with the rest of the user's memory data.
