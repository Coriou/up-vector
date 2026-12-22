import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { config } from "../../src/config"
import { getEmbeddingProvider, OpenAICompatibleEmbeddingProvider } from "../../src/embedding"
import { closeRedis, getClient, initRedis } from "../../src/redis"
import { requestContext } from "../../src/request-context"
import { app } from "../../src/server"
import { eventually } from "../wait"
import { HEADERS, resetAll } from "./setup"

// The app runs in this process so that a test can change its configuration or
// one Redis reply. Each test has its own namespace: the server under test in
// the other suites keeps a separate index cache.
beforeAll(async () => {
	await resetAll()
	await initRedis()
})
afterAll(async () => {
	await closeRedis()
	await resetAll()
})

async function post(path: string, body: unknown = {}) {
	return app.request(path, { method: "POST", headers: HEADERS, body: JSON.stringify(body) })
}

async function result<T = unknown>(path: string, body: unknown = {}) {
	const res = await post(path, body)
	expect({ status: res.status, error: res.ok ? "" : await res.text() }).toEqual({
		status: 200,
		error: "",
	})
	return ((await res.json()) as { result: T }).result
}

test("the provider gets no more calls once the request deadline passes", async () => {
	let calls = 0
	const provider = new OpenAICompatibleEmbeddingProvider({
		apiKey: "test",
		retries: 1,
		retryBaseDelayMs: 0,
		fetchFn: async () => {
			calls++
			const request = requestContext.getStore()
			if (request) request.deadline = 0
			return new Response(null, { status: 429 })
		},
	})
	const embed = spyOn(getEmbeddingProvider(), "embedMany").mockImplementation((inputs) =>
		provider.embedMany(inputs),
	)
	try {
		const res = await post("/query-data", { data: "example" })
		expect(calls).toBe(1)
		expect(res.status).toBe(504)
	} finally {
		embed.mockRestore()
	}
})

test("info reports the embedding dimension until a vector is stored", async () => {
	type Info = { dimension: number; denseIndex: { dimension: number } }
	const { embeddingProvider, embeddingDimension } = config
	try {
		Object.assign(config, { embeddingProvider: "fake", embeddingDimension: 8 })
		const empty = await result<Info>("/info")
		expect([empty.dimension, empty.denseIndex.dimension]).toEqual([8, 8])
		await result("/upsert/info-dimension", { id: "one", vector: [1, 0, 0] })
		await eventually(async () => expect((await result<Info>("/info")).dimension).toBe(3))
		await result("/delete-namespace/info-dimension")
		config.embeddingProvider = "disabled"
		expect((await result<Info>("/info")).dimension).toBe(0)
	} finally {
		Object.assign(config, { embeddingProvider, embeddingDimension })
	}
})

const filtered = { vector: [1, 0, 0], filter: "kind = 'a'" }
for (const [name, query, expected] of [
	["topK 163", { ...filtered, topK: 163 }, [{ id: "one", score: 1 }]],
	[
		"ten queries with topK 20",
		Array(10).fill({ ...filtered, topK: 20 }),
		Array(10).fill([{ id: "one", score: 1 }]),
	],
	[
		"the default topK with data",
		{ ...filtered, includeData: true },
		[{ id: "one", score: 1, data: "text" }],
	],
] as const) {
	test(`the filtering margin alone never rejects a query: ${name}`, async () => {
		await result("/upsert/filter-budget", {
			id: "one",
			vector: [1, 0, 0],
			metadata: { kind: "a" },
			data: "text",
		})
		await eventually(async () =>
			expect(await result<unknown>("/query/filter-budget", query)).toEqual(expected),
		)
	})
}

for (const [status, survives] of [
	["active", true],
	["archived", false],
] as const) {
	test(`delete by filter re-checks metadata changed after it was read: ${status}`, async () => {
		const ns = `filter-race-${status}`
		const key = `v:${ns}:one`
		const archived = { vector: [1, 0, 0], metadata: { status: "archived" } }
		await result(`/upsert/${ns}`, [
			{ id: "one", ...archived },
			{ id: "two", ...archived },
		])
		const redis = getClient()
		const hget = redis.hget
		let changed = false
		redis.hget = (async (target: string, field: string) => {
			const value = await hget(target, field)
			if (target === key && !changed) {
				changed = true
				await redis.send("HSET", [key, "metadata", JSON.stringify({ status, revision: 2 })])
			}
			return value
		}) as typeof redis.hget
		try {
			expect(await result(`/delete/${ns}`, { filter: "status = 'archived'" })).toEqual({
				deleted: survives ? 1 : 2,
			})
		} finally {
			redis.hget = hget
		}
		expect(changed).toBe(true)
		expect(await redis.exists(key)).toBe(survives)
		expect(await redis.exists(`v:${ns}:two`)).toBe(false)
	})
}

