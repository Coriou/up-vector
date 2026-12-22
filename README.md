# up-vector

[![CI](https://github.com/Coriou/up-vector/actions/workflows/test.yml/badge.svg)](https://github.com/Coriou/up-vector/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun)](https://bun.sh)

Run dense vector search on your own Redis server with the [Upstash Vector](https://upstash.com/docs/vector/overall/getstarted) HTTP API and `@upstash/vector` SDK. Send your own vectors or configure an embedding provider to index and search text.

up-vector uses Redis Search and HNSW on a standalone Redis server. Run one up-vector process per database. See [API compatibility](#api-compatibility) for the supported subset and [known limits](#known-limits) for filtering, pagination and memory use. For standard Redis commands, see [up-redis](https://github.com/Coriou/up-redis).

## Quick Start

**Upgrading an existing installation?** Read the [changelog](CHANGELOG.md) first. The base Compose file keeps the original Redis Stack volume. The Redis 8 override uses a **separate volume** that starts empty. Follow the [migration guide](docs/RUNBOOK.md#moving-from-redis-stack-to-redis-8) to move your data. If you already use the override with Redis 8.2, [back up before starting 8.12](docs/RUNBOOK.md#updating-the-redis-8-override).

For a **new installation** on Linux or macOS, use Redis 8.12. [Redis Stack no longer receives maintenance updates](https://github.com/redis-stack).

```bash
git clone https://github.com/Coriou/up-vector.git
cd up-vector
cp .env.example .env
```

In `.env`, set `UPVECTOR_TOKEN` to a new secret (generate one with `openssl rand -hex 32`). Add this line to select Redis 8.

```dotenv
COMPOSE_FILE=docker-compose.yml:docker-compose.redis8.yml
```

The stack intentionally publishes **no host port** (`expose` only), so platform proxies
like [Coolify](https://coolify.io) can join the Docker network and front the service directly.
For local access, add the following override before `up -d`. If you set `COMPOSE_FILE`, append `:docker-compose.override.yml` to it.

```yaml
# docker-compose.override.yml
services:
  up-vector:
    ports: ["127.0.0.1:${UPVECTOR_PORT:-8080}:8080"]
```

Start the services with `docker compose up -d`. With the local port override, the default address is `http://localhost:8080`.

## Usage with @upstash/vector

Set the URL and token on the SDK client.

```typescript
import { Index } from "@upstash/vector"

const index = new Index({
  url: "http://localhost:8080",  // ← your up-vector instance
  token: "your-token-here",
})

// Upsert vectors
await index.upsert([
  { id: "doc-1", vector: [0.1, 0.2, 0.3], metadata: { title: "Hello" } },
  { id: "doc-2", vector: [0.4, 0.5, 0.6], metadata: { title: "World" } },
])

// Query with KNN similarity search
const results = await index.query({
  vector: [0.1, 0.2, 0.3],
  topK: 5,
  includeMetadata: true,
  filter: "title = 'Hello'",
})

// Dense-vector SDK methods work: fetch, delete, update, range, reset, info, namespaces
```

## RAG Quickstart

### Client-generated embeddings

Use your own embedding function and a separate namespace for each model.

```typescript
const chunks = index.namespace("chunks")
const chunkEmbedding = await embed("Upstash Vector stores embeddings")

await chunks.upsert({
  id: "chunk-1",
  vector: chunkEmbedding,
  data: "Upstash Vector stores embeddings",
  metadata: { source: "docs" },
})

const queryEmbedding = await embed("Where are embeddings stored?")
const matches = await chunks.query({
  vector: queryEmbedding,
  topK: 5,
  includeData: true,
  includeMetadata: true,
})
```

### Server-generated embeddings

Set an embedding provider on the server and restart it. The SDK sends raw text to `/upsert-data` and `/query-data`. The server forwards the text to your provider.

```bash
UPVECTOR_EMBEDDING_PROVIDER=openai
UPVECTOR_EMBEDDING_API_KEY=sk-...
UPVECTOR_EMBEDDING_MODEL=text-embedding-3-small
# Optional but recommended when you want a fixed index dimension:
UPVECTOR_EMBEDDING_DIMENSION=1536
```

```typescript
const articles = index.namespace("articles")
await articles.upsert({
  id: "chunk-1",
  data: "Upstash Vector stores embeddings",
  metadata: { source: "docs" },
})

const matches = await articles.query({
  data: "Where are embeddings stored?",
  topK: 5,
  includeData: true,
  includeMetadata: true,
})
```

`/upsert-data` stores the original text in the vector's `data` field after embedding it. `/query-data` embeds the query text, then returns the same result shape as `/query`.

## REST API

Replace the sample token with your own. The last two examples require an embedding provider.

```bash
# Upsert vectors
curl -X POST http://localhost:8080/upsert \
  -H "Authorization: Bearer your-token-here" \
  -H "Content-Type: application/json" \
  -d '[{"id":"doc-1","vector":[0.1,0.2,0.3],"metadata":{"title":"Hello"}}]'

# Query
curl -X POST http://localhost:8080/query \
  -H "Authorization: Bearer your-token-here" \
  -H "Content-Type: application/json" \
  -d '{"vector":[0.1,0.2,0.3],"topK":5,"includeMetadata":true}'

# Upsert raw text through the configured embedding provider
curl -X POST http://localhost:8080/upsert-data/articles \
  -H "Authorization: Bearer your-token-here" \
  -H "Content-Type: application/json" \
  -d '[{"id":"doc-1","data":"Upstash Vector stores embeddings","metadata":{"source":"docs"}}]'

# Query raw text through the configured embedding provider
curl -X POST http://localhost:8080/query-data/articles \
  -H "Authorization: Bearer your-token-here" \
  -H "Content-Type: application/json" \
  -d '{"data":"Where are embeddings stored?","topK":5,"includeData":true}'
```

## API Compatibility

Implements the dense-vector subset of the [Upstash Vector REST API](https://upstash.com/docs/vector/api/endpoints), plus dense `/upsert-data` and `/query-data` through a configurable embedding provider. CI also tests it with the real `@upstash/vector` SDK.

| Surface | Status | Notes |
|----------|--------|-------|
| Dense `POST /upsert[/{namespace}]` | Supported | Up to 1,000 vectors per request. Replacing a vector clears omitted metadata and data |
| Dense `POST /query[/{namespace}]` | Supported | KNN + metadata filtering (see [known limits](#known-limits)); batch query supported (up to 100 queries — also applies to `/query-data`) |
| `POST /upsert-data[/{namespace}]` | Supported | Dense only; requires `UPVECTOR_EMBEDDING_PROVIDER`; stores raw text as `data` |
| `POST /query-data[/{namespace}]` | Supported | Dense only; requires `UPVECTOR_EMBEDDING_PROVIDER`; same result shape as `/query` |
| `GET/POST /fetch[/{namespace}]` | Supported | IDs (up to 1000 per request) and prefix (first 1000 results); include metadata/vectors/data |
| `DELETE/POST /delete[/{namespace}]` | Supported | IDs (up to 1000 per request), prefix, or filter. A filter rechecks metadata before deleting and can return `409` on repeated changes. Earlier deletions stand |
| `POST /update[/{namespace}]` | Supported | Dense vector, data, OVERWRITE and PATCH metadata |
| `GET/POST /range[/{namespace}]` | Supported | Offset cursor pagination; see [known limits](#known-limits) |
| `GET/POST /random[/{namespace}]` | Supported | Returns one random dense vector or `null` |
| `DELETE/POST /reset[/{namespace}]` | Supported | Omit `all` for one namespace. **Any** `all` parameter, even `?all=false`, resets every namespace. Registered names remain |
| `GET/POST /info` | Supported | Reports counts and a single dimension. Uses `UPVECTOR_DIMENSION`, then the first populated index with a known dimension, then `UPVECTOR_EMBEDDING_DIMENSION` if a provider is enabled, else `0` |
| Namespace list/delete/rename | Supported | See [rename recovery](#namespace-changes-and-recovery) before retrying. Names can contain spaces, Unicode and `#`. Redis key isolation requires rejecting `:`, control characters and glob characters (`*`, `?`, `[`, `]`, `\`). |
| Sparse indexes and sparse vectors | Unsupported | Requests with `sparseVector` are rejected; see [sparse/hybrid architecture](./docs/architecture/sparse-hybrid.md) |
| Hybrid indexes and fusion/query modes | Unsupported | No dense+sparse fusion yet |
| Resumable query endpoints | Unsupported | Return explicit `501`; no cursor/session parity |
| Empty `filter` strings | Intentional deviation | Upstash documents `filter: ""` as "no filter"; up-vector rejects it with `400` (almost always a client bug — dynamic filter builders producing `""`). Pass `filter` as `undefined` for unfiltered queries |
| Upstash-hosted embedding models | Partial | OpenAI-compatible self-host/provider path only, not Upstash's hosted model catalog |

Use POST for `/fetch` and `/range` when your client cannot send a JSON body with GET.

### Metadata Filtering

```
status = 'active' AND score >= 0.8
genre IN ('comedy', 'drama') AND year > 2020
tags CONTAINS 'featured'
geography.continent = 'Asia'
title GLOB 'The *' OR (rating >= 4.5 AND reviews > 100)
HAS FIELD premium
```

Supported operators include `=`, `!=`, `<`, `<=`, `>`, `>=`, `GLOB`, `NOT GLOB`, `IN`, `NOT IN`, `CONTAINS`, `NOT CONTAINS`, `HAS FIELD`, `HAS NOT FIELD`, `AND`, `OR`, parentheses, dot notation, array indexing.

### Known limits

**Filters apply after the vector search.** up-vector asks Redis for up to `3 × topK` candidates and filters them in memory. A selective filter can return fewer than `topK` results, even zero, without warning. Matches outside those candidates are missed.

- For one filtered query without vectors or data in the response, the 64 MiB read budget reduces the extra candidates starting at `topK` 163. At 488 there are no extras. Above 488 the request returns `400`. With `includeData`, those thresholds are 4 and 10. Returning vectors also uses the budget. A batch shares one budget across all queries.
- For more matches, raise `topK` within the budget and trim the results yourself. To leave more room for candidates, request the text separately with `/fetch`, 10 IDs at a time. For a common equality filter, consider a namespace per value.

**Every `/range` page scans the database and sorts all matching IDs.** Even with `limit: 10`, a namespace of 100,000 vectors can mean holding and sorting 100,000 IDs per request. Concurrent exports can exhaust memory. The cursor is an offset in this sorted list. Writes between pages can cause missing or repeated rows. Pause writes for a consistent export and run one export at a time.

`/range`, `/random`, `/fetch` by prefix and namespace renames can return `400` if a scan needs more than 10,000 calls. That is roughly a million keys **in the entire Redis database**, including unrelated applications. The exact count varies. A dedicated database helps.

**Large upserts need memory.** A rough estimate for a dense batch is two to three times its JSON body size while it is written. This varies with the input and can be higher. Several simultaneous 32 MiB requests can use hundreds of megabytes. up-vector does not cap concurrent upserts. Send smaller batches one at a time, reduce `UPVECTOR_MAX_BODY_SIZE` or limit concurrency at your reverse proxy.

**Uploads count towards the request deadline.** A chunked upload still in progress at the deadline normally gets `504` and the connection closes. With `UPVECTOR_REQUEST_TIMEOUT=0`, there is no application deadline. Limit upload time and concurrent connections at the reverse proxy.

## When to Use This

Choose up-vector if you want to run dense search on a standalone Redis server and manage your own data and embedding provider. Test recall, memory use and latency on representative data, especially for selective filters or large exports.

For sparse or hybrid indexes, resumable queries or Upstash-hosted models, use a service that supports those features.

## Configuration

These are the application defaults. The base Compose file connects to `redis://redis:6379` and sets the internal HTTP port to `8080`. Use a Compose override to change those container settings.

| Variable | Default | Description |
|----------|---------|-------------|
| `UPVECTOR_TOKEN` | — | **Required.** Bearer token for API authentication |
| `UPVECTOR_REDIS_URL` | `redis://localhost:6379` | Redis connection URL. The server needs the Search module (Redis 8 or Redis Stack) |
| `UPVECTOR_PORT` | `8080` | HTTP listen port |
| `UPVECTOR_HOST` | `0.0.0.0` | HTTP listen host |
| `UPVECTOR_METRIC` | `COSINE` | Distance metric: `COSINE`, `EUCLIDEAN`, `DOT_PRODUCT` |
| `UPVECTOR_DIMENSION` | auto-detected | Fixed vector dimension (auto-detected from first upsert if omitted) |
| `UPVECTOR_LOG_LEVEL` | `info` | Log level: `debug`, `info`, `warn`, `error` |
| `UPVECTOR_LOG_FORMAT` | `json` | Log format: `json` (structured) or `text` (human-readable) |
| `UPVECTOR_SHUTDOWN_TIMEOUT` | `30000` | Max milliseconds to wait for request drain on shutdown |
| `UPVECTOR_REQUEST_TIMEOUT` | `30000` | Request deadline in milliseconds, including uploads and waiting for Redis. With `0` there is no deadline for a scan or a blocked write |
| `UPVECTOR_REDIS_REINIT_AFTER_MS` | `15000` | Recreate a disconnected Redis client after this unhealthy interval (`0` = disabled). Slow connected clients are left to recover |
| `UPVECTOR_METRICS` | `false` | Enable Prometheus metrics at `GET /metrics` |
| `UPVECTOR_METRICS_TOKEN` | — | Optional. When set (and metrics enabled), `GET /metrics` requires `Authorization: Bearer <token>`. When unset, `/metrics` is unauthenticated (Prometheus-friendly). Prefer network policy or this token if the port is public. |
| `UPVECTOR_MAX_BODY_SIZE` | `33554432` | Max request body size in bytes |
| `UPVECTOR_EMBEDDING_PROVIDER` | `disabled` | `disabled`, `openai`, or `fake`. `fake` is deterministic and intended for tests/dev only |
| `UPVECTOR_EMBEDDING_MODEL` | `text-embedding-3-small` | Model name sent to the OpenAI-compatible `/embeddings` endpoint |
| `UPVECTOR_EMBEDDING_DIMENSION` | provider default | Expected embedding dimension. Also sent as `dimensions` to OpenAI-compatible providers when set |
| `UPVECTOR_EMBEDDING_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API base URL |
| `UPVECTOR_EMBEDDING_API_KEY` | — | Required when `UPVECTOR_EMBEDDING_PROVIDER=openai` |
| `UPVECTOR_EMBEDDING_TIMEOUT_MS` | `10000` | Per embedding request timeout (`0` = disabled) |
| `UPVECTOR_EMBEDDING_RETRIES` | `2` | Retries for provider timeouts, HTTP 429, and HTTP 5xx responses |

### Embedding providers

- The request waits for the provider. Allow for multiple calls per batch and for retries. By default each provider call has its own 10-second timeout.
- `UPVECTOR_EMBEDDING_DIMENSION` must match `UPVECTOR_DIMENSION` when both are set.
- Existing namespaces keep their original dense dimension; raw-text queries/upserts fail loudly if the provider returns a different dimension.
- `fake` embeddings are deterministic but not semantically meaningful. They exist so CI and local tests do not need API keys.

### Reads, writes and timeouts

- Query (including `/query-data` batches), fetch, and range reserve a **64 MiB projected read budget per request** before bulk field reads. Estimates use maximum legal metadata/data sizes, JSON escaping, and vector dimensions (the maximum dimension for fetch/range). This can reject small actual responses conservatively with HTTP 400. Reduce `topK`, page/ID/batch size, or include flags; fields are never silently truncated. The extra candidates read for a filter also use the budget, but are reduced to fit it.
- A deadline stops new Redis commands and embedding calls, including retries. Work already sent can still finish. **A timeout does not undo writes.** Check the result before retrying a mutation. A batch can be partly written.
- If Redis is offline, the first command waits for a connection until the request deadline (`504`). With the deadline disabled this wait can last indefinitely. If the connection changes between commands, up-vector stops the request with `503`. A command in flight when Redis disconnects can fail with `500` even if Redis applied it.
- Metadata PATCH preserves JSON arrays, objects, and numbers. Concurrent metadata changes retry an atomic compare-and-write up to eight times, then return HTTP 409 for the caller to retry. An oversized merge is rejected before any field is written.
- Index/dimension caches are invalidated on Redis client replacement and automatic reconnect. Manual `FLUSHALL` or index removal on an unchanged connection still requires a process restart.

### Namespace changes and recovery

Run **one up-vector process per standalone Redis database**, including during deployments. Writes use Lua scripts that access multiple keys. Redis Cluster is unsupported. Writes wait while the process resets, deletes or renames the same namespace. A rename reserves both names. Reset-all blocks writes everywhere. A request can reach its deadline and return HTTP 504 while waiting. Reads can see partial results.

If a reset or namespace deletion fails, some vectors may remain without a search index. Pause writers and check the data with `/fetch` before repeating the operation. A retry also removes any new writes. Reset-all requires permission to run `FT._LIST`.

**Only retry a rename automatically if it started on this version and no writer can reuse either name.** Pause writes to both names and drain queued writes before the first attempt. A timeout can hide a completed rename. Even one waiting upsert can then recreate the source. Repeating `POST /rename-namespace` with `deleteExisting: true` would replace the entire target with those new vectors.

If writes were possible, pause them and check both names and `HGETALL _upvector_renames` before retrying. **Resume a recorded rename with its original body.** If the record is gone, verify the target first. If the source existed before the first attempt, is now gone and no other operation changed either name, `renamed: false` on retry means the first request finished. Other causes of `false` include a missing source, an existing target without permission to replace it, or a conflicting rename.

- There is no background retry or expiry. During target cleanup the source stays intact. Once moves start, retries skip cleanup. **Search returns nothing on either name** from the source index drop until the target index is created. Use `/fetch` on both names by ID. Listings can be incomplete, and background indexing takes time.
- After an interruption, a pending record blocks writes, single-namespace resets and deletions on both names. The HTTP 400 error includes the rename parameters to use. The server warns when it catches an interrupted rename and checks for unfinished renames at startup. Reset-all erases vectors in **every registered namespace**, indexed namespaces and both halves of a recorded rename.
- Renames interrupted on older versions have no record. Check for `v:<namespace>:*` keys whose namespace is missing from `_ns_registry`. Reconcile both halves before retrying. Replacement can erase vectors already moved.
- If a retry hits the 10,000-iteration scan limit, pause writes and back up Redis. Let unrelated keys expire or move unrelated workloads to another database, then retry once the scan fits. If you cannot reduce the key count safely, there is no safe API override.

Before rolling back, pause writes and check `HGETALL _upvector_renames` in Redis. Each pair appears under both names. Retry each recorded rename on this version using its `namespace`, `newNamespace` and `deleteExisting`. Wait for `HLEN _upvector_renames` to return zero. Never delete the record by hand. Older versions ignore it and can erase moved vectors on retry.

## Health & Monitoring

### Health checks

Both endpoints work without a token.

```bash
# Lightweight probe (used by Docker HEALTHCHECK)
curl http://localhost:8080/
# → 200 "OK" or 503 "Shutting Down"

# Rich health endpoint with dependency status
curl http://localhost:8080/health
# → {"status":"ok","redis":"connected"}
# → {"status":"degraded","redis":"disconnected"} (503)
# → {"status":"shutting_down","redis":"..."} (503)
```

### Prometheus metrics

Enable metrics with `UPVECTOR_METRICS=true`. They are disabled by default.

```bash
# Unauthenticated when UPVECTOR_METRICS_TOKEN is unset
curl http://localhost:8080/metrics

# When UPVECTOR_METRICS_TOKEN=scrape-secret
curl -H "Authorization: Bearer scrape-secret" http://localhost:8080/metrics
```

Enabling metrics without a scrape network or token exposes request-volume counters if the listen port is public.

Metrics include the `http_requests_total{method,status,route}` counter, the `http_request_duration_seconds` histogram by method and route, and the `upvector_info` gauge.

### Structured logging

At the default `info` level, request logs include the request ID (`X-Request-ID` header), method, path, status and duration. The default format is JSON. Set `UPVECTOR_LOG_FORMAT=text` for plain text.

## Architecture

```
@upstash/vector SDK ──HTTP REST──▶ up-vector (Hono/Bun) ──Redis protocol──▶ Redis (Search module)
```

- **Runtime:** [Bun](https://bun.sh) — native TypeScript
- **HTTP:** [Hono](https://hono.dev) v5 — lightweight, fast
- **Redis:** Bun.redis (native, zero-dep) — `send()` for raw `FT.*` RediSearch commands
- **Validation:** [Zod](https://zod.dev) v4 — request body validation
- **Lint/format:** [Biome](https://biomejs.dev) v2 — fast formatter and static checks

Key design decisions: lazy index creation on first upsert, dimension auto-detection, namespace isolation via Redis key prefixes, app-level metadata filtering with over-fetch strategy, score normalization to Upstash's 0-1 range.

[PLAN.md](./PLAN.md) is the original design, kept as history.

## Development

```bash
bun install --frozen-lockfile  # Install the versions tested in CI
bun run dev              # Dev server with --watch
bun run build            # Bundle to dist/index.js
bun run lint             # Biome check
bun run lint:fix         # Biome auto-fix
bun run typecheck        # TypeScript check
```

### Testing

**Use disposable data.** Integration and SDK tests reset the entire database of vectors. Some integration tests also access Redis directly. Use the script below to isolate both services.

| Tier | Purpose |
|------|---------|
| **Unit** | Filter parser, embedding providers, vector encode/decode, score normalization, key naming, middleware/config hardening, route validation |
| **Integration** | End-to-end REST behavior against a real Redis, including raw-text data endpoints |
| **SDK Compatibility** | Real `@upstash/vector` SDK against up-vector |

```bash
./scripts/test-all.sh    # Run everything (starts Redis + server automatically)
```

The test script honors `UPVECTOR_REDIS_PORT` and `UPVECTOR_PORT`, and otherwise chooses free local ports before starting Redis/server.

The script uses an isolated Compose project and disposable Redis volume, checks readiness, then removes its own resources. Run `docker build -t up-vector:smoke . && ./scripts/docker-smoke.sh` to verify the production artifact (health, auth, upsert, and indexed query assertions). CI runs this smoke test on code PRs and weekly.

CI runs the integration and SDK tests on Redis Stack 7.4, Redis 8.2 and Redis 8.12. Explicit-ID fetch/delete requests are capped at 1000 IDs for resource safety; split larger requests into batches.

A weekly job repeats the compatibility tests with the latest published SDK.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup and contribution guidelines, and [SECURITY.md](./SECURITY.md) to report a vulnerability.

## Deployment

Publishing to GHCR is a separate manual step after all release checks pass
on the same main commit. The workflow publishes `ghcr.io/coriou/up-vector:latest` and
`sha-<full-commit-sha>` for **linux/amd64 only**. See the
[publication steps](docs/MAINTENANCE-ANNEX.md#manual-ghcr-publication) for dispatch,
package visibility, and immutable digest deployment instructions.

### Docker Compose

For a standalone installation, follow [Quick Start](#quick-start). If you run [up-redis](https://github.com/Coriou/up-redis) alongside up-vector, separate databases are safer. Only share a database with trusted clients. Reserve `v:*`, `idx:*`, `_ns_registry`, `_embedding_ns_registry` and `_upvector_renames` for up-vector. Other applications must leave these keys and indexes alone.

This example starts with an empty volume. Check which commit each published image contains and pin its digest before deploying.

```yaml
services:
  redis:
    image: redis:8.12.2
    volumes: [shared-redis8-data:/data]
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10

  up-redis:
    image: ghcr.io/coriou/up-redis:latest
    depends_on:
      redis:
        condition: service_healthy
    environment:
      UPREDIS_TOKEN: ${UPREDIS_TOKEN:?Set UPREDIS_TOKEN}
      UPREDIS_REDIS_URL: redis://redis:6379

  up-vector:
    image: ghcr.io/coriou/up-vector:latest
    depends_on:
      redis:
        condition: service_healthy
    environment:
      UPVECTOR_TOKEN: ${UPVECTOR_TOKEN:?Set UPVECTOR_TOKEN}
      UPVECTOR_REDIS_URL: redis://redis:6379

volumes:
  shared-redis8-data:
```

## License

MIT
