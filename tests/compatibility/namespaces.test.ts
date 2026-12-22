import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { awaitIndexed, createIndex, randomID, randomVector } from "./setup"

const index = createIndex()

describe("SDK: namespaces", () => {
	beforeAll(() => index.reset({ all: true }))
	afterAll(() => index.reset({ all: true }))

	test("should isolate namespaces — upsert and query", async () => {
		const nsA = index.namespace("ns-a")
		const nsB = index.namespace("ns-b")
		const vecA = randomVector()
		const vecB = randomVector()

		await nsA.upsert({ id: "iso-1", vector: vecA })
		await nsB.upsert({ id: "iso-2", vector: vecB })
		await awaitIndexed(1, "ns-a")
		await awaitIndexed(1, "ns-b")

		const resultsA = await nsA.query({ vector: vecA, topK: 10 })
		expect(resultsA.map((r) => r.id)).toContain("iso-1")
		expect(resultsA.map((r) => r.id)).not.toContain("iso-2")

		const resultsB = await nsB.query({ vector: vecB, topK: 10 })
		expect(resultsB.map((r) => r.id)).toContain("iso-2")
		expect(resultsB.map((r) => r.id)).not.toContain("iso-1")

		await nsA.reset()
		await nsB.reset()
	})

	test("should update in namespace", async () => {
		const ns = index.namespace("ns-update")
		const id = randomID()
		await ns.upsert({ id, vector: randomVector(), metadata: { v: 1 } })
		await ns.update({ id, metadata: { v: 2 } })
		const [fetched] = await ns.fetch([id], { includeMetadata: true })
		expect(fetched?.metadata).toEqual({ v: 2 })
		await ns.reset()
	})

	test("addresses namespaces containing spaces, Unicode and a URL fragment character", async () => {
		const name = "release notes #été"
		const ns = index.namespace(name)
		const id = randomID()
		await ns.upsert({ id, vector: randomVector() })
		expect(await index.listNamespaces()).toContain(name)
		expect((await ns.fetch([id]))[0]?.id).toBe(id)
		expect(await index.fetch([id])).toEqual([null])
		await index.deleteNamespace(name)
		expect(await index.listNamespaces()).not.toContain(name)
	})

	test("includes a namespace named __proto__ in index info", async () => {
		await index.namespace("__proto__").upsert({ id: randomID(), vector: randomVector() })
		const info = await index.info()
		expect(Object.hasOwn(info.namespaces, "__proto__")).toBe(true)
		await index.deleteNamespace("__proto__")
	})

	test("should list namespaces", async () => {
		await index.upsert({ id: randomID(), vector: randomVector() })
		const ns = index.namespace("listed-ns")
		await ns.upsert({ id: randomID(), vector: randomVector() })

		const namespaces = await index.listNamespaces()
		expect(namespaces).toContain("")
		expect(namespaces).toContain("listed-ns")

		await ns.reset()
	})

	test("should delete namespace", async () => {
		const ns = index.namespace("to-delete")
		await ns.upsert({ id: randomID(), vector: randomVector() })
		await index.deleteNamespace("to-delete")

		const namespaces = await index.listNamespaces()
		expect(namespaces).not.toContain("to-delete")
	})

	test("should reset namespace without affecting others", async () => {
		const id1 = randomID()
		const id2 = randomID()
		await index.upsert({ id: id1, vector: randomVector() })
		const ns = index.namespace("ns-reset-iso")
		await ns.upsert({ id: id2, vector: randomVector() })

		await ns.reset()

		// Default namespace should still have its vector
		const [defaultVec] = await index.fetch([id1])
		expect(defaultVec).not.toBeNull()

		// Namespace should be empty
		const page = await ns.range({ cursor: "0", limit: 10 })
		expect(page.vectors.length).toBe(0)
	})
})
