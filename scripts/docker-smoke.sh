#!/bin/bash
set -euo pipefail

IMAGE="${1:-up-vector:smoke}"
REDIS_TAG="${2:-7.4.0-v8}"
NETWORK_ID=""
REDIS_ID=""
APP_ID=""
cleanup() {
	if [[ -n "$APP_ID" ]]; then docker rm -fv "$APP_ID" >/dev/null || true; fi
	if [[ -n "$REDIS_ID" ]]; then docker rm -fv "$REDIS_ID" >/dev/null || true; fi
	if [[ -n "$NETWORK_ID" ]]; then docker network rm "$NETWORK_ID" >/dev/null || true; fi
}
trap cleanup EXIT

NETWORK_ID=$(docker network create "up-vector-smoke-$$-${RANDOM}")
REDIS_ID=$(docker run -d --network "$NETWORK_ID" --network-alias redis \
	"redis/redis-stack-server:${REDIS_TAG}")
APP_ID=$(docker run -d --network "$NETWORK_ID" \
	-e UPVECTOR_TOKEN=smoke-token \
	-e UPVECTOR_REDIS_URL=redis://redis:6379 \
	"$IMAGE")

# Exercise the final image with its own runtime. No host ports, production data,
# external SDK credentials, or additional floating curl image are needed.
docker exec "$APP_ID" bun -e '
const base = "http://localhost:8080"
const headers = { Authorization: "Bearer smoke-token", "Content-Type": "application/json" }
const pause = () => new Promise(resolve => setTimeout(resolve, 100))
let ready = false
for (let i = 0; i < 300; i++) {
  try { if ((await fetch(`${base}/health`)).ok) { ready = true; break } } catch {}
  await pause()
}
if (!ready) throw new Error("Artifact never became healthy")
if ((await fetch(`${base}/info`)).status !== 401) throw new Error("Artifact auth failed")
const post = async (path, body) => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) })
  const value = await response.json()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(value)}`)
  return value.result
}
const vector = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]
if (await post("/upsert", { id: "smoke-1", vector, metadata: { source: "smoke" } }) !== "Success") {
  throw new Error("Artifact upsert failed")
}
let hit
for (let i = 0; i < 100; i++) {
  const rows = await post("/query", { vector, topK: 1, includeVectors: true, includeMetadata: true })
  hit = rows[0]
  if (hit) break
  await pause()
}
if (hit?.id !== "smoke-1" || hit.metadata?.source !== "smoke" || !Array.isArray(hit.vector) ||
    hit.vector.length !== vector.length || !hit.vector.every((v, i) => Number.isFinite(v) && Math.abs(v - vector[i]) < 1e-6) ||
    !Number.isFinite(hit.score) || Math.abs(hit.score - 1) > 0.0001) {
  throw new Error(`Artifact query roundtrip failed: ${JSON.stringify(hit)}`)
}
console.log(`Docker artifact smoke passed; Bun ${Bun.version}`)
'