for (const [operation, body] of [
	["reset", {}],
	["delete-namespace", {}],
	["delete", { prefix: "o" }],
	["delete", { filter: "HAS NOT FIELD kind" }],
] as const) {
	test(`${operation} ${JSON.stringify(body)} finishes in a database of over a million keys`, async () => {
		const ns = `large-database-${operation}-${Object.keys(body)}`
		await result(`/upsert/${ns}`, { id: "one", vector: [1, 0, 0] })
		// Stand in for a million keys of other applications: 10,000 rounds of
		// 100 keys without a match, then the real keyspace from its start.
		const redis = getClient()
		const scan = redis.scan
		let foreign = 10_000
		redis.scan = (async (cursor: string, ...options: string[]) => {
			if (foreign-- > 0) return ["1", []]
			return Reflect.apply(scan, redis, [foreign === -1 ? "0" : cursor, ...options])
		}) as typeof redis.scan
		try {
			await result(`/${operation}/${ns}`, body)
		} finally {
			redis.scan = scan
		}
		expect(await redis.exists(`v:${ns}:one`)).toBe(false)
	})
}

// Walks the real keyspace again and again, without ever reporting its end.
function scanForever() {
	const redis = getClient()
	const scan = redis.scan
	const state = { calls: 0, ending: false }
	let position = "0"
	redis.scan = (async (_cursor: string, ...options: string[]) => {
		state.calls++
		const [next, keys] = await Reflect.apply(scan, redis, [position, ...options])
		position = next
		return [state.ending && next === "0" ? "0" : "1", keys]
	}) as typeof redis.scan
	return {
		state,
		restore: () => {
			redis.scan = scan
		},
	}
}

for (const [operation, body] of [
	["reset", {}],
	["delete-namespace", {}],
	["delete", { prefix: "o" }],
	["delete", { filter: "HAS NOT FIELD kind" }],
] as const) {
	test(`${operation} ${JSON.stringify(body)} stops scanning at the deadline and frees its namespace`, async () => {
		const ns = `deadline-${operation}-${Object.keys(body)}`
		await result(`/upsert/${ns}`, { id: "one", vector: [1, 0, 0] })
		const { requestTimeout } = config
		const { state, restore } = scanForever()
		try {
			config.requestTimeout = 200
			expect((await post(`/${operation}/${ns}`, body)).status).toBe(504)
			config.requestTimeout = requestTimeout
			const calls = state.calls
			expect(calls).toBeGreaterThan(1)
			await Bun.sleep(100)
			expect(state.calls).toBe(calls)
			await result(`/upsert/${ns}`, { id: "after", vector: [1, 0, 0] })
			expect(await getClient().exists(`v:${ns}:after`)).toBe(true)
		} finally {
			config.requestTimeout = requestTimeout
			restore()
		}
	})
}

test("without a request timeout, an endless deletion blocks writes to its own namespace only", async () => {
	const ns = "no-deadline"
	await result(`/upsert/${ns}`, { id: "one", vector: [1, 0, 0] })
	const { requestTimeout } = config
	const { state, restore } = scanForever()
	config.requestTimeout = 0
	let written = false
	try {
		const deletion = post(`/reset/${ns}`)
		await eventually(async () => expect(state.calls).toBeGreaterThan(1))
		const write = post(`/upsert/${ns}`, { id: "after", vector: [1, 0, 0] }).then((res) => {
			written = true
			return res
		})
		await result(`/upsert/${ns}-other`, { id: "one", vector: [1, 0, 0] })
		const calls = state.calls
		await Bun.sleep(100)
		expect(state.calls).toBeGreaterThan(calls)
		expect(written).toBe(false)
		state.ending = true
		expect((await deletion).status).toBe(200)
		expect((await write).status).toBe(200)
	} finally {
		state.ending = true
		config.requestTimeout = requestTimeout
		restore()
	}
})
