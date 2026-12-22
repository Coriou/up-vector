# up-vector

Self-hosted, Upstash Vector-compatible HTTP proxy backed by Redis with the Search module (Redis 8 or Redis Stack).
Supports the [dense subset](README.md#api-compatibility) of `@upstash/vector`. Use one process per standalone Redis database.

Sibling project to [up-redis](https://github.com/Coriou/up-redis) (same idea, but for vectors).

## Tech Stack

- **Runtime:** Bun 1.5 (native TypeScript)
- **HTTP:** Hono v5
- **Redis client:** `Bun.redis` (native, zero-dep) — use `.send()` for raw `FT.*` commands
- **Validation:** Zod v4
- **Linting/Format:** Biome v2
- **Testing:** `bun test` (built-in, Jest-compatible)
- **Container:** Docker (oven/bun:1.5.0-alpine) + Redis Stack (legacy `7.4.0-v8`) or Redis `8.12.2`

**Not a Next.js/Vercel project.** Pure backend service.

## Commands

Use `./scripts/test-all.sh` for local tests. **Integration and SDK tests erase vectors and namespace entries.** Direct runs need an isolated server, disposable Redis with Search and the test configuration in [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
bun install --frozen-lockfile  # Install dependencies
bun run dev              # Dev server with --watch
bun run start            # Production start
bun run build            # Bundle to dist/index.js
./scripts/test-all.sh    # Full isolated Redis-backed gate + build
bun test tests/unit      # Unit tests only
bun test tests/integration  # Integration tests on disposable data
bun test tests/compatibility  # SDK tests on disposable data
bun run lint             # Biome check
bun run lint:fix         # Biome auto-fix
bun run format           # Biome format
bun run typecheck        # tsc --noEmit
```

### Docker

```bash
docker compose up -d  # Use the image, volume and host access settings in README
docker compose -p up-vector-dev -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.redis8.yml up -d redis
```

## Code Style

- **Tabs** for indentation (not spaces)
- **Double quotes** for strings
- **No semicolons** (asNeeded)
- **100-char** line width
- Path alias: `@/*` maps to `src/*`
- Biome handles linting + formatting — run `bun run lint:fix` before committing

## Architecture

```
@upstash/vector SDK → HTTP REST → up-vector (Hono/Bun) → Redis protocol → Redis (Search module)
```

### Key patterns

- **Response envelope:** `{ "result": <data> }` on success, `{ "error": "<msg>", "status": <code> }` on error
- **Auth:** Bearer token via `Authorization` header, validated against `UPVECTOR_TOKEN` env var
- **Namespaces:** Isolated via Redis key prefixes (`v:{ns}:{id}`) and per-namespace indexes (`idx:{ns}`)
- **Indexes:** Created on first upsert and rebuilt on rename. Startup reads existing indexes.
- **Metadata filtering (v1):** App-level — over-fetch from Redis, filter in JS, trim to topK
- **Vector serialization:** `number[]` (JSON) <-> `Float32Array` buffer (Redis, little-endian)
- **Score normalization:** Raw Redis distances converted to Upstash 0-1 range per metric

### Redis data model

```
Key:    v:{namespace}:{id}          # Hash per vector
Fields: vec (Float32 blob), _vec (base64 copy), metadata (JSON string), data (raw string), id (string)

Index:  idx:{namespace}             # RediSearch HNSW index per namespace
Registry: _ns_registry              # Set of known namespace names
          _embedding_ns_registry    # Set of namespaces written through /upsert-data
          _upvector_renames         # Hash of interrupted renames, kept until they finish
```

## Project Structure

```
src/
  index.ts              # Entry point, graceful shutdown
  server.ts             # Hono app + middleware setup
  config.ts             # Env var config (Zod validation)
  redis.ts              # Bun.redis client, health probe
  logger.ts             # Structured JSON/text logger
  metrics.ts            # Prometheus counters + histograms
  shutdown.ts           # Shutdown state (avoids circular dep)
  types.ts              # Shared types (Vector, QueryResult, etc.)
  errors.ts             # Typed validation and embedding errors
  embedding.ts          # Embedding providers (openai, fake)
  merge-patch.ts        # Metadata PATCH merge
  namespace-gate.ts     # Makes writes wait for namespace reset/delete/rename
  read-budget.ts        # 64 MiB projected read budget
  redis-generation.ts   # Invalidates caches when the Redis client changes
  request-context.ts    # Deadline and Redis connection checks before dispatch
  middleware/
    auth.ts             # Bearer token validation
    error-handler.ts    # Global error -> Upstash error envelope
    logger.ts           # Request logging + request ID
    timeout.ts          # Per-request timeout
  routes/
    health.ts           # GET / + GET /health (with Redis probe)
    metrics.ts          # GET /metrics (Prometheus, opt-in)
    upsert.ts           # POST /upsert[/{ns}]
    data.ts             # POST /upsert-data[/{ns}], POST /query-data[/{ns}]
    query.ts            # POST /query[/{ns}]
    unsupported.ts      # Explicit 501 for resumable query endpoints
    random.ts           # GET|POST /random[/{ns}]
    fetch.ts            # GET|POST /fetch[/{ns}]
    delete.ts           # POST|DELETE /delete[/{ns}]
    update.ts           # POST /update[/{ns}]
    range.ts            # GET|POST /range[/{ns}]
    reset.ts            # POST|DELETE /reset[/{ns}]
    info.ts             # GET|POST /info
    namespaces.ts       # list-namespaces, delete-namespace, rename-namespace
  translate/
    vectors.ts          # Float32 encode/decode
    scores.ts           # Distance metric normalization
    keys.ts             # Key naming: v:{ns}:{id}, idx:{ns}
    index.ts            # Lazy FT.CREATE management
  filter/
    tokenizer.ts        # Filter string -> tokens
    parser.ts           # Tokens -> AST (recursive descent)
    evaluator.ts        # AST x metadata -> boolean
    index.ts            # Parses and applies a filter
    types.ts            # AST node types
tests/
  unit/                 # Pure logic tests (filter, vectors, scores, keys)
  integration/          # Against a real Redis
  compatibility/        # Run @upstash/vector SDK test suite against up-vector
```

## Environment Variables

All prefixed `UPVECTOR_`:

| Variable | Default | Required | Purpose |
|----------|---------|----------|---------|
| `UPVECTOR_TOKEN` | - | **Yes** | Bearer token for API auth |
| `UPVECTOR_REDIS_URL` | `redis://localhost:6379` | No | Redis connection (Search module required) |
| `UPVECTOR_PORT` | `8080` | No | HTTP listen port |
| `UPVECTOR_HOST` | `0.0.0.0` | No | HTTP listen host |
| `UPVECTOR_DIMENSION` | - | No | Fixed vector dim (auto-detected if omitted) |
| `UPVECTOR_METRIC` | `COSINE` | No | `COSINE`, `EUCLIDEAN`, `DOT_PRODUCT` |
| `UPVECTOR_LOG_LEVEL` | `info` | No | `debug`, `info`, `warn`, `error` |
| `UPVECTOR_LOG_FORMAT` | `json` | No | `json` (structured) or `text` (human-readable) |
| `UPVECTOR_SHUTDOWN_TIMEOUT` | `30000` | No | Max ms to wait for request drain on shutdown |
| `UPVECTOR_REQUEST_TIMEOUT` | `30000` | No | Per-request timeout in ms, upload and waiting for Redis included (`0` = disabled) |
| `UPVECTOR_REDIS_REINIT_AFTER_MS` | `15000` | No | Recreate a disconnected Redis client after this unhealthy interval (self-heal; `0` = disabled) |
| `UPVECTOR_METRICS` | `false` | No | Enable Prometheus `/metrics` endpoint |
| `UPVECTOR_METRICS_TOKEN` | - | No | Optional Bearer for `GET /metrics` when metrics enabled; when unset, `/metrics` is unauthenticated |
| `UPVECTOR_MAX_BODY_SIZE` | `33554432` | No | Max request body size in bytes (32 MiB) |
| `UPVECTOR_EMBEDDING_PROVIDER` | `disabled` | No | `disabled`, `openai`, or `fake` (enables `/upsert-data`, `/query-data`) |
| `UPVECTOR_EMBEDDING_MODEL` | `text-embedding-3-small` | No | Model for the OpenAI-compatible `/embeddings` endpoint |
| `UPVECTOR_EMBEDDING_DIMENSION` | provider default | No | Expected embedding dimension |
| `UPVECTOR_EMBEDDING_BASE_URL` | `https://api.openai.com/v1` | No | OpenAI-compatible API base URL |
| `UPVECTOR_EMBEDDING_API_KEY` | - | When `openai` | API key, required when provider is `openai` |
| `UPVECTOR_EMBEDDING_TIMEOUT_MS` | `10000` | No | Per embedding request timeout (`0` = disabled) |
| `UPVECTOR_EMBEDDING_RETRIES` | `2` | No | Retries for provider timeouts / 429 / 5xx |

## Implementation Status

See the [changelog](CHANGELOG.md) and [namespace recovery instructions](README.md#namespace-changes-and-recovery).
Maintenance, audits and settled limits: [guide](docs/MAINTENANCE.md) and [project annex](docs/MAINTENANCE-ANNEX.md).
See the [audit archive](docs/audits/). Reads have a conservative 64 MiB projection budget; request deadlines prevent later Redis dispatch but cannot roll back issued commands. PATCH uses bounded compare-and-write retries (409 on contention).
Production hardening includes structured JSON logging, graceful shutdown, health probes, request timeouts, Prometheus metrics (optional scrape token), body limits, binary vector round-trip protection, Redis client self-heal, and process-level error handlers.
`PLAN.md` is the original plan, kept as history.

## Bun.redis Gotchas

- **Never use `redis.hset()` for binary data** — it UTF-8 encodes Buffers, corrupting bytes >= 0x80. Always use `redis.send("HSET", [...])` which preserves raw binary.
- **`redis.hgetall()` returns UTF-8 strings** — binary vector data is corrupted on read. Store a base64 copy (`_vec` field) alongside the raw binary (`vec` field for RediSearch).
- **`redis.scan()` returns cursor as string** — compare with `"0"` not `0`.
- **FT.INFO returns a JS object in RESP3** — not a flat alternating key-value array. Handle both formats.

## Key References

- [Upstash Vector REST API](https://upstash.com/docs/vector/api/endpoints) — the API we're replicating
- [@upstash/vector SDK](https://github.com/upstash/vector-js) — client SDK, also our compatibility test target
- [Maintenance](docs/MAINTENANCE.md) and [annex](docs/MAINTENANCE-ANNEX.md) — triage, audits, checks, publication
- [Runbook](docs/RUNBOOK.md) — moving and updating the Redis data
- [RediSearch vector search](https://redis.io/docs/latest/develop/interact/search-and-query/query/vector-search/)
- [RediSearch FT.CREATE](https://redis.io/docs/latest/commands/ft.create/) / [FT.SEARCH](https://redis.io/docs/latest/commands/ft.search/)
- [up-redis](https://github.com/Coriou/up-redis) — sibling project (same pattern, but for standard Redis commands)
