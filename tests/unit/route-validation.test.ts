import { describe, expect, mock, test } from "bun:test"
import type { RedisClient } from "bun"
import { Hono } from "hono"
import { config } from "../../src/config"
import { ValidationError } from "../../src/errors"
import { errorHandler } from "../../src/middleware/error-handler"
import { timeoutMiddleware } from "../../src/middleware/timeout"
import { guardRedisCommands } from "../../src/request-context"

// Routes resolve the Redis client lazily via getClient(); register the stub
// BEFORE the route modules load, so their `../redis` bindings pick up the mock.
let scanImpl: (cursor: string) => Promise<[string, string[]]> = async () => {
	throw new Error("unexpected SCAN call")
}
const delCalls: string[][] = []
const fakeRedis = {
	hgetall: async () => ({}),
	hkeys: async () => [],
	hget: async () => null,
	exists: async () => 1,
	hmget: async () => [null, null, null],
	del: async (...keys: string[]) => {
		delCalls.push(keys)
		return keys.length
	},
	scan: (cursor: string) => scanImpl(cursor),
	// FT.DROPINDEX during reset: missing-index wording so dropIndex swallows it
	// and the outcome of the SCAN loop is what surfaces.
	send: async (_command: string, _args: string[]): Promise<unknown> => {
		if (_command === "FT._LIST") return []
		throw new Error("Unknown index name")
	},
	sadd: async () => 1,
	srem: async () => 1,
	smembers: async (): Promise<string[]> => [],
	sismember: async () => 1,
}
// Same guard as the real client: no command starts after the request deadline.
const guardedRedis = guardRedisCommands(fakeRedis)

mock.module("../../src/redis", () => ({
	getClient: () => guardedRedis,
	// Full export surface: these modules share the test process with files
	// whose code statically binds other named exports from ../redis.
	initRedis: async () => {},
	isRedisHealthy: async () => true,
	reinitRedis: async () => {},
	closeRedis: async () => {},
}))

// Dynamic imports are required here: the route modules must be evaluated after
// mock.module registers the redis stub, which static hoisting prevents.
const [
	{ deleteRoutes },
	{ fetchRoutes },
	{ collectScanKeys, rangeRoutes },
	{ resetRoutes },
	{ randomRoutes },
	{ infoRoutes },
	{ namespaceRoutes },
] = await Promise.all([
	import("../../src/routes/delete"),
	import("../../src/routes/fetch"),
	import("../../src/routes/range"),
	import("../../src/routes/reset"),
	import("../../src/routes/random"),
	import("../../src/routes/info"),
	import("../../src/routes/namespaces"),
])

// Bun's RedisClient can't be constructed in tests; the stub implements the
// subset of methods these handlers call.
const stubClient = fakeRedis as unknown as RedisClient

function appWith(routes: Hono): Hono {
	const app = new Hono()
	app.onError(errorHandler)
	app.route("/", routes)
	return app
}

