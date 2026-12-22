# Maintaining up-vector

Use with [Maintenance](MAINTENANCE.md). This dense vector API uses Redis Search and can send text to an embedding provider.
Treat all inputs as untrusted. Data loss, resurrected records and writes after reported failure or timeout count as high.

## Audit scopes and sensitive upstreams

Paths start in `src/`. Audit patches affecting access, provider calls, writes, stored bytes, indexes, limits, reconnects or deployment.

| Scope | Read and check |
| --- | --- |
| Storage | `translate/`, `merge-patch.ts`, `types.ts`, `redis.ts`, write routes. Check vector bytes, metadata patches, Redis replies and scores. |
| Access | `server.ts`, `middleware/`, `config.ts`, `routes/`, `filter/`, `embedding.ts`, `errors.ts`, `logger.ts`, `metrics.ts`. Check tokens, key construction and redaction. |
| Limits | `server.ts`, `read-budget.ts`, `request-context.ts`, `middleware/timeout.ts`, `routes/`, `index.ts`, `shutdown.ts`. Check body, batch and read limits, deadlines, waits for Redis and drain. |
| API | Compare `routes/` with the locked `@upstash/vector` client and README. Check paths, defaults, unsupported fields, errors and retries. |
| Concurrency | `redis*.ts`, `namespace-gate.ts`, `translate/index.ts`, `routes/`, `shutdown.ts`. Check reconnects, index creation, interrupted renames and concurrent writes during namespace changes. |
| Deployment | From the root inspect Dockerfile, Compose, `scripts/` and `.github/`. Check volumes, ports, pins and publication gates. |

- Hono 5 → Access and Limits. Check routing, logs, middleware order and timeouts. Zod → Access. SDK → API.
- Bun 1.5 → Storage, Concurrency and Deployment. Sweep before the next minor. Test binary values and reconnects across deadlines.
- TypeScript 7 → Deployment. Check type definitions and build output. Confirm that a deliberate type error still fails.
- Redis and Stack → Storage, Concurrency and Deployment. Test covers Stack 7.4, Redis 8.2 and the latest Redis (8.12), plus data upgrades to it.
  Dependabot updates the Compose files only. Move the `test.yml` matrix and upgrade steps by hand to match.

## Checks and deployment

- Match both Dockerfile stages, `@types/bun`, two `test.yml` pins, `compat.yml` and `BUN_PIN` in `maintenance.yml`. Keep the latest Bun job floating.
- Require `test.yml` on PRs and deployments. Pushes are path-filtered. Its checks are `Unit Tests` (with audit, types and lint), `Docker artifact smoke`
  (with data upgrades) and `Integration + Compatibility (…)` for `Redis Stack`, `Redis 8.2` and `Redis latest`.
- Mondays UTC, `compat.yml` at 09:00 tests the latest SDK on Stack. At 09:30 `maintenance.yml` runs `bun audit`, Bun and Redis canaries and smoke.
  Both can post issues. Dependabot alerts and secret scanning are off. No code scanning results. Recheck settings each Sweep.
- Use the [Stack migration guide](RUNBOOK.md#moving-from-redis-stack-to-redis-8) for rehearsal and rollback. The override uses a separate volume,
  which a newer Redis [upgrades one way](RUNBOOK.md#updating-the-redis-8-override).
  For standalone RDB use `redis-cli --rdb <file>` on the backend. Require 200 and `"redis":"connected"` at `GET /health`. Docker’s `/` skips Redis.
- With `Authorization: Bearer <token>`, compare `GET /info` namespace counts, dimension and metric. For empty data check counts and configuration.
  Repeat `POST /fetch` with `ids` and `includeVectors: true`, then `POST /query` with a known `vector` and `topK`. Check values and hits.
  Append `/<namespace>` for each populated non-default namespace. See [past decisions](audits/).
- Before a deployment that changes this code or rolls it back, check `HLEN _upvector_renames`. See [recovery](../README.md#namespace-changes-and-recovery).
- Documented limits are settled. See [known limits](../README.md#known-limits) and the unsupported rows under [compatibility](../README.md#api-compatibility).

## Manual GHCR publication

Require the latest `main` run of each of `test.yml`, `compat.yml` and `maintenance.yml` to succeed on the watched SHA.
Run `gh workflow run publish.yml --ref main`. It builds and smoke-tests amd64 only, rechecks the gates and pushes `sha-<full-SHA>`
then `latest`, without a Git tag. Check visibility. Save the summary digest even on partial failure. Roll back by digest.
