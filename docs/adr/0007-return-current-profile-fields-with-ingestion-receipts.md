# Return current profile fields with ingestion receipts

For message events, generate `profileFields` from the current profile-eligible memories referenced by the receipt's `memoryIds`. Persist the original status and receipt for idempotent replay as in [ADR 0004](0004-preserve-ingestion-replays-after-memory-deletion.md), and recompute the fields in the transaction or snapshot that reads the receipt. This lets clients recover the committed IDs while keeping the generated fields subject to deletion, correction, suppression, and the other profile eligibility rules.
