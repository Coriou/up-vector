import { describe, expect, mock, test } from "bun:test"
import { HTTPException } from "hono/http-exception"
import { config } from "../../src/config"
import { ValidationError } from "../../src/errors"

type SendFn = (command: string, args: string[]) => Promise<unknown>
let send: SendFn
let connected = true

// createIndexInternal reaches Redis through ../redis's getClient(); stub it so
// the "Index already exists" verification path can be driven deterministically.
mock.module("../../src/redis", () => ({
	getClient: () => ({
		connected,
		send,
	}),
	// Mirror the real module's remaining exports: Bun 1.4 validates statically
	// bound named exports against whatever this registry hands out, and other
	// suites in the same process bind isRedisHealthy et al.
	initRedis: async () => {},
	isRedisHealthy: async () => true,
	reinitRedis: async () => {},
	closeRedis: async () => {},
}))

// Dynamic import: the module under test must bind the stubbed redis module.
const { dropIndex, ensureIndex, getDetectedDimension, loadDimension } = await import(
	"../../src/translate/index"
)

const resp3Info = (dim: number, metric = "COSINE") => ({
	num_docs: 0,
	attributes: [{ dim, distance_metric: metric }],
})

function existingIndex(info: unknown): void {
	send = async (command) => {
		if (command === "FT.CREATE") throw new Error("Index already exists")
		if (command === "FT.INFO") return info
		throw new Error(`unexpected command ${command}`)
	}
}

describe("existing-index FT.INFO verification", () => {
	test("throws instead of caching when FT.INFO itself fails", async () => {
		send = async (command) => {
			if (command === "FT.CREATE") throw new Error("Index already exists")
			if (command === "FT.INFO") throw new Error("ERR transient proxy failure")
			throw new Error(`unexpected command ${command}`)
		}
		const ns = "verify-ftinfo-failure"
		await expect(ensureIndex(ns, 4)).rejects.toThrow(/could not be verified/)
		expect(getDetectedDimension(ns)).toBeUndefined()
	})

	test("throws instead of caching when FT.INFO yields no readable dimension", async () => {
		existingIndex({ num_docs: 3, attributes: [{ distance_metric: "COSINE" }] })
		const ns = "verify-no-dim"
		await expect(ensureIndex(ns, 4)).rejects.toThrow(/could not be verified/)
		expect(getDetectedDimension(ns)).toBeUndefined()
	})

	test("caches the detected dimension when verification succeeds", async () => {
		existingIndex(resp3Info(7))
		const ns = "verify-success"
		await expect(ensureIndex(ns, 7)).resolves.toBeUndefined()
		expect(getDetectedDimension(ns)).toBe(7)
	})

	test("still raises ValidationError on a real dimension mismatch", async () => {
		existingIndex(resp3Info(8))
		const ns = "verify-mismatch"
		await expect(ensureIndex(ns, 4)).rejects.toThrow(ValidationError)
	})
})

describe("rejected indexes never enter trusted caches", () => {
	test("rechecks an incompatible existing index on every upsert", async () => {
		existingIndex(resp3Info(4, "IP"))
		for (let i = 0; i < 2; i++) {
			await expect(ensureIndex("metric-retry-create", 4)).rejects.toThrow(/metric mismatch/)
			expect(getDetectedDimension("metric-retry-create")).toBeUndefined()
		}
	})
	test("rechecks an incompatible index on every dimension lookup", async () => {
		existingIndex(resp3Info(4, "IP"))
		for (let i = 0; i < 2; i++) {
			await expect(loadDimension("metric-retry-load")).rejects.toThrow(/metric mismatch/)
			expect(getDetectedDimension("metric-retry-load")).toBeUndefined()
		}
	})
})

