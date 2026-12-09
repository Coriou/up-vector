#!/bin/bash
set -euo pipefail

command -v lsof >/dev/null || { echo "lsof is required to verify test server ownership" >&2; exit 1; }

select_port() {
	local requested="$1" port="${1:-$2}"
	if ! [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]]; then
		echo "Invalid test port: $port" >&2
		return 1
	fi
	while (( port <= 65535 )); do
		if ! lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 && [[ "$port" != "${3:-}" ]]; then
			echo "$port"
			return 0
		fi
		if [[ -n "$requested" ]]; then break; fi
		port=$((port + 1))
	done
	echo "No available test port at $port" >&2
	return 1
}

UPVECTOR_REDIS_PORT=$(select_port "${UPVECTOR_REDIS_PORT:-}" 6379 "${UPVECTOR_PORT:-}")
UPVECTOR_PORT=$(select_port "${UPVECTOR_PORT:-}" 8080 "$UPVECTOR_REDIS_PORT")
UPVECTOR_TOKEN=$(bun -e 'console.log(crypto.randomUUID())')
export UPVECTOR_REDIS_PORT UPVECTOR_PORT UPVECTOR_TOKEN
export UPVECTOR_HOST=127.0.0.1
export UPVECTOR_REDIS_URL="redis://127.0.0.1:${UPVECTOR_REDIS_PORT}"
export UPVECTOR_TEST_URL="http://127.0.0.1:${UPVECTOR_PORT}"
export UPVECTOR_URL="${UPVECTOR_TEST_URL}"
export UPVECTOR_EMBEDDING_PROVIDER=fake
export UPVECTOR_EMBEDDING_MODEL=fake-embedding
export UPVECTOR_EMBEDDING_DIMENSION=8

# Never reuse production Redis data or stop the user's default Compose project.
TEST_PROJECT="up-vector-test-$$-${UPVECTOR_TOKEN%%-*}"
SERVER_PID=""
compose_files=(-f docker-compose.yml -f docker-compose.dev.yml)
if [[ "${UPVECTOR_TEST_REDIS8:-0}" == 1 ]]; then
	compose_files+=(-f docker-compose.redis8.yml)
fi
compose() {
	docker compose -p "$TEST_PROJECT" "${compose_files[@]}" "$@"
}
cleanup() {
	if [ -n "$SERVER_PID" ]; then
		kill "$SERVER_PID" 2>/dev/null || true
		wait "$SERVER_PID" 2>/dev/null || true
	fi
	compose down --volumes >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for() {
	local attempt
	for ((attempt = 0; attempt < 30; attempt++)); do
		if "$@"; then return 0; fi
		sleep 1
	done
	echo "Readiness probe failed" >&2
	return 1
}

test_server_ready() {
	# A different local service can acquire the port after selection. Never
	# send even the readiness probe unless our Bun child owns the listener.
	if ! kill -0 "$SERVER_PID" 2>/dev/null; then
		echo "Test server exited during startup" >&2
		exit 1
	fi
	lsof -nP -a -p "$SERVER_PID" -iTCP:"$UPVECTOR_PORT" -sTCP:LISTEN >/dev/null 2>&1 &&
		curl --noproxy '*' -fsS --max-time 3 "${UPVECTOR_TEST_URL}/health" >/dev/null
}

compose up redis -d
wait_for compose exec -T redis redis-cli ping >/dev/null
# On remote Docker contexts localhost can refer to an entirely different
# Redis. Compare the server run ID before letting the tests write anything.
redis_run_id=$(compose exec -T redis redis-cli --raw INFO server | sed -n 's/^run_id://p' | tr -d '\r')
bun -e '
	const client = new Bun.RedisClient(process.env.UPVECTOR_REDIS_URL)
	const deadline = setTimeout(() => process.exit(1), 3000)
	try {
		const info = await client.send("INFO", ["server"])
		const id = /^run_id:([0-9a-f]{40})\r?$/m.exec(info)?.[1]
		if (!id || id !== Bun.argv[1]) throw new Error("Test Redis identity mismatch")
	} finally {
		client.close()
		clearTimeout(deadline)
	}
' "$redis_run_id"
bun run src/index.ts &
SERVER_PID=$!
wait_for test_server_ready

bun run typecheck
bun run lint
UPVECTOR_TOKEN="test" bun test tests/unit
test_server_ready
bun test tests/integration
test_server_ready
bun test tests/compatibility
bun run build
