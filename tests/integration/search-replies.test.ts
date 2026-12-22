import { afterAll, beforeAll, expect, test } from "bun:test"
import { api, awaitIndexed } from "./setup"

// Raw Redis Search replies and error texts that src/ depends on. Bun returns
// them untyped, so a backend upgrade can change them without failing the build.
const redis = new Bun.RedisClient(process.env.UPVECTOR_REDIS_URL ?? "redis://localhost:6379")
const ns = `replies-${crypto.randomUUID().slice(0, 8)}`
const idx = `idx:${ns}`
const absent = `${idx}-absent`
const vector = [1, 0, 0]
const raw = (command: string, ...args: (string | Buffer)[]) =>
	redis.send(command, args as string[]).catch((err: Error) => err.message)

beforeAll(async () => {
	await api("POST", `/upsert/${ns}`, { id: "a", vector, metadata: { n: 1 }, data: "text" })
	await awaitIndexed(1, ns)
})

afterAll(async () => {
	await api("DELETE", `/delete-namespace/${ns}`)
	redis.close()
})

test("Redis Search replies keep the shapes and error texts up-vector reads", async () => {
	const info = (await raw("FT.INFO", idx)) as Record<string, unknown>
	const search = await raw(
		"FT.SEARCH",
		idx,
		"*=>[KNN 1 @vec $BLOB AS _score]",
		...["PARAMS", "2", "BLOB", Buffer.from(new Float32Array(vector).buffer)],
		...["RETURN", "3", "_score", "metadata", "data", "DIALECT", "2"],
	)
	const vec = ["vec", "VECTOR", "HNSW", "6", "TYPE", "FLOAT32", "DIM", "3"]
	const errors = {
		missingInfo: await raw("FT.INFO", absent),
		missingSearch: await raw("FT.SEARCH", absent, "*"),
		missingDrop: await raw("FT.DROPINDEX", absent),
		duplicate: await raw("FT.CREATE", idx, "SCHEMA", ...vec, "DISTANCE_METRIC", "COSINE"),
	}

	// Printed so that the logs of two backends can be compared.
	const version = /redis_version:(\S+)/.exec(String(await raw("INFO", "server")))?.[1]
	const settings = await raw("CONFIG", "GET", "search-*")
	console.log(JSON.stringify({ version, info, search, errors, settings }))

	expect(Number(info.num_docs)).toBe(1)
	const [field] = info.attributes as Array<Record<string, unknown>>
	expect(Number(field.dim)).toBe(3)
	expect(field.distance_metric).toBe("COSINE")
	expect(search).toMatchObject({
		results: [
			{ id: `v:${ns}:a`, extra_attributes: { _score: "0", metadata: '{"n":1}', data: "text" } },
		],
	})
	const missing = /unknown index|no such index|index does not exist|index not found/i
	expect(errors.missingInfo).toMatch(missing)
	expect(errors.missingSearch).toMatch(missing)
	expect(errors.missingDrop).toMatch(missing)
	expect(errors.duplicate).toContain("Index already exists")
})
