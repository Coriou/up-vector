import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test"
import { config } from "../../src/config"
import { getEmbeddingProvider } from "../../src/embedding"
import { log } from "../../src/logger"
import { HEADERS, resetAll } from "./setup"

// Interpose only at the Redis command boundary. Keep the real client, request
// deadline guard, cache, HTTP handlers and datastore on both sides of each stop.
const real = { ...(await import("../../src/redis")) }
type Command = { name: string; args: string[]; run: () => Promise<unknown> }
let intercept: ((cmd: Command) => Promise<unknown>) | undefined
mock.module("../../src/redis", () => ({
	...real,
	getClient: () =>
		new Proxy(real.getClient(), {
			get(client, prop) {
				const method = Reflect.get(client, prop)
				if (!intercept || typeof method !== "function") return method
				return (...args: string[]) => {
					const run = () => Reflect.apply(method, client, args) as Promise<unknown>
					if (!intercept) return run()
					if (prop === "send")
						return intercept({ name: args[0], args: args[1] as unknown as string[], run })
					return intercept({ name: String(prop).toUpperCase(), args, run })
				}
			},
		}),
}))
const { app } = await import("../../src/server")
const { changeNamespaces } = await import("../../src/namespace-gate")
const { warnPendingRenames } = await import("../../src/translate/keys")
const { dropIndex, loadDimension } = await import("../../src/translate/index")
const a = "resume-source"
const b = "resume-target"
const c = "resume-other"
const vector = [1, 0, 0]
const ids = ["one", "two:2", "three"]
const originalTimeout = config.requestTimeout
const originalDimension = config.dimension

beforeAll(async () => {
	await resetAll()
	await real.initRedis()
})
afterEach(async () => {
	intercept = undefined
	config.requestTimeout = originalTimeout
	config.dimension = originalDimension
	await real.getClient().hdel("_upvector_renames", a, b, c)
	for (const ns of [a, b, c]) await post(`/delete-namespace/${ns}`)
})
afterAll(async () => {
	await real.closeRedis()
	mock.module("../../src/redis", () => real)
})

async function post(path: string, body: unknown = {}) {
	return app.request(path, { method: "POST", headers: HEADERS, body: JSON.stringify(body) })
}

async function result<T = unknown>(path: string, body?: unknown) {
	const res = await post(path, body)
	expect(res.status).toBe(200)
	return ((await res.json()) as { result: T }).result
}

async function seed(ns = a, names = ids) {
	await result(
		`/upsert/${ns}`,
		names.map((id) => ({ id, vector })),
	)
}

function rename(deleteExisting = true, namespace = a, newNamespace = b) {
	return post("/rename-namespace", { namespace, newNamespace, deleteExisting })
}

function movingKey({ name, args }: Command) {
	if (name === "RENAME") return args[0]
	if (name === "EVAL" && args[0].includes("RENAME")) return args[2]
}

// Simulate loss of a successful reply, including the last move before the
// source registry entry is removed. Which id SCAN returns first is immaterial.
async function interrupt(after: number, replace = true) {
	let moved = 0
	intercept = async (cmd) => {
		const reply = await cmd.run()
		if (movingKey(cmd) && ++moved === after) throw new Error("lost move reply")
		return reply
	}
	expect((await rename(replace)).status).toBe(500)
	intercept = undefined
	expect(moved).toBe(after)
}

async function verify(ns: string, expected: string[]) {
	const rows = await result(`/fetch/${ns}`, { ids: expected, includeVectors: true })
	expect(rows).toEqual(expected.map((id) => ({ id, vector })))
	expect(await result("/list-namespaces")).toContain(ns)
	expect(await real.getClient().send("FT.INFO", [`idx:${ns}`])).toBeDefined()
	// FT.CREATE indexes existing hashes in the background.
	const end = Date.now() + 2000
	let found: string[]
	do {
		const matches = await result<{ id: string }[]>(`/query/${ns}`, { vector, topK: 10 })
		found = matches.map((row) => row.id).sort()
		if (found.length >= expected.length) break
	} while (Date.now() < end)
	expect(found).toEqual([...expected].sort())
}

async function resume(replace = true) {
	const res = await rename(replace)
	expect(res.status).toBe(200)
	expect(await res.json()).toEqual({ result: { renamed: true } })
	expect(await result("/list-namespaces")).not.toContain(a)
	await verify(b, ids)
}

for (const [count, replace] of [
	[1, true],
	[3, true],
	[1, false],
] as const) {
	test(`retry with ${count} moved, deleteExisting=${replace}, with cold caches`, async () => {
		await seed()
		if (replace) await seed(b, ["obsolete"])
		await interrupt(count, replace)
		await real.closeRedis()
		await real.initRedis()
		await resume(replace)
	})
}

