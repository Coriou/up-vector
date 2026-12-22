import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { config } from "../../src/config"
import { formatMetrics } from "../../src/metrics"
import { app } from "../../src/server"

// These run the assembled app, because wildcard matching and middleware order
// belong to the router: a Hono upgrade can change them without a type error.
const original = { requestTimeout: config.requestTimeout, metricsEnabled: config.metricsEnabled }
const AUTH = { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" }
const PUBLIC = new Set(["/", "/health", "/metrics"])

afterEach(() => {
	Object.assign(config, original)
})

// Absolute URLs keep empty segments that app.request() would merge away.
const send = (path: string, init?: RequestInit) =>
	app.fetch(new Request(`http://localhost${path}`, init))

async function capture(stream: "stdout" | "stderr", run: () => Promise<unknown>) {
	const lines: string[] = []
	const spy = spyOn(process[stream], "write").mockImplementation((chunk) => {
		lines.push(String(chunk))
		return true
	})
	try {
		await run()
	} finally {
		spy.mockRestore()
	}
	return lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
}

describe("wildcard authentication", () => {
	const protectedRoutes = app.routes
		.filter((route) => route.method !== "ALL" && !PUBLIC.has(route.path))
		.map((route) => ({ method: route.method, path: route.path.replace(/\/:\w+\??/g, "/ns") }))

	test("covers every registered business route", async () => {
		expect(protectedRoutes.length).toBeGreaterThan(20)
		for (const { method, path } of protectedRoutes) {
			const res = await send(path, { method })
			expect({ method, path, status: res.status }).toEqual({ method, path, status: 401 })
			expect(await res.json()).toEqual({ error: "Unauthorized", status: 401 })
		}
	})

	test.each([
		"//",
		"//upsert",
		"//health",
		"/upsert/",
		"/upsert//ns",
		"/upsert/a/b",
		"/%2Fupsert",
		"/health/",
		"/health/extra",
		"/unknown",
	])("covers the unusual path %s", async (path) => {
		expect((await send(path)).status).toBe(401)
		expect((await send(path, { method: "POST" })).status).toBe(401)
	})

	test("covers HEAD requests answered by GET handlers", async () => {
		expect((await send("/info", { method: "HEAD" })).status).toBe(401)
	})

	test("runs before the body is read", async () => {
		const body = new Uint8Array(config.maxBodySize + 1)
		expect((await send("/upsert", { method: "POST", body })).status).toBe(401)
	})
})

test("rejects an oversized body sent without Content-Length", async () => {
	const chunk = new Uint8Array(1024 * 1024)
	let sent = 0
	const body = new ReadableStream({
		pull(controller) {
			if (sent > config.maxBodySize) return controller.close()
			sent += chunk.length
			controller.enqueue(chunk)
		},
	})
	const res = await send("/upsert", { method: "POST", headers: AUTH, body })
	expect(res.status).toBe(413)
	expect(await res.json()).toEqual({ error: "Request body too large", status: 413 })
})

test("times out a stalled business request, keeping its headers and log path", async () => {
	config.requestTimeout = 25
	let stalled: ReadableStreamDefaultController | undefined
	const body = new ReadableStream({
		start(controller) {
			stalled = controller
		},
	})
	let res: Response | undefined
	const logs = await capture("stderr", async () => {
		res = await send("/upsert/slow", {
			method: "POST",
			headers: { ...AUTH, "Content-Length": "10", "X-Request-ID": "trace-1" },
			body,
		})
		stalled?.close()
		await Bun.sleep(5)
	})
	expect(res?.status).toBe(504)
	expect(await res?.json()).toEqual({ error: "Request Timeout", status: 504 })
	expect(res?.headers.get("X-Request-ID")).toBe("trace-1")
	expect(res?.headers.get("Cache-Control")).toBe("no-store")
	const timeout = logs.find((line) => line.msg === "request timeout")
	expect(timeout).toMatchObject({ method: "POST", path: "/upsert/slow" })
})

test("request logs keep the path and metrics keep the route", async () => {
	config.metricsEnabled = true
	const logs = await capture("stdout", async () => send("/query/customer-1", { method: "POST" }))
	expect(logs.find((line) => line.msg === "request")).toMatchObject({
		method: "POST",
		path: "/query/customer-1",
		status: 401,
	})
	expect(formatMetrics()).toContain(
		'http_requests_total{method="POST",status="401",route="/query"} 1',
	)
})
