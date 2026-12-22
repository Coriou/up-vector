# Changelog

## Unreleased

### Before updating

- The Redis 8 Compose override moves from 8.2.13 to 8.12.2 and reuses the same volume. [Back up and rehearse the upgrade](docs/RUNBOOK.md#updating-the-redis-8-override) before starting it. The base file still uses Redis Stack 7.4.
- Run one up-vector process per standalone Redis database. Writes use multi-key Lua scripts. Reset-all requires `FT._LIST`.
- Check [namespace recovery](README.md#namespace-changes-and-recovery) before retrying a rename or rolling back. A blind retry with `deleteExisting: true` can replace the target if a writer has reused the source name.

### Changes for clients

- Writes wait during a reset, deletion or rename of the same namespace. Interrupted renames reserve both names until recovery. The server returns the parameters needed to resume in a `400` error on blocked writes.
- Chunked uploads now count towards the request deadline. Before its first command a request can wait for Redis until that deadline. A connection change between commands returns `503`. Work already sent can still finish after a `504`.
- The command that writes a vector now registers its namespace and, for `/upsert-data`, marks it for embedding. Batches can still be partially written.
- Filtered searches reduce extra candidates to fit the read budget. [Short results remain possible](README.md#known-limits). Filtered deletions recheck metadata and can return `409` on repeated changes.
- Deletions can continue beyond 10,000 scan calls until the request deadline. An empty index reports the configured embedding dimension when applicable.
- The server now uses Hono 5 and Bun 1.5. CI checks the SDK and REST API against Redis Stack 7.4, Redis 8.2 and Redis 8.12.