test("retry finishes clearing an old target before moving any source key", async () => {
	await seed()
	await seed(b, ["obsolete", "old"])
	intercept = async ({ name, args, run }) => {
		if (name === "DEL" && args[0].startsWith(`v:${b}:`)) {
			await real.getClient().del(args[0])
			throw new Error("stopped during target cleanup")
		}
		return run()
	}
	expect((await rename()).status).toBe(500)
	intercept = undefined
	const blocked = await post(`/upsert/${b}`, { id: "new", vector })
	expect(blocked.status).toBe(400)
	expect(await blocked.json()).toMatchObject({
		error: expect.stringContaining(
			JSON.stringify({ namespace: a, newNamespace: b, deleteExisting: true }),
		),
	})
	expect(await (await rename(false)).json()).toEqual({ result: { renamed: false } })
	await resume()
	expect(await result(`/fetch/${b}`, { ids: ["obsolete", "old"] })).toEqual([null, null])
})

test("unfinished moves warn on interruption and startup and identify the retry on both names", async () => {
	await seed()
	const body = { namespace: a, newNamespace: b, deleteExisting: false }
	const warn = spyOn(log, "warn")
	try {
		await interrupt(1, false)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("rename interrupted"), body)
		await warnPendingRenames()
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("at startup"), {
			reservedNames: 2,
			registry: "_upvector_renames",
		})
		for (const ns of [a, b]) {
			expect(await result(`/query/${ns}`, { vector })).toEqual([])
			const blocked = await post(`/reset/${ns}`)
			expect(blocked.status).toBe(400)
			expect(await blocked.json()).toEqual({
				error: expect.stringContaining(`POST /rename-namespace with ${JSON.stringify(body)}`),
				status: 400,
			})
		}
		warn.mockClear()
		await resume(false)
		await warnPendingRenames()
		expect(warn).not.toHaveBeenCalled()
	} finally {
		warn.mockRestore()
	}
})

test("retry recovers a move whose Redis reply arrived after HTTP 504", async () => {
	await seed()
	const release = Promise.withResolvers<void>()
	let moved = 0
	intercept = async (cmd) => {
		const reply = await cmd.run()
		if (movingKey(cmd)) {
			moved++
			await release.promise
		}
		return reply
	}
	config.requestTimeout = 250
	try {
		expect((await rename()).status).toBe(504)
		expect(moved).toBe(1)
	} finally {
		config.requestTimeout = originalTimeout
		intercept = undefined
		release.resolve()
	}
	await resume()
})

test("a key deleted between enumeration and its move does not split a rename", async () => {
	await seed()
	const missing = `v:${a}:one`
	intercept = async (cmd) => {
		if (movingKey(cmd) === missing) await real.getClient().del(missing)
		return cmd.run()
	}
	const res = await rename()
	expect(res.status).toBe(200)
	expect(await res.json()).toEqual({ result: { renamed: true } })
	await verify(b, ids.slice(1))
})

test("retry after target index creation fails still indexes the whole target", async () => {
	await seed()
	intercept = async ({ name, args, run }) => {
		if (name === "FT.CREATE" && args[0] === `idx:${b}`) throw new Error("index unavailable")
		return run()
	}
	expect((await rename()).status).toBe(500)
	intercept = undefined
	await resume()
})

test("pending moves protect both names against new writes and conflicting renames", async () => {
	await seed()
	await seed(c, ["other"])
	await interrupt(1)
	for (const ns of [a, b]) {
		expect((await post(`/upsert/${ns}`, { id: "two:2", vector: [0, 1, 0] })).status).toBe(400)
		expect((await post(`/update/${ns}`, { id: "one", data: "changed" })).status).toBe(400)
		expect((await post(`/delete/${ns}`, { ids })).status).toBe(400)
		expect((await post(`/reset/${ns}`)).status).toBe(400)
		expect((await post(`/delete-namespace/${ns}`)).status).toBe(400)
	}
	for (const [from, to] of [
		[a, c],
		[c, b],
		[b, a],
	]) {
		expect(await (await rename(true, from, to)).json()).toEqual({ result: { renamed: false } })
	}
	await resume()
	await verify(c, ["other"])
	await seed(a, ["new"])
	await seed(b, ["new"])
})

test("a configured dimension still permits renaming to a fresh name without replacement", async () => {
	config.dimension = 3
	await seed()
	await resume(false)
})

test("a lost final reply with a configured dimension cannot trigger fresh cleanup", async () => {
	config.dimension = 3
	await seed()
	intercept = async ({ name, run }) => {
		const reply = await run()
		if (name === "HDEL") throw new Error("lost final reply")
		return reply
	}
	expect((await rename()).status).toBe(500)
	intercept = undefined
	expect(await (await rename()).json()).toEqual({ result: { renamed: false } })
	await verify(b, ids)
})

