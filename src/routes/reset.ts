import { type Context, Hono } from "hono"
import { log } from "../logger"
import { changeNamespaces } from "../namespace-gate"
import { getClient } from "../redis"
import { dropIndex } from "../translate/index"
import {
	deleteKeysByPattern,
	EMBEDDING_NS_REGISTRY,
	NS_REGISTRY,
	RENAMES,
	validateNamespace,
	vectorPrefix,
} from "../translate/keys"

export const resetRoutes = new Hono()

const handleReset = async (c: Context) => {
	const ns = c.req.param("namespace") ?? ""
	validateNamespace(ns)
	const all = c.req.query("all") !== undefined
	await changeNamespaces(all ? [] : [ns], () => reset(ns, all))
	return c.json({ result: "Success" })
}

async function reset(ns: string, all: boolean) {
	const redis = getClient()

	if (all) {
		// Reset every namespace we know about. We deliberately do *not* fall back
		// to a blanket `v:*` SCAN here — that would clobber unrelated keys in a
		// shared Redis instance, which has bitten people before. Instead we union
		// the namespace registry with any indexes that exist as `idx:*`, then
		// delete only those namespaces' key prefixes.
		const namespaces = await redis.smembers(NS_REGISTRY)
		// During a rename, moved keys may not yet be listed or indexed.
		const pending = await redis.hkeys(RENAMES)

		// An index can be the only trace of a namespace in an older database.
		// Abort before deleting anything if we cannot enumerate it.
		const allIndexes = (await redis.send("FT._LIST", [])) as string[]

		const orphanNamespaces = allIndexes
			.filter((idx) => idx.startsWith("idx:"))
			.map((idx) => idx.slice(4))
		const dropTargets = Array.from(new Set([...namespaces, ...orphanNamespaces, ...pending]))
		if (orphanNamespaces.length > 0) {
			await redis.sadd(NS_REGISTRY, ...orphanNamespaces)
		}

		// Drop indexes (best-effort) — failures shouldn't block the rest of the
		// cleanup. Use allSettled so a missing/half-broken index doesn't abort.
		const dropResults = await Promise.allSettled(dropTargets.map((n) => dropIndex(n)))
		for (let i = 0; i < dropResults.length; i++) {
			const result = dropResults[i]
			if (result.status === "rejected") {
				log.warn("dropIndex failed during reset all", {
					namespace: dropTargets[i],
					error: result.reason instanceof Error ? result.reason.message : String(result.reason),
				})
			}
		}

		// Delete each namespace's key range explicitly. Doing it per-namespace
		// keeps the SCAN MATCH narrow and bounded — and crucially never touches
		// keys that don't belong to up-vector. Run them in parallel; each
		// per-namespace deleteKeysByPattern is already serial inside (SCAN +
		// DEL loop) so concurrency = number of namespaces is bounded.
		const deleteResults = await Promise.allSettled(
			dropTargets.map((n) => deleteKeysByPattern(`${vectorPrefix(n)}*`)),
		)
		for (let i = 0; i < deleteResults.length; i++) {
			const result = deleteResults[i]
			if (result.status === "rejected") {
				log.warn("deleteKeysByPattern failed during reset all", {
					namespace: dropTargets[i],
					error: result.reason instanceof Error ? result.reason.message : String(result.reason),
				})
			}
		}

		// All namespaces were attempted, but partial cleanup is never Success.
		const failure = [...dropResults, ...deleteResults].find(
			(result) => result.status === "rejected",
		)
		if (failure?.status === "rejected") throw failure.reason

		// Keep the namespace registry intact: Upstash reset empties namespaces but
		// does not delete them. The embedding-mode registry is cleared because
		// up-vector lets a reset namespace be reused either through dense vectors
		// or /upsert-data; /upsert-data re-marks the namespace when used again.
		await redis.del(EMBEDDING_NS_REGISTRY, RENAMES)
	} else {
		// Reset single namespace
		await dropIndex(ns)
		await deleteKeysByPattern(`${vectorPrefix(ns)}*`)
		// Keep the namespace registered if it was known before reset. Resetting an
		// unknown namespace remains a no-op and does not create a new namespace.
		await redis.srem(EMBEDDING_NS_REGISTRY, ns)
	}
}

resetRoutes.post("/reset/:namespace?", handleReset)
resetRoutes.delete("/reset/:namespace?", handleReset)
