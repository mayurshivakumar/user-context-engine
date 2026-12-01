# Preserve ingestion replays after memory deletion

An ingestion can create several memories, each of which can later be deleted independently. Retain the original ingestion response for idempotent replay even when it contains a deleted ID, which now returns `404` when read. This lets a client recover the original transaction outcome after the corresponding memory, evidence, and derived data have been removed in a single transaction.

[ADR 0007](0007-return-current-profile-fields-with-ingestion-receipts.md) defines the retained response as the ingestion receipt and specifies how to generate current profile fields on replay.