test("a rename stops if Redis reconnects between scan pages and can then be resumed", async () => {
	await seed()
	await seed(b, ["old"])
	let replaced = false
	intercept = async ({ name, args, run }) => {
		if (name !== "SCAN" || args[2] !== `v:${a}:*`) return run()
		if (replaced) return ["0", []]
		replaced = true
		await real.closeRedis()
		await real.initRedis()
		return ["17", [`v:${a}:one`]]
	}
	const response = await rename()
	intercept = undefined
	expect(replaced).toBe(true)
	expect(response.status).toBe(503)
	await verify(a, ids)
	await verify(b, ["old"])
	await resume()
})

test("reset all needs a complete list of indexes before making changes", async () => {
	await seed()
	await real.getClient().srem("_ns_registry", a)
	intercept = async ({ name, run }) => {
		if (name === "FT._LIST") throw new Error("could not list indexes")
		return run()
	}
	expect((await post("/reset?all=true")).status).toBe(500)
	intercept = undefined
	expect(await real.getClient().exists(`v:${a}:one`)).toBe(true)
	await result("/reset?all=true")
	expect(await real.getClient().exists(`v:${a}:one`)).toBe(false)
})

test("an embedded row keeps its mode even if the write reply is lost", async () => {
	intercept = async ({ name, run }) => {
		const reply = await run()
		if (name === "EVAL") throw new Error("lost write reply")
		return reply
	}
	expect((await post(`/upsert-data/${a}`, { id: "text", data: "example" })).status).toBe(500)
	intercept = undefined
	const redis = real.getClient()
	expect(await redis.exists(`v:${a}:text`)).toBe(true)
	expect(await redis.sismember("_ns_registry", a)).toBe(true)
	expect(await redis.sismember("_embedding_ns_registry", a)).toBe(true)
})

test("retry preserves embedding mode even after the source mark is gone", async () => {
	await result(`/upsert-data/${a}`, { id: "text", data: "example" })
	intercept = async ({ name, args, run }) => {
		const reply = await run()
		if (name === "SREM" && args[0] === "_embedding_ns_registry" && args[1] === a)
			throw new Error("lost registry reply")
		return reply
	}
	expect((await rename()).status).toBe(500)
	intercept = undefined
	expect(await (await rename()).json()).toEqual({ result: { renamed: true } })
	expect(await real.getClient().sismember("_embedding_ns_registry", b)).toBe(true)
	expect(await real.getClient().sismember("_embedding_ns_registry", a)).toBe(false)
})

test("reset all clears even an unlisted, unindexed half and releases both names", async () => {
	await resetAll()
	await seed()
	await interrupt(1)
	await result("/reset?all=true")
	for (const ns of [a, b]) {
		expect(await result(`/fetch/${ns}`, { ids })).toEqual([null, null, null])
		await result(`/upsert/${ns}`, { id: "new", vector: [0, 1] })
	}
})

function hold(match: (cmd: Command) => boolean) {
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	intercept = async (cmd) => {
		if (match(cmd)) {
			entered.resolve()
			await release.promise
		}
		return cmd.run()
	}
	return { entered: entered.promise, release: release.resolve }
}

test("a duplicate namespace in an exclusive request cannot wait on itself", async () => {
	await expect(changeNamespaces([a, a], async () => "done")).resolves.toBe("done")
})

test("opposite renames and a late write finish in arrival order", async () => {
	await seed()
	await seed(b, ["other"])
	const gate = hold((cmd) => !!movingKey(cmd))
	const first = rename(true, a, b)
	await gate.entered
	const second = rename(true, b, a)
	const write = post(`/upsert/${a}`, { id: "late", vector })
	try {
		await result("/list-namespaces")
	} finally {
		gate.release()
	}
	for (const response of await Promise.all([first, second])) {
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ result: { renamed: true } })
	}
	expect((await write).status).toBe(200)
	await verify(a, [...ids, "late"])
	expect(await result("/list-namespaces")).not.toContain(b)
})

test("a command sent to a closed Redis client settles within two seconds", async () => {
	const old = real.getClient()
	await real.closeRedis()
	let timer: Timer | undefined
	try {
		const command = Promise.resolve()
			.then(() => old.get("resume-closed-client"))
			.then(
				() => "resolved",
				() => "rejected",
			)
		const state = await Promise.race([
			command,
			new Promise<string>((resolve) => {
				timer = setTimeout(() => resolve("pending"), 2000)
			}),
		])
		console.info("Command on closed Redis client", state)
		expect(state).not.toBe("pending")
	} finally {
		clearTimeout(timer)
		await real.initRedis()
	}
})

