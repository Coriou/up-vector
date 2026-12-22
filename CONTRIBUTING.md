# Contributing to up-vector

## Development setup

Install [Bun](https://bun.sh) 1.5.0 to match CI. In a separate development checkout, run `bun install --frozen-lockfile`.

## Running tests

**Use disposable data.** The integration and SDK suites reset all namespaces. Some integration tests connect directly to Redis and change data, indexes or connections. Never point either the server or the tests at a database you need to keep.

Use this script to run all three suites, type checks, lint and the build.

```bash
./scripts/test-all.sh
```

The script needs Docker Compose and `lsof`. It starts a temporary Redis Stack 7.4 instance, or Redis 8.12 with `UPVECTOR_TEST_REDIS8=1`. It picks free ports starting at 6379 and 8080 unless you specify `UPVECTOR_REDIS_PORT` and `UPVECTOR_PORT`. It also starts up-vector with a random test token and the fake embedding provider, then removes the temporary services and volume.

For a development server, put the following settings in a fresh local `.env`. These examples assume both default ports are free and use a local Docker engine.

```dotenv
UPVECTOR_TOKEN=test-token-123
UPVECTOR_HOST=127.0.0.1
UPVECTOR_TEST_URL=http://127.0.0.1:8080
UPVECTOR_REDIS_URL=redis://127.0.0.1:6379
UPVECTOR_EMBEDDING_PROVIDER=fake
UPVECTOR_EMBEDDING_MODEL=fake-embedding
UPVECTOR_EMBEDDING_DIMENSION=8
```

```bash
docker compose -p up-vector-dev -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.redis8.yml up -d redis
bun run dev
```

In a second terminal in the same checkout, run the suites separately.

| Tier | Command | Requires the development server and Redis |
|---|---|---|
| Unit | `bun test tests/unit` | No |
| Integration | `bun test tests/integration` | Yes |
| SDK compatibility | `bun test tests/compatibility` | Yes |

Stop the development server with Ctrl+C. Stop Redis with `docker compose -p up-vector-dev -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.redis8.yml down`. This keeps the development volume.

## SDK compatibility tests

The compatibility tests use the locked `@upstash/vector` SDK against up-vector. A weekly job also checks the latest published SDK. When adding an endpoint or changing response shapes, update the compatibility tests first.

## Code Style

Enforced by [Biome](https://biomejs.dev) — run `bun run lint:fix` before committing.

- Tabs for indentation
- Double quotes
- No semicolons
- 100-char line width

## Pull Requests

- All three test tiers must pass (CI runs automatically)
- Keep PRs focused — one feature or fix per PR
- Update tests for any behavior changes

## Reporting Issues

Report suspected vulnerabilities privately. See [SECURITY.md](SECURITY.md).

For anything else open a [GitHub issue](https://github.com/Coriou/up-vector/issues). Include:

- What you expected vs what happened
- `@upstash/vector` SDK version (if applicable)
- up-vector version or commit hash
- Steps to reproduce
