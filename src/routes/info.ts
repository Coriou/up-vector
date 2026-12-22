import { type Context, Hono } from "hono"
import { config } from "../config"
import { getClient } from "../redis"
import { loadDimension, parseNumDocs, readIndexInfo } from "../translate/index"
import { NS_REGISTRY } from "../translate/keys"

export const infoRoutes = new Hono()

const INFO_BATCH_SIZE = 32

const handleInfo = async (c: Context) => {
	const redis = getClient()
	const namespaceNames = await redis.smembers(NS_REGISTRY)

	// Ensure default namespace is always included (Upstash always returns it)
	const allNamespaces = namespaceNames.includes("") ? namespaceNames : ["", ...namespaceNames]

	const namespaces: Record<string, { vectorCount: number; pendingVectorCount: number }> =
		Object.create(null)
	let totalVectorCount = 0
	let detectedDimension = config.dimension ?? 0

	// Pipeline a bounded number of FT.INFO replies even on large multi-tenant indexes.
	for (let start = 0; start < allNamespaces.length; start += INFO_BATCH_SIZE) {
		const batch = allNamespaces.slice(start, start + INFO_BATCH_SIZE)
		const counts = await Promise.all(
			batch.map(async (ns) => {
				const info = await readIndexInfo(ns)
				return info === undefined ? 0 : parseNumDocs(info)
			}),
		)
		for (const [i, ns] of batch.entries()) {
			const vectorCount = counts[i]
			namespaces[ns] = { vectorCount, pendingVectorCount: 0 }
			totalVectorCount += vectorCount
			if (detectedDimension === 0 && vectorCount > 0) {
				detectedDimension = (await loadDimension(ns)) ?? 0
			}
		}
	}
	// Nothing is stored yet: report the dimension /upsert-data will use, if known.
	if (detectedDimension === 0 && config.embeddingProvider !== "disabled") {
		detectedDimension = config.embeddingDimension ?? 0
	}

	return c.json({
		result: {
			vectorCount: totalVectorCount,
			pendingVectorCount: 0,
			// Upstash exposes a byte-size estimate; RediSearch reports something
			// different per version, and the SDK only uses this for diagnostics.
			// Returning 0 keeps the field present (it's required in the SDK type)
			// while being explicit that we don't track it.
			indexSize: 0,
			dimension: detectedDimension,
			similarityFunction: config.metric,
			indexType: "DENSE",
			denseIndex: {
				dimension: detectedDimension,
				similarityFunction: config.metric,
				...(config.embeddingProvider !== "disabled"
					? { embeddingModel: config.embeddingModel }
					: {}),
			},
			namespaces,
		},
	})
}

infoRoutes.get("/info", handleInfo)
infoRoutes.post("/info", handleInfo)