test("writes to both names wait for a live rename while other namespaces progress", async () => {
	await seed()
	const gate = hold((cmd) => !!movingKey(cmd))
	const moving = rename()
	await gate.entered
	const source = post(`/upsert/${a}`, { id: "fresh", vector })
	const target = post(`/upsert/${b}`, { id: "one", vector: [0, 1, 0] })
	try {
		await seed(c)
	} finally {
		gate.release()
	}
	expect(await (await moving).json()).toEqual({ result: { renamed: true } })
	expect((await source).status).toBe(200)
	expect((await target).status).toBe(200)
	await verify(a, ["fresh"])
	expect(await result(`/fetch/${b}`, { ids: ["one"], includeVectors: true })).toEqual([
		{ id: "one", vector: [0, 1, 0] },
	])
})

test("reset all waits for the embedding mark and excludes new namespaces", async () => {
	await resetAll()
	const gate = hold(({ name, args }) => name === "EVAL" && args.includes("_embedding_ns_registry"))
	const write = post(`/upsert-data/${a}`, { id: "text", data: "example" })
	await gate.entered
	const reset = post("/reset?all=true")
	try {
		// Let reset enter with its normal deadline before shortening the next one.
		await result("/list-namespaces")
		config.requestTimeout = 100
		expect((await post(`/upsert/${c}`, { id: "late", vector })).status).toBe(504)
	} finally {
		config.requestTimeout = originalTimeout
		gate.release()
	}
	expect((await write).status).toBe(200)
	expect((await reset).status).toBe(200)
	expect(await real.getClient().sismember("_embedding_ns_registry", a)).toBe(false)
	await seed(c, ["live"])
	await verify(c, ["live"])
})

test("an update discards a pending embedding after reset switches the same ID to dense mode", async () => {
	const id = "shared"
	await result(`/upsert-data/${a}`, { id, data: "original" })
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const embed = spyOn(getEmbeddingProvider(), "embedMany").mockImplementation(async () => {
		entered.resolve()
		await release.promise
		return [[1, 0, 0, 0, 0, 0, 0, 0]]
	})
	const dense = [0, 1, 0, 0, 0, 0, 0, 0]
	const update = post(`/update/${a}`, { id, data: "changed" })
	try {
		await entered.promise
		await result(`/reset/${a}`)
		await result(`/upsert/${a}`, { id, vector: dense })
	} finally {
		release.resolve()
		embed.mockRestore()
	}
	expect((await update).status).toBe(200)
	expect(
		await result(`/fetch/${a}`, { ids: [id], includeVectors: true, includeData: true }),
	).toEqual([{ id, vector: dense, data: "changed" }])
})

test("an upsert during namespace deletion stays listed and searchable", async () => {
	await seed()
	const gate = hold(
		({ name, args }) => name === "SREM" && args[0] === "_ns_registry" && args[1] === a,
	)
	const deletion = post(`/delete-namespace/${a}`)
	await gate.entered
	const write = seed(a, ["new"])
	// A later upsert on an independent cold namespace can run to completion.
	try {
		await seed(c)
	} finally {
		gate.release()
	}
	expect((await deletion).status).toBe(200)
	await write
	await verify(a, ["new"])
})

test("reset during an upsert cannot strand the new hash without its index", async () => {
	await seed()
	await seed(c)
	const gate = hold(({ name, args }) => name === "EVAL" && args[2] === `v:${a}:new`)
	const write = seed(a, ["new"])
	await gate.entered
	const reset = post(`/reset/${a}`)
	try {
		await result(`/reset/${c}`)
	} finally {
		gate.release()
	}
	await write
	expect((await reset).status).toBe(200)
	expect(await real.getClient().exists(`v:${a}:new`)).toBe(false)
})

test("a timed-out deletion releases its namespace and expired waiters never write", async () => {
	await seed()
	config.requestTimeout = 100
	const gate = hold(({ name }) => name === "FT.DROPINDEX")
	const removal = post(`/delete-namespace/${a}`)
	await gate.entered
	try {
		const waiter = post(`/upsert/${a}`, { id: "expired", vector })
		expect((await removal).status).toBe(504)
		expect((await waiter).status).toBe(504)
	} finally {
		gate.release()
		config.requestTimeout = 1000
	}
	await seed(a, ["live"])
	expect(await real.getClient().exists(`v:${a}:expired`)).toBe(false)
})

test("a same-tick FT.INFO reply cannot restore a dropped index to the cache", async () => {
	await seed()
	await real.closeRedis()
	await real.initRedis()
	const info = Promise.withResolvers<unknown>()
	const dropped = Promise.withResolvers<unknown>()
	intercept = async ({ name, run }) => {
		const reply = await run()
		if (name === "FT.INFO") {
			info.resolve(reply)
			await dropped.promise
		}
		if (name === "FT.DROPINDEX") dropped.resolve(reply)
		return reply
	}
	const lookup = loadDimension(a)
	await info.promise
	await Promise.all([lookup, dropIndex(a)])
	intercept = undefined
	await seed(a, ["new"])
	await verify(a, [...ids, "new"])
})
