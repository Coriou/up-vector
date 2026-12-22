import { type Context, Hono } from "hono"
import { z } from "zod"
import { ValidationError } from "../errors"
import { log } from "../logger"
import { changeNamespaces } from "../namespace-gate"
import { getClient } from "../redis"
import { dropIndex, ensureIndex, loadDimension, readIndexInfo } from "../translate/index"
import {
	deleteKeysByPattern,
	EMBEDDING_NS_REGISTRY,
	MAX_SCAN_ITERATIONS,
	NS_REGISTRY,
	parseVectorKey,
	RENAMES,
	validateNamespace,
	vectorKey,
	vectorPrefix,
} from "../translate/keys"

export const namespaceRoutes = new Hono()

// List namespaces
const handleList = async (c: Context) => {
	const redis = getClient()
	const namespaces = await redis.smembers(NS_REGISTRY)
	return c.json({ result: namespaces.includes("") ? namespaces : ["", ...namespaces] })
}

namespaceRoutes.get("/list-namespaces", handleList)
namespaceRoutes.post("/list-namespaces", handleList)

// Delete namespace
const handleDeleteNamespace = async (c: Context) => {
	const ns = c.req.param("namespace")
	if (!ns) {
		return c.json({ error: "Namespace is required", status: 400 }, 400)
	}
	validateNamespace(ns)
	await changeNamespaces([ns], async () => {
		const redis = getClient()
		await dropIndex(ns)
		await deleteKeysByPattern(`${vectorPrefix(ns)}*`)
		await redis.srem(NS_REGISTRY, ns)
		await redis.srem(EMBEDDING_NS_REGISTRY, ns)
	})

	return c.json({ result: "Success" })
}

namespaceRoutes.delete("/delete-namespace/:namespace", handleDeleteNamespace)
namespaceRoutes.post("/delete-namespace/:namespace", handleDeleteNamespace)

const RenameNamespaceBody = z.object({
	namespace: z.string(),
	newNamespace: z.string(),
	deleteExisting: z.boolean().default(false),
})

namespaceRoutes.post("/rename-namespace", async (c) => {
	const body = await c.req.json()
	const parsed = RenameNamespaceBody.parse(body)

	validateNamespace(parsed.namespace)
	validateNamespace(parsed.newNamespace)

	if (parsed.namespace === "") {
		throw new ValidationError("Default namespace cannot be renamed")
	}
	if (parsed.newNamespace === "") {
		throw new ValidationError("New namespace must not be the default namespace")
	}
	if (parsed.namespace === parsed.newNamespace) {
		return c.json({ result: { renamed: true } })
	}

	const renamed = await changeNamespaces([parsed.namespace, parsed.newNamespace], () =>
		rename(parsed),
	)
	return c.json({ result: { renamed } })
})

type Rename = z.infer<typeof RenameNamespaceBody>
type Pending = Rename & { dimension?: number; clearing: boolean }

// One command reserves both names or advances both copies to the next phase.
async function saveRename(record: Pending) {
	const value = JSON.stringify(record)
	await getClient().hset(RENAMES, record.namespace, value, record.newNamespace, value)
}

const MOVE = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return redis.call('RENAME', KEYS[1], KEYS[2])
end
return 0`

async function rename(request: Rename): Promise<boolean> {
	const { namespace: from, newNamespace: to, deleteExisting } = request
	const redis = getClient()
	const [source, target] = await redis.hmget(RENAMES, from, to)
	if (source !== target) return false
	let record: Pending | undefined = source ? JSON.parse(source) : undefined
	if (record) {
		if (record.namespace !== from || record.newNamespace !== to) return false
		if (record.clearing && !deleteExisting) return false
	} else {
		if (!(await namespaceExists(from))) return false
		if (!deleteExisting && (await namespaceExists(to))) return false
	}

	try {
		// Re-enumerate on every attempt. A lost reply can mean the move succeeded.
		const sourceKeys = await scanKeys(`${vectorPrefix(from)}*`)
		if (!record) {
			const dimension = (await loadDimension(from)) ?? (await inferDimensionFromKeys(sourceKeys))
			record = { ...request, dimension, clearing: deleteExisting }
			await saveRename(record)
		}
		await finishRename(record, sourceKeys)
		return true
	} catch (error) {
		// HSET or HDEL may have succeeded despite a lost reply. Don't issue
		// another command to check after the request deadline.
		if (record) {
			log.warn(`Namespace rename interrupted. Check ${RENAMES} before retrying`, {
				namespace: from,
				newNamespace: to,
				deleteExisting: record.deleteExisting,
			})
		}
		throw error
	}
}

async function finishRename(record: Pending, sourceKeys: string[]) {
	const { namespace: from, newNamespace: to } = record
	const redis = getClient()
	if (record.clearing) {
		await dropIndex(to)
		await deleteKeysByPattern(`${vectorPrefix(to)}*`)
		await redis.srem(EMBEDDING_NS_REGISTRY, to)
		// Once any move is possible, cleanup must never run again.
		await saveRename({ ...record, clearing: false })
	}

	await dropIndex(from)
	for (const sourceKey of sourceKeys) {
		const parsedKey = parseVectorKey(sourceKey)
		if (!parsedKey) continue
		await redis.send("EVAL", [MOVE, "2", sourceKey, vectorKey(to, parsedKey.id)])
	}

	await redis.sadd(NS_REGISTRY, to)
	if (await redis.sismember(EMBEDDING_NS_REGISTRY, from)) {
		await redis.sadd(EMBEDDING_NS_REGISTRY, to)
		await redis.srem(EMBEDDING_NS_REGISTRY, from)
	}
	if (record.dimension !== undefined) await ensureIndex(to, record.dimension)
	await redis.srem(NS_REGISTRY, from)
	await redis.hdel(RENAMES, from, to)
}

async function namespaceExists(ns: string): Promise<boolean> {
	const redis = getClient()
	if (await redis.sismember(NS_REGISTRY, ns)) return true

	const keys = await scanKeys(`${vectorPrefix(ns)}*`, 1)
	if (keys.length > 0) return true

	// A configured dimension alone is not evidence that the source still exists.
	return (await readIndexInfo(ns)) !== undefined
}

async function scanKeys(pattern: string, limit = Number.POSITIVE_INFINITY): Promise<string[]> {
	const redis = getClient()
	const keys = new Set<string>()
	let cursor = "0"
	let iterations = 0

	do {
		if (++iterations > MAX_SCAN_ITERATIONS) {
			// Loud like range.ts: a truncated enumeration reported a rename or
			// existence verdict as complete. (deep audit 2026-09-06, F3)
			throw new ValidationError(
				`Keyspace exceeds the scanable key limit (${MAX_SCAN_ITERATIONS} SCAN iterations); namespace enumeration aborted`,
			)
		}
		const result = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100)
		const [next, batch] = result as unknown as [string, string[]]
		for (const key of batch) {
			keys.add(key)
			if (keys.size >= limit) break
		}
		cursor = next
		if (keys.size >= limit) break
	} while (cursor !== "0")

	return Array.from(keys)
}

async function inferDimensionFromKeys(keys: string[]): Promise<number | undefined> {
	const redis = getClient()
	for (const key of keys) {
		const encoded = await redis.hget(key, "_vec")
		if (!encoded) continue
		const byteLength = Buffer.from(encoded, "base64").byteLength
		if (byteLength > 0 && byteLength % 4 === 0) {
			return byteLength / 4
		}
	}
	return undefined
}
