import type { RedisClient } from "bun"
import { type Context, Hono } from "hono"
import { z } from "zod"
import { ValidationError } from "../errors"
import type { FilterNode } from "../filter"
import { compileFilter, evaluate } from "../filter"
import { writeNamespace } from "../namespace-gate"
import { getClient } from "../redis"
import {
	deleteKeysByPattern,
	escapeGlobMeta,
	MAX_SCAN_ITERATIONS,
	validateId,
	validateNamespace,
	validatePrefix,
	vectorKey,
	vectorPrefix,
} from "../translate/keys"

const idSchema = z
	.union([
		z.string(),
		z.number().refine((n) => Number.isFinite(n), "Vector ID must be a finite number"),
	])
	.transform(String)

const DeleteBody = z
	.object({
		ids: z.array(idSchema).max(1000, "Batch must not exceed 1000 ids").optional(),
		prefix: z.string().optional(),
		// Empty filter strings used to silently fall through to the
		// "nothing specified" branch and return `deleted: 0`. Reject explicitly.
		filter: z.string().min(1, "Filter must not be empty").optional(),
	})
	.refine((data) => [data.ids, data.prefix, data.filter].filter(Boolean).length <= 1, {
		message: "Only one of ids, prefix, or filter can be specified",
	})

export const deleteRoutes = new Hono()

const handleDelete = async (c: Context) => {
	const body = await c.req.json()
	const parsed = DeleteBody.parse(body)
	if (parsed.ids) {
		// Delete paths share the write-path ID contract (update.ts) — empty ids,
		// control characters, and over-length ids are rejected identically.
		for (const id of parsed.ids) validateId(id)
	}
	const ns = c.req.param("namespace") ?? ""
	validateNamespace(ns)
	return writeNamespace(ns, () => deleteVectors(c, ns, parsed))
}

async function deleteVectors(c: Context, ns: string, parsed: z.infer<typeof DeleteBody>) {
	const redis = getClient()

	// Delete by IDs
	if (parsed.ids) {
		if (parsed.ids.length === 0) {
			return c.json({ result: { deleted: 0 } })
		}
		const keys = parsed.ids.map((id) => vectorKey(ns, id))
		const deleted = await redis.del(...keys)
		return c.json({ result: { deleted } })
	}

	// Delete by prefix
	if (parsed.prefix) {
		validatePrefix(parsed.prefix)
		const pattern = `${vectorPrefix(ns)}${escapeGlobMeta(parsed.prefix)}*`
		const deleted = await deleteKeysByPattern(pattern)
		return c.json({ result: { deleted } })
	}

	// Delete by filter — O(N) scan, same as Upstash
	if (parsed.filter) {
		const pattern = `${vectorPrefix(ns)}*`
		const deleted = await deleteByFilter(redis, pattern, parsed.filter)
		return c.json({ result: { deleted } })
	}

	// Nothing specified
	return c.json({ result: { deleted: 0 } })
}

async function deleteByFilter(
	redis: RedisClient,
	pattern: string,
	filter: string,
): Promise<number> {
	// Parse filter once (LRU-cached across requests)
	const ast: FilterNode = compileFilter(filter)

	let cursor = "0"
	let totalDeleted = 0
	let iterations = 0

	do {
		if (++iterations > MAX_SCAN_ITERATIONS) {
			// Loud like range.ts: a truncated filter delete that still reports
			// success breaks erasure guarantees. (deep audit 2026-09-06, F3)
			throw new ValidationError(
				`Keyspace exceeds the scanable key limit (${MAX_SCAN_ITERATIONS} SCAN iterations); filter deletion aborted`,
			)
		}
		const result = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100)
		const [next, keys] = result as unknown as [string, string[]]

		if (keys.length > 0) {
			// Fetch metadata for each key in parallel
			const metadatas = await Promise.all(keys.map((key) => redis.hget(key, "metadata")))

			const toDelete: string[] = []
			for (let i = 0; i < keys.length; i++) {
				const raw = metadatas[i]
				// A vector with no metadata still needs to be evaluated against the
				// filter: `HAS NOT FIELD x` should match it. Treat missing/invalid
				// metadata as an empty object so the evaluator decides.
				let meta: Record<string, unknown> = {}
				if (raw) {
					try {
						meta = JSON.parse(raw) as Record<string, unknown>
					} catch {
						// Malformed metadata JSON — fall through with {}
					}
				}
				try {
					if (evaluate(ast, meta)) {
						toDelete.push(keys[i])
					}
				} catch {
					// Defensive: an evaluator failure should never abort the whole
					// delete-by-filter — just skip this candidate.
				}
			}

			if (toDelete.length > 0) {
				totalDeleted += await redis.del(...toDelete)
			}
		}

		cursor = next
	} while (cursor !== "0")

	return totalDeleted
}

deleteRoutes.post("/delete/:namespace?", handleDelete)
deleteRoutes.delete("/delete/:namespace?", handleDelete)