test("cold dimension lookup accepts Redis metric aliases", async () => {
	const original = config.metric
	try {
		for (const [metric, redisMetric] of [
			["EUCLIDEAN", "L2"],
			["DOT_PRODUCT", "IP"],
		] as const) {
			config.metric = metric
			existingIndex(resp3Info(4, redisMetric))
			await expect(loadDimension(`load-alias-${metric}`)).resolves.toBe(4)
		}
	} finally {
		config.metric = original
	}
})

test("a cold write during an outage cannot rely on a previously cached index", async () => {
	const ns = "offline-index"
	send = async () => "OK"
	await ensureIndex(ns, 3)
	try {
		connected = false
		existingIndex(resp3Info(4))
		await expect(ensureIndex(ns, 3)).rejects.toThrow(/Dimension mismatch/)
		await expect(loadDimension(ns)).resolves.toBe(4)
	} finally {
		connected = true
	}
})

test.each([503, 504] as const)("index verification preserves request error %i", async (status) => {
	const error = new HTTPException(status)
	send = async (command) => {
		if (command === "FT.CREATE") throw new Error("Index already exists")
		throw error
	}
	await expect(ensureIndex(`verify-${status}`, 3)).rejects.toBe(error)
})

test("old in-flight creation cannot overwrite a new Redis generation's cache", async () => {
	const { advanceRedisGeneration } = await import("../../src/redis-generation")
	const old = Promise.withResolvers<unknown>()
	send = async () => old.promise
	const pending = ensureIndex("generation-race", 3)
	advanceRedisGeneration()
	send = async () => "OK"
	await ensureIndex("generation-race", 4)
	old.resolve("OK")
	await expect(pending).rejects.toThrow(/Dimension mismatch/)
	expect(getDetectedDimension("generation-race")).toBe(4)
})

test("a cold lookup resolved in the same tick as a drop cannot suppress the next create", async () => {
	const ns = "drop-race"
	const info = Promise.withResolvers<unknown>()
	const dropped = Promise.withResolvers<unknown>()
	let creates = 0
	send = (command) => {
		if (command === "FT.INFO") return info.promise
		if (command === "FT.DROPINDEX") return dropped.promise
		if (command === "FT.CREATE") creates++
		return Promise.resolve("OK")
	}
	const lookup = loadDimension(ns)
	const drop = dropIndex(ns)
	info.resolve(resp3Info(3))
	dropped.resolve("OK")
	await Promise.all([lookup, drop])
	expect(getDetectedDimension(ns)).toBeUndefined()
	await ensureIndex(ns, 3)
	expect(creates).toBe(1)
})

test("a drop spanning reconnect invalidates a lookup on the new connection", async () => {
	const { advanceRedisGeneration } = await import("../../src/redis-generation")
	const ns = "drop-reconnect"
	const dropped = Promise.withResolvers<unknown>()
	send = async (command) => (command === "FT.DROPINDEX" ? dropped.promise : resp3Info(3))
	const drop = dropIndex(ns)
	advanceRedisGeneration()
	expect(await loadDimension(ns)).toBe(3)
	dropped.resolve("OK")
	await drop
	expect(getDetectedDimension(ns)).toBeUndefined()
})

test("coalesced creator revalidates dimensions if reconnect clears its cache", async () => {
	const { advanceRedisGeneration } = await import("../../src/redis-generation")
	const gate = Promise.withResolvers<unknown>()
	let creates = 0
	send = async (command) => {
		if (command === "FT.CREATE" && creates++ === 0) return gate.promise
		if (command === "FT.CREATE") throw new Error("Index already exists")
		if (command === "FT.INFO") return resp3Info(3)
		throw new Error(`unexpected command ${command}`)
	}
	const first = ensureIndex("reconnect-coalesced", 3)
	const second = ensureIndex("reconnect-coalesced", 4)
	const outcome = second.then(
		() => "accepted",
		(error: Error) => error.message,
	)
	advanceRedisGeneration()
	gate.resolve("OK")
	await first
	expect(await outcome).toMatch(/Dimension mismatch/)
})