async function postJson(app: Hono, path: string, body: unknown): Promise<Response> {
	return app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

interface Envelope {
	error?: string
	status?: number
	result?: {
		deleted?: number
		nextCursor?: string
		vectors?: Array<{ id: string }>
	}
}

describe("index info", () => {
	test("returns an error when Redis denies FT.INFO", async () => {
		const originalSend = fakeRedis.send
		fakeRedis.send = async () => {
			throw new Error("NOPERM this user has no permissions to run FT.INFO")
		}
		try {
			const response = await appWith(infoRoutes).request("/info")
			expect(response.status).toBe(500)
			expect(await response.json()).toEqual({ error: "Internal Server Error", status: 500 })
		} finally {
			fakeRedis.send = originalSend
		}
	})

	test("counts all namespaces in bounded batches including those without an index", async () => {
		const originalSend = fakeRedis.send
		const originalMembers = fakeRedis.smembers
		const names = Array.from({ length: 70 }, (_, i) => `counted-${i}`)
		fakeRedis.smembers = async () => names
		let pending = 0
		let peak = 0
		fakeRedis.send = async (_command, [index]) => {
			if (index === "idx:") throw new Error("Unknown Index name")
			peak = Math.max(peak, ++pending)
			await Promise.resolve()
			pending--
			return { num_docs: 1, attributes: [{ dim: 8, distance_metric: "COSINE" }] }
		}
		try {
			const response = await appWith(infoRoutes).request("/info")
			expect(response.status).toBe(200)
			expect(await response.json()).toMatchObject({
				result: {
					vectorCount: names.length,
					namespaces: { "": { vectorCount: 0 }, "counted-69": { vectorCount: 1 } },
				},
			})
			expect(peak).toBeLessThanOrEqual(32)
		} finally {
			fakeRedis.send = originalSend
			fakeRedis.smembers = originalMembers
		}
	})
})

describe("fetch ID validation parity with write path", () => {
	test("rejects an id containing a control character", async () => {
		const res = await postJson(appWith(fetchRoutes), "/fetch/ns", { ids: ["a\nb"] })
		expect(res.status).toBe(400)
		const json = (await res.json()) as Envelope
		expect(json.error).toBe("Vector ID must not contain control characters")
	})

	test("rejects an empty id", async () => {
		const res = await postJson(appWith(fetchRoutes), "/fetch/ns", { ids: [""] })
		expect(res.status).toBe(400)
		const json = (await res.json()) as Envelope
		expect(json.error).toBe("Vector ID must not be empty")
	})

	test("still accepts plain string ids", async () => {
		const res = await postJson(appWith(fetchRoutes), "/fetch/ns", { ids: ["doc-1"] })
		expect(res.status).toBe(200)
	})
})

describe("delete ID validation parity with write path", () => {
	test("rejects an id containing a control character without touching redis", async () => {
		const before = delCalls.length
		const res = await postJson(appWith(deleteRoutes), "/delete/ns", { ids: ["a\nb"] })
		expect(res.status).toBe(400)
		const json = (await res.json()) as Envelope
		expect(json.error).toBe("Vector ID must not contain control characters")
		expect(delCalls.length).toBe(before)
	})

	test("rejects an over-length id", async () => {
		const res = await postJson(appWith(deleteRoutes), "/delete/ns", { ids: ["x".repeat(1025)] })
		expect(res.status).toBe(400)
	})

	test("still deletes plain string ids", async () => {
		const res = await postJson(appWith(deleteRoutes), "/delete/ns", { ids: ["doc-1"] })
		expect(res.status).toBe(200)
		const json = (await res.json()) as Envelope
		expect(json.result?.deleted).toBe(1)
	})
})

describe("collectScanKeys", () => {
	test("returns deduplicated keys when the scan terminates", async () => {
		scanImpl = async (cursor: string): Promise<[string, string[]]> =>
			cursor === "0" ? ["5", ["v:ns:b", "v:ns:a"]] : ["0", ["v:ns:a"]]
		const keys = await collectScanKeys(stubClient, "v:ns:*", 10)
		expect([...keys].sort()).toEqual(["v:ns:a", "v:ns:b"])
	})

	test("throws instead of silently truncating when the iteration cap is hit", async () => {
		scanImpl = async (): Promise<[string, string[]]> => ["9", ["v:ns:x"]]
		let caught: unknown
		try {
			await collectScanKeys(stubClient, "v:ns:*", 3)
		} catch (err) {
			caught = err
		}
		expect(caught).toBeInstanceOf(ValidationError)
		if (caught instanceof Error) {
			expect(caught.message).toContain("exceeds the scanable key limit")
		}
	})
})

describe("range endpoint behavior below the scan cap", () => {
	test("returns a complete page with an empty nextCursor", async () => {
		scanImpl = async (): Promise<[string, string[]]> => ["0", ["v:ns:b", "v:ns:a"]]
		const res = await postJson(appWith(rangeRoutes), "/range/ns", { cursor: "", limit: 100 })
		expect(res.status).toBe(200)
		const json = (await res.json()) as Envelope
		expect(json.result?.nextCursor).toBe("")
		expect(json.result?.vectors?.map((v) => v.id)).toEqual(["a", "b"])
	})
})

describe("explicit-id resource budgets", () => {
	for (const [routes, path] of [
		[fetchRoutes, "/fetch/ns"],
		[deleteRoutes, "/delete/ns"],
	] as const) {
		test(`${path} rejects more than 1000 ids before Redis work`, async () => {
			const ids = Array.from({ length: 1001 }, (_, i) => `id-${i}`)
			const res = await postJson(appWith(routes), path, { ids })
			expect(res.status).toBe(400)
			expect(await res.json()).toMatchObject({ error: "Batch must not exceed 1000 ids" })
		})
	}
})

// Never reaches cursor "0", and never yields to a timer.
const endless = async (): Promise<[string, string[]]> => ["9", []]

describe("scan iteration cap fails loudly on paths that need a full enumeration", () => {
	// A truncated enumeration reported as success would pass for a complete
	// answer. (deep audit 2026-09-06, F3)
	test("fetch by prefix aborts with 400", async () => {
		scanImpl = endless
		const res = await postJson(appWith(fetchRoutes), "/fetch/ns", { prefix: "a" })
		expect(res.status).toBe(400)
	})

	test("random sample aborts with 400", async () => {
		scanImpl = endless
		const res = await postJson(appWith(randomRoutes), "/random/ns", {})
		expect(res.status).toBe(400)
	})

	test("rename aborts with 400 before it clears the target", async () => {
		scanImpl = endless
		delCalls.length = 0
		const res = await postJson(appWith(namespaceRoutes), "/rename-namespace", {
			namespace: "from",
			newNamespace: "to",
			deleteExisting: true,
		})
		expect(res.status).toBe(400)
		const json = (await res.json()) as Envelope
		expect(json.error).toContain("scanable key limit")
		expect(delCalls).toEqual([])
	})
})

describe("deletions scan until cursor 0 or the request deadline", () => {
	// The number of rounds depends on the whole database, not on the namespace.
	// Stopping early must never be reported as success. (deep audit 2026-09-06, F3)
	for (const [name, routes, path, body] of [
		["delete by prefix", deleteRoutes, "/delete/ns", { prefix: "a" }],
		["delete by filter", deleteRoutes, "/delete/ns", { filter: "x > 1" }],
		["namespace reset", resetRoutes, "/reset/ns", {}],
		["delete-namespace", namespaceRoutes, "/delete-namespace/ns", {}],
	] as const) {
		test(`${name} succeeds only after the last of 12,000 rounds`, async () => {
			let rounds = 0
			scanImpl = async () => [++rounds < 12_000 ? "9" : "0", []]
			const res = await postJson(appWith(routes), path, body)
			expect(res.status).toBe(200)
			expect(rounds).toBe(12_000)
		})

		test(`${name} answers 504 at the deadline when the scan never ends`, async () => {
			const original = config.requestTimeout
			config.requestTimeout = 50
			scanImpl = endless
			const app = new Hono()
			app.onError(errorHandler)
			app.use(timeoutMiddleware)
			app.route("/", routes)
			try {
				const res = await postJson(app, path, body)
				expect(res.status).toBe(504)
			} finally {
				config.requestTimeout = original
			}
		})
	}
})

describe("fetch by prefix", () => {
	test("returns a result object per scan-derived key", async () => {
		scanImpl = async (): Promise<[string, string[]]> => ["0", ["v:ns:doc-1", "v:ns:doc-2"]]
		const res = await postJson(appWith(fetchRoutes), "/fetch/ns", {
			prefix: "doc",
			includeMetadata: true,
		})
		expect(res.status).toBe(200)
		const json = (await res.json()) as { result: Array<{ id: string } | null> }
		expect(json.result.map((v) => v?.id)).toEqual(["doc-1", "doc-2"])
	})
})

test("reset all propagates failed erasure and preserves embedding registry", async () => {
	const originalMembers = fakeRedis.smembers
	fakeRedis.smembers = async () => ["reset-failure"]
	delCalls.length = 0
	scanImpl = async () => {
		throw new ValidationError("scan aborted")
	}
	try {
		const res = await postJson(appWith(resetRoutes), "/reset?all=true", {})
		expect(res.status).toBe(400)
		expect(await res.json()).toMatchObject({ error: "scan aborted" })
		expect(delCalls).toEqual([])
	} finally {
		fakeRedis.smembers = originalMembers
	}
})

test("prefix fetch omits rows deleted after SCAN", async () => {
	const originalExists = fakeRedis.exists
	fakeRedis.exists = async () => 0
	scanImpl = async () => ["0", ["v:ns:gone"]]
	try {
		const res = await postJson(appWith(fetchRoutes), "/fetch/ns", {
			prefix: "gone",
			includeMetadata: true,
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ result: [] })
	} finally {
		fakeRedis.exists = originalExists
	}
})
