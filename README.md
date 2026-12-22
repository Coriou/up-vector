# up-vector

[![CI](https://github.com/Coriou/up-vector/actions/workflows/test.yml/badge.svg)](https://github.com/Coriou/up-vector/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun)](https://bun.sh)

Self-hosted [Upstash Vector](https://upstash.com/docs/vector/overall/getstarted)-compatible HTTP proxy for dense-vector and raw-text RAG workloads, backed by Redis with the Search module.

Drop-in replacement for the implemented dense-vector `@upstash/vector` SDK surface, plus `/upsert-data` and `/query-data` when you configure a server-side embedding provider. It is not a full Upstash Vector clone: sparse, hybrid, Upstash-hosted model behavior, and resumable query cursors are still unsupported. Uses Redis Search for HNSW vector indexing. Sibling project to [up-redis](https://github.com/Coriou/up-redis) (same idea, but for vectors).

## Quick Start

```bash
git clone https://github.com/Coriou/up-vector.git
cd up-vector
cp .env.example .env
# Set UPVECTOR_TOKEN in .env to a unique secret (e.g. openssl rand -hex 32).
# For a NEW installation on Redis 8.12, also set this in .env (Linux/macOS):
# COMPOSE_FILE=docker-compose.yml:docker-compose.redis8.yml

docker compose up -d
```

The Redis 8 override uses a separate data volume. **Existing deployments** should follow the [migration runbook](docs/RUNBOOK.md#moving-from-redis-stack-to-redis-8) before enabling it. If you already use the override on Redis 8.2, [back up first](docs/RUNBOOK.md#updating-the-redis-8-override): Redis 8.12 upgrades that volume when it starts. The base Compose file still selects the original Stack volume.

The stack intentionally publishes **no host port** (`expose` only), so platform proxies
like [Coolify](https://coolify.io) can join the Docker network and front the service directly.
For local access, add the following override before `up -d`. If you set `COMPOSE_FILE`, append `:docker-compose.override.yml` to it.

```yaml
# docker-compose.override.yml
services:
  up-vector:
    ports: ["127.0.0.1:${UPVECTOR_PORT:-8080}:8080"]
```

The API is then available at `http://localhost:8080`.

## Usage with @upstash/vector

Just swap the URL and token — everything else stays the same:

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

Use this path when your application already calls OpenAI, Vercel AI SDK, LangChain, or another embedding provider. This is the most explicit and portable mode.

```typescript
const chunkEmbedding = await embed("Upstash Vector stores embeddings")

await index.upsert({
  id: "chunk-1",
  vector: chunkEmbedding,
  data: "Upstash Vector stores embeddings",
  metadata: { source: "docs" },
})

const queryEmbedding = await embed("Where are embeddings stored?")
const matches = await index.query({
  vector: queryEmbedding,
  topK: 5,
  includeData: true,
  includeMetadata: true,
})
```

### Server-generated embeddings

Set an embedding provider on the up-vector server, then use the current SDK's raw-text path. The SDK automatically sends these calls to `/upsert-data` and `/query-data`.

```bash
UPVECTOR_EMBEDDING_PROVIDER=openai
UPVECTOR_EMBEDDING_API_KEY=sk-...
UPVECTOR_EMBEDDING_MODEL=text-embedding-3-small
# Optional but recommended when you want a fixed index dimension:
UPVECTOR_EMBEDDING_DIMENSION=1536
```

```typescript
await index.upsert({
  id: "chunk-1",
  data: "Upstash Vector stores embeddings",
  metadata: { source: "docs" },
})

const matches = await index.query({
  data: "Where are embeddings stored?",
  topK: 5,
  includeData: true,
  includeMetadata: true,
})
```

`/upsert-data` stores the original text in the vector's `data` field after embedding it. `/query-data` embeds the query text, then returns the same result shape as `/query`.

## REST API

Works with any language — just send HTTP requests:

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
curl -X POST http://localhost:8080/upsert-data \
  -H "Authorization: Bearer your-token-here" \
  -H "Content-Type: application/json" \
  -d '[{"id":"doc-1","data":"Upstash Vector stores embeddings","metadata":{"source":"docs"}}]'

# Query raw text through the configured embedding provider
curl -X POST http://localhost:8080/query-data \
  -H "Authorization: Bearer your-token-here" \
  -H "Content-Type: application/json" \
  -d '{"data":"Where are embeddings stored?","topK":5,"includeData":true}'
```

## API Compatibility

Implements the dense-vector subset of the [Upstash Vector REST API](https://upstash.com/docs/vector/api/endpoints), plus dense `/upsert-data` and `/query-data` through a configurable embedding provider. CI also tests it with the real `@upstash/vector` SDK.

| Surface | Status | Notes |
|----------|--------|-------|
| Dense `POST /upsert[/{namespace}]` | Supported | Dense vectors, metadata, optional `data`; re-upsert replaces omitted metadata/data |
| Dense `POST /query[/{namespace}]` | Supported | KNN + metadata filtering (see [known limits](#known-limits)); batch query supported (up to 100 queries — also applies to `/query-data`) |
| `POST /upsert-data[/{namespace}]` | Supported | Dense only; requires `UPVECTOR_EMBEDDING_PROVIDER`; stores raw text as `data` |
| `POST /query-data[/{namespace}]` | Supported | Dense only; requires `UPVECTOR_EMBEDDING_PROVIDER`; same result shape as `/query` |
| `GET/POST /fetch[/{namespace}]` | Supported | IDs (up to 1000 per request) and prefix (first 1000 results); include metadata/vectors/data |
| `DELETE/POST /delete[/{namespace}]` | Supported | IDs (up to 1000 per request), prefix, or filter |
| `POST /update[/{namespace}]` | Supported | Dense vector, data, OVERWRITE and PATCH metadata |
| `GET/POST /range[/{namespace}]` | Supported | Offset cursor pagination; see [known limits](#known-limits) |
| `GET/POST /random[/{namespace}]` | Supported | Returns one random dense vector or `null` |
| `DELETE/POST /reset[/{namespace}]` | Supported | Single namespace or all namespaces; resets preserve namespace entries |
| `GET/POST /info` | Supported | Reports `indexType: "DENSE"` and namespace counts. While nothing is stored, `dimension` is the configured one (`UPVECTOR_DIMENSION`, or `UPVECTOR_EMBEDDING_DIMENSION` with a provider enabled), otherwise `0` |
| Namespace list/delete/rename | Supported | Names can contain spaces, Unicode and `#`. Redis key isolation requires rejecting `:`, control characters and glob characters (`*`, `?`, `[`, `]`, `\`). |
| Sparse indexes and sparse vectors | Unsupported | Requests with `sparseVector` are rejected; see [sparse/hybrid architecture](./docs/architecture/sparse-hybrid.md) |
| Hybrid indexes and fusion/query modes | Unsupported | No dense+sparse fusion yet |
| Resumable query endpoints | Unsupported | Return explicit `501`; no cursor/session parity |
| Empty `filter` strings | Intentional deviation | Upstash documents `filter: ""` as "no filter"; up-vector rejects it with `400` (almost always a client bug — dynamic filter builders producing `""`). Pass `filter` as `undefined` for unfiltered queries |
| Upstash-hosted embedding models | Partial | OpenAI-compatible self-host/provider path only, not Upstash's hosted model catalog |

### Metadata Filtering

Full support for the Upstash filter syntax:

```
status = 'active' AND score >= 0.8
genre IN ('comedy', 'drama') AND year > 2020
tags CONTAINS 'featured'
geography.continent = 'Asia'
title GLOB 'The *' OR (rating >= 4.5 AND reviews > 100)
HAS FIELD premium
```

All operators: `=`, `!=`, `<`, `<=`, `>`, `>=`, `GLOB`, `NOT GLOB`, `IN`, `NOT IN`, `CONTAINS`, `NOT CONTAINS`, `HAS FIELD`, `HAS NOT FIELD`, `AND`, `OR`, parentheses, dot notation, array indexing.

### Known limits

**A filtered query can return fewer than `topK` results.** up-vector reads the `3 × topK` nearest vectors, then applies your filter. Matches further away are not found, and nothing in the response says so. Expect short results when fewer than about one vector in three matches.
- The margin shrinks when the request reaches the read budget below: from `topK` 163 (all queries of a batch added together), or from `topK` 4 with `includeData`. It is gone at `topK` 488, or 10 with `includeData`. Above that, the query returns `400`. `includeVectors` lowers these numbers.
- Ask for a larger `topK` than you need and keep the first results. Leave `includeData` out and get the text with `/fetch`, 10 IDs at a time. If you always filter on the same field, give each value its own namespace.

**`/range` gets slower as the namespace grows.** Every page lists and sorts all the IDs of the namespace, even with `limit: 10`. Plan for this from about 100,000 vectors: pages take longer and each request uses more memory.
- The cursor is a position in that list. If vectors are added or deleted between two pages, some can be skipped or returned twice. Export while nothing writes, one export at a time.
- When Redis holds more than about one million keys, other applications' included, `/range`, `/random`, `/fetch` by prefix and namespace renames can return `400`. Give up-vector its own Redis server.

**Large upserts need memory.** Until it is written, a batch takes roughly two to three times the size of its request body. Several 32 MiB batches at once can use hundreds of megabytes. If the process runs out of memory it is killed: requests in progress fail, vectors already stored in Redis stay there.
- Send large batches one after another, or lower `UPVECTOR_MAX_BODY_SIZE`. With many clients, limit simultaneous requests in the reverse proxy.

**Upload time counts towards the request timeout.** If the request body has not fully arrived within `UPVECTOR_REQUEST_TIMEOUT`, up-vector returns `504`, writes nothing and closes the connection. Raise the timeout if clients send large batches over slow links.
- Until then, a client that has the token can hold up to `UPVECTOR_MAX_BODY_SIZE` of memory per connection, and the number of connections is not limited. With the timeout set to `0`, it can do so indefinitely. If you do not control every client, put a reverse proxy in front that limits upload time and connections.

## When to Use This

**Good fit if you:**
- Want self-hosted vector search with zero vendor lock-in
- Run RAG workloads with topK 5-20 and under 100K vectors
- Already run Redis 8 or Redis Stack (or want a single Docker Compose setup)
- Want the `@upstash/vector` SDK API without a cloud dependency

**Use Upstash Cloud instead if you need:**
- Upstash-hosted embedding models without operating your own provider credentials
- Sparse or hybrid vector search
- Resumable query cursors
- DiskANN-level scale (millions of vectors)
- Managed infrastructure with zero ops

| Aspect | Upstash | up-vector |
|--------|---------|-----------|
| ANN algorithm | DiskANN | HNSW (RediSearch) |
| Metadata filtering | Server-side | App-level (over-fetch + filter) |
| Embedding endpoints | Built-in hosted models | OpenAI-compatible provider or bring your own vectors |

For RAG workloads with topK of 5-20 and <100K vectors, the differences are negligible, unless your filters match few vectors (see [known limits](#known-limits)).

## Configuration

All environment variables are prefixed `UPVECTOR_`:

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
| `UPVECTOR_REQUEST_TIMEOUT` | `30000` | Per-request timeout in milliseconds, upload and waiting for Redis included (`0` = disabled, so a deletion scans the whole database however long it takes) |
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

Operational caveats for `/upsert-data` and `/query-data`:
- The provider is called synchronously inside the request path. Size your timeout and upstream rate limits accordingly.
- `UPVECTOR_EMBEDDING_DIMENSION` must match `UPVECTOR_DIMENSION` when both are set.
- Existing namespaces keep their original dense dimension; raw-text queries/upserts fail loudly if the provider returns a different dimension.
- `fake` embeddings are deterministic but not semantically meaningful. They exist so CI and local tests do not need API keys.

Read and mutation safety limits:

- Query (including `/query-data` batches), fetch, and range reserve a **64 MiB projected read budget per request** before bulk field reads. Estimates use maximum legal metadata/data sizes, JSON escaping, and vector dimensions (the maximum dimension for fetch/range). This can reject small actual responses conservatively with HTTP 400. Reduce `topK`, page/ID/batch size, or include flags; fields are never silently truncated. The extra candidates read for a filter also use the budget, but are reduced to fit it.
- A request deadline stops subsequent Redis commands, including late destructive continuations. Commands already dispatched or queued in Bun/Redis can still finish; HTTP 504 is **not rollback**. Limit overall concurrency at the ingress proxy.
- While up-vector is disconnected from Redis, for example during a restart, requests wait for the connection. If it returns before their deadline they carry on. Otherwise they get HTTP 504 and send nothing more to Redis. With the timeout disabled they wait until Redis is back. A command already sent when the connection drops fails with HTTP 500 and may have been applied.
- Metadata PATCH preserves JSON arrays, objects, and numbers. Concurrent metadata changes retry an atomic compare-and-write up to eight times, then return HTTP 409 for the caller to retry. A rejected oversized merge writes none of the requested fields.
- Index/dimension caches are invalidated on Redis client replacement and automatic reconnect. Manual `FLUSHALL` or index removal on an unchanged connection still requires a process restart.

### Namespace changes and recovery

Run **one up-vector process per Redis database**, including during deployments. Writes wait while the process resets, deletes or renames the same namespace. A rename reserves both names. Reset-all blocks writes everywhere. A request can reach its deadline and return HTTP 504 while waiting. Reads can see partial results.

**Only retry automatically if the rename started on this version and no writer can reuse the source name.** Pause writes to both names and drain queued writes before the first attempt. A timeout can hide a completed rename. Even one waiting upsert can then recreate the source. Repeating `POST /rename-namespace` with `deleteExisting: true` would replace the entire target with those new vectors.

If writes were possible, pause them and check both names and `HGETALL _upvector_renames` before retrying. **Resume a recorded rename with its original body.** If the record is gone, verify the target first. If the source existed before the first attempt, is now gone and no other operation changed either name, `renamed: false` on retry means the first request finished. Other causes of `false` include a missing source, an existing target without permission to replace it, or a conflicting rename.

- There is no background retry or expiry. During target cleanup the source stays intact. Once moves start, retries skip cleanup. **Search returns nothing on either name** from the source index drop until the target index is created. Use `/fetch` on both names by ID. Listings can be incomplete, and background indexing takes time.
- While a record remains, writes, single-namespace resets and deletions on either name return HTTP 400 with the original rename body. The server logs a warning on interruption and at startup if records remain. Reset-all erases **all** namespaces' vectors, including both halves.
- Renames interrupted on older versions have no record. Check for `v:<namespace>:*` keys whose namespace is missing from `_ns_registry`. Reconcile both halves before retrying. Replacement can erase vectors already moved.
- If a retry hits the 10,000-iteration scan limit, pause writes and back up Redis. Let unrelated keys expire or move unrelated workloads to another database, then retry once the scan fits. If you cannot reduce the key count safely, there is no safe API override.

Before rolling back, pause writes and check `HGETALL _upvector_renames` in Redis. Each pair appears under both names. Retry each recorded rename on this version using its `namespace`, `newNamespace` and `deleteExisting`. Wait for `HLEN _upvector_renames` to return zero. Never delete the record by hand. Older versions ignore it and can erase moved vectors on retry.

## Health & Monitoring

**Health check** — no auth required:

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

**Prometheus metrics** — enable with `UPVECTOR_METRICS=true` (disabled by default):

```bash
# Unauthenticated when UPVECTOR_METRICS_TOKEN is unset
curl http://localhost:8080/metrics

# When UPVECTOR_METRICS_TOKEN=scrape-secret
curl -H "Authorization: Bearer scrape-secret" http://localhost:8080/metrics
```

Enabling metrics without a scrape network or token exposes request-volume counters if the listen port is public.

Exposes `http_requests_total{method,status}`, `http_request_duration_seconds` histogram, and `upvector_info` gauge in Prometheus exposition format.

**Structured logging** — JSON by default (set `UPVECTOR_LOG_FORMAT=text` for dev). Includes request IDs (`X-Request-ID` header), method, path, status, and duration for every request.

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
bun install              # Install dependencies
bun run dev              # Dev server with --watch
bun run build            # Bundle to dist/index.js
bun run lint             # Biome check
bun run lint:fix         # Biome auto-fix
bun run typecheck        # TypeScript check
```

### Testing

Three tiers:

| Tier | Purpose |
|------|---------|
| **Unit** | Filter parser, embedding providers, vector encode/decode, score normalization, key naming, middleware/config hardening, route validation |
| **Integration** | End-to-end REST behavior against a real Redis, including raw-text data endpoints |
| **SDK Compatibility** | Real `@upstash/vector` SDK against up-vector |

```bash
./scripts/test-all.sh    # Run everything (starts Redis + server automatically)
```

The test script honors `UPVECTOR_REDIS_PORT` and `UPVECTOR_PORT`, and otherwise chooses free local ports before starting Redis/server.

The local gate uses an isolated Compose project and disposable Redis volume, probes readiness, and removes only its own resources. Run `docker build -t up-vector:smoke . && ./scripts/docker-smoke.sh` to verify the production artifact (health, auth, upsert, and indexed query assertions). CI runs this smoke test on code PRs and weekly.

CI runs the integration and SDK tests on Redis Stack 7.4, Redis 8.2 and Redis 8.12. Explicit-ID fetch/delete requests are capped at 1000 IDs for resource safety; split larger requests into batches.

The compatibility tests are the ultimate validation — they use the actual `@upstash/vector` TypeScript SDK, exercising the exact HTTP paths and request formats that production apps use. A weekly CI job also tests against the latest SDK version to catch incompatibilities early.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup and contribution guidelines, and [SECURITY.md](./SECURITY.md) to report a vulnerability.

## Deployment

The GHCR publication workflow is manually dispatched after all release gates pass
for the same main commit. It publishes `ghcr.io/coriou/up-vector:latest` and
`sha-<full-commit-sha>` for **linux/amd64 only**. See the
[publication steps](docs/MAINTENANCE-ANNEX.md#manual-ghcr-publication) for dispatch,
package visibility, and immutable digest deployment instructions.

### Docker Compose (standalone)

```bash
cp .env.example .env     # Set UPVECTOR_TOKEN
docker compose up -d     # Use the Redis selection and host access settings from Quick Start
```

### With up-redis (side-by-side)

Both services can share the same Redis instance — up-redis handles standard Redis commands, up-vector handles vector search:

```yaml
services:
  redis:
    image: redis:8.12.2

  up-redis:
    image: ghcr.io/coriou/up-redis:latest
    environment:
      UPREDIS_TOKEN: ${UPREDIS_TOKEN}
      UPREDIS_REDIS_URL: redis://redis:6379

  up-vector:
    image: ghcr.io/coriou/up-vector:latest
    environment:
      UPVECTOR_TOKEN: ${UPVECTOR_TOKEN}
      UPVECTOR_REDIS_URL: redis://redis:6379
```

## License

MIT
