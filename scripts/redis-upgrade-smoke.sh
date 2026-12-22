#!/bin/bash
set -euo pipefail

# Write vectors on one Redis image, reopen the same data on another, and check
# that nothing changed. Usage: redis-upgrade-smoke.sh APP_IMAGE FROM TO
APP_IMAGE="$1" FROM="$2" TO="$3"
NAME="up-vector-upgrade-$$-${RANDOM}"

cleanup() {
	docker rm -fv "$NAME-app" "$NAME-redis" >/dev/null 2>&1 || true
	docker volume rm "$NAME" >/dev/null 2>&1 || true
	docker network rm "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

run_phase() {
	docker run -d --name "$NAME-redis" --network "$NAME" --network-alias redis \
		-v "$NAME:/data" "$1" >/dev/null
	docker run -d --name "$NAME-app" --network "$NAME" -e UPVECTOR_TOKEN=smoke-token \
		-e UPVECTOR_REDIS_URL=redis://redis:6379 "$APP_IMAGE" >/dev/null
	docker exec -e WRITE="$2" "$NAME-app" bun -e '
const headers = { Authorization: "Bearer smoke-token", "Content-Type": "application/json" }
const call = async (path, body) => {
  const response = await fetch(`http://localhost:8080${path}`, { method: "POST", headers, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${await response.text()}`)
  return (await response.json()).result
}
const until = async (what, check) => {
  for (let i = 0; i < 300; i++) {
    if (await check().catch(() => false)) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for ${what}`)
}
const COUNT = 500
// Scattered but repeatable values, so that no two rows are near-duplicates.
const scatter = (n) => Math.fround(((Math.sin(n) * 43758.5453) % 1) || 0.5)
const vectorOf = (i) => Array.from({ length: 8 }, (_, d) => scatter(i * 8 + d + 1))
const rows = Array.from({ length: COUNT }, (_, i) => ({ id: `id-${i}`, vector: vectorOf(i), metadata: { i }, data: `text ${i}` }))
await until("health", async () => (await fetch("http://localhost:8080/health")).ok)
for (const ns of ["", "/other"]) if (process.env.WRITE === "1") await call(`/upsert${ns}`, rows)
await until("indexed counts", async () => {
  const { namespaces } = await call("/info")
  return namespaces[""]?.vectorCount === COUNT && namespaces.other?.vectorCount === COUNT
})
for (const ns of ["", "/other"]) {
  // Batches stay under the read budget, which assumes maximum-size rows.
  for (let i = 0; i < COUNT; i += 5) {
    const batch = rows.slice(i, i + 5)
    const fetched = await call(`/fetch${ns}`, { ids: batch.map((row) => row.id), includeVectors: true, includeMetadata: true, includeData: true })
    if (!Bun.deepEquals(fetched, batch)) throw new Error(`Stored values differ in "${ns}" from row ${i}`)
  }
  for (const row of rows) {
    const [hit] = await call(`/query${ns}`, { vector: row.vector, topK: 50 })
    if (hit?.id !== row.id || Math.abs(hit.score - 1) > 1e-4) throw new Error(`Query for ${row.id} returned ${JSON.stringify(hit)}`)
  }
}
'
	docker exec "$NAME-redis" redis-cli SAVE >/dev/null
	docker rm -fv "$NAME-app" >/dev/null
	docker stop "$NAME-redis" >/dev/null
	docker rm "$NAME-redis" >/dev/null
	echo "$1: 1000 vectors verified"
}

docker network create "$NAME" >/dev/null
docker volume create "$NAME" >/dev/null
run_phase "$FROM" 1
run_phase "$TO" 0
