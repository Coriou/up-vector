import { describe, expect, mock, test } from "bun:test"

type SendFn = (command: string, args: string[]) => Promise<unknown>
const searchArgs: string[][] = []
let send: SendFn = async () => ({ results: [] })

// executeQuery reaches Redis through ../redis's getClient(); stub it so the
// FT.SEARCH argument construction can be inspected. (deep audit 2026-09-06, F6)
mock.module("../../src/redis", () => ({
	getClient: () => ({
		send: (command: string, args: string[]) => {
			if (command === "FT.SEARCH") searchArgs.push(args)
			return send(command, args)
		},
	}),
	// Mirror the real module's remaining exports: other suites in the same
	// process statically bind isRedisHealthy et al.
	initRedis: async () => {},
	isRedisHealthy: async () => true,
	reinitRedis: async () => {},
	closeRedis: async () => {},
}))

// Dynamic import (not static): the module under test must bind the redis stub
// mock.module registered above — static hoisting would bind the real module.
const { candidateCounts, executeQuery } = await import("../../src/routes/query")

const resp3Search = {
	total_results: 1,
	results: [
		{
			id: "v:proj-test:vec-1",
			extra_attributes: { _score: "0.5" },
		},
	],
}

function ftInfo(): unknown {
	return { num_docs: 0, attributes: [{ dim: 3, distance_metric: "COSINE" }] }
}

function returnBlock(args: string[]): string[] {
	const idx = args.indexOf("RETURN")
	if (idx === -1) return []
	const count = Number(args[idx + 1])
	return args.slice(idx + 2, idx + 2 + count)
}

describe("FT.SEARCH field projection", () => {
	test("projects only _score when no fields are requested", async () => {
		send = async (command) => {
			if (command === "FT.INFO") return ftInfo()
			if (command === "FT.SEARCH") return resp3Search
			throw new Error(`unexpected command ${command}`)
		}

		await executeQuery("proj-test", {
			vector: [1, 2, 3],
			topK: 5,
			includeMetadata: false,
			includeVectors: false,
			includeData: false,
		})

		const args = searchArgs.at(-1)
		expect(args).toBeDefined()
		// NOCONTENT alone would drop the _score attribute the parser reads.
		expect(args?.includes("NOCONTENT")).toBe(false)
		expect(returnBlock(args ?? [])).toEqual(["_score"])
	})

	test("projects metadata for filtered queries without transferring vectors", async () => {
		send = async (command) => {
			if (command === "FT.INFO") return ftInfo()
			if (command === "FT.SEARCH") return resp3Search
			throw new Error(`unexpected command ${command}`)
		}

		await executeQuery("proj-test", {
			vector: [1, 2, 3],
			topK: 5,
			filter: "genre = 'drama'",
			includeMetadata: false,
			includeVectors: false,
			includeData: false,
		})

		const fields = returnBlock(searchArgs.at(-1) ?? [])
		expect(fields).toContain("_score")
		expect(fields).toContain("metadata")
		expect(fields).not.toContain("_vec")
		expect(fields).not.toContain("data")
	})

	test("projects every requested include* field", async () => {
		send = async (command) => {
			if (command === "FT.INFO") return ftInfo()
			if (command === "FT.SEARCH") return resp3Search
			throw new Error(`unexpected command ${command}`)
		}

		await executeQuery("proj-test", {
			vector: [1, 2, 3],
			topK: 5,
			includeMetadata: true,
			includeVectors: true,
			includeData: true,
		})

		const fields = returnBlock(searchArgs.at(-1) ?? [])
		expect(fields).toEqual(["_score", "metadata", "_vec", "data"])
	})
})

test("the filtering margin shrinks evenly to fit the read budget, never below topK", () => {
	const query = (topK: number, filter?: string, includeData = false) => ({
		vector: [1, 2, 3],
		topK,
		filter,
		includeMetadata: false,
		includeVectors: false,
		includeData,
	})
	const filter = "genre = 'drama'"
	expect(candidateCounts([query(5)])).toEqual([5])
	expect(candidateCounts([query(162, filter)])).toEqual([486])
	expect(candidateCounts([query(163, filter)])).toEqual([488])
	expect(candidateCounts([query(488, filter)])).toEqual([488])
	expect(candidateCounts([query(489, filter)])).toEqual([489])
	expect(candidateCounts(Array(10).fill(query(20, filter)))).toEqual(Array(10).fill(48))
	expect(candidateCounts([query(10, filter, true)])).toEqual([10])
	// An unfiltered neighbour keeps its topK and leaves the rest for margins.
	expect(candidateCounts([query(10, undefined, true), query(20, filter)])).toEqual([10, 51])
})

test("oversized projected query responses are rejected before FT.SEARCH", async () => {
	const { Hono } = await import("hono")
	const { queryRoutes } = await import("../../src/routes/query")
	const { errorHandler } = await import("../../src/middleware/error-handler")
	const { timeoutMiddleware } = await import("../../src/middleware/timeout")
	send = async (command) =>
		command === "FT.INFO"
			? { attributes: [{ dim: 16384, distance_metric: "COSINE" }] }
			: { results: [] }
	const app = new Hono().onError(errorHandler).use("*", timeoutMiddleware).route("/", queryRoutes)
	const before = searchArgs.length
	const response = await app.request("/query/large-projection", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ vector: Array(16384).fill(0.1), topK: 1000, includeVectors: true }),
	})
	expect(response.status).toBe(400)
	expect(searchArgs.length).toBe(before)
})
