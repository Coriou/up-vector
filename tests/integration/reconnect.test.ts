import { expect, test } from "bun:test"
import { createServer, type Socket } from "node:net"
import { Hono } from "hono"
import { config } from "../../src/config"
import { startRedisWatchdog } from "../../src/index"
import { errorHandler } from "../../src/middleware/error-handler"
import { timeoutMiddleware } from "../../src/middleware/timeout"
import { closeRedis, getClient, initRedis } from "../../src/redis"
import { requestContext } from "../../src/request-context"

function redisStandIn() {
	const sockets = new Set<Socket>()
	const stalled = Promise.withResolvers<void>()
	const replaced = Promise.withResolvers<void>()
	const recovered = Promise.withResolvers<void>()
	const writes: { key: string; at: number }[] = []
	let offline = false
	let handshakes = 0
	const server = createServer((socket) => {
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
		socket.on("error", () => {}) // The watchdog may close a stalled connection.
		let pending = ""
		socket.on("data", (chunk) => {
			pending += chunk.toString()
			// RESP arrays of ASCII bulk strings without embedded line breaks.
			while (pending) {
				const lines = pending.split("\r\n")
				if (lines.length < 2) return
				const count = Number(lines[0].slice(1))
				if (lines.length < 2 * count + 2) return
				const [command, ...args] = lines.slice(2, 2 * count + 1).filter((_, i) => i % 2 === 0)
				pending = lines.slice(2 * count + 1).join("\r\n")
				switch (command.toUpperCase()) {
					case "HELLO":
						if (offline) {
							if (++handshakes === 1) stalled.resolve()
							else replaced.resolve()
							recovered.promise.then(() => {
								if (!socket.destroyed) socket.write("%1\r\n+proto\r\n:3\r\n")
							})
						} else socket.write("%1\r\n+proto\r\n:3\r\n")
						break
					case "PING":
						socket.write("+PONG\r\n")
						break
					case "EVAL":
						writes.push({ key: args[2], at: Date.now() })
						socket.write("+OK\r\n")
						break
					default:
						socket.write("-ERR unexpected command\r\n")
				}
			}
		})
	})
	function disconnect() {
		for (const socket of sockets) socket.destroy()
	}
	return {
		writes,
		async listen() {
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			const address = server.address()
			if (!address || typeof address === "string") throw new Error("No TCP port")
			return `redis://:test@127.0.0.1:${address.port}`
		},
		drop() {
			offline = true
			disconnect()
			return stalled.promise
		},
		replacement: replaced.promise,
		recover() {
			offline = false
			recovered.resolve()
		},
		close() {
			disconnect()
			server.close()
		},
	}
}

/** Cut Redis, start the watchdog, then drive requests through the real guard and deadline. */
async function duringCut(
	threshold: number,
	requestTimeout: number,
	run: (cut: {
		redis: ReturnType<typeof redisStandIn>
		handlers: Promise<unknown>[]
		post: (key: string) => Promise<{ status: number; at: number }>
	}) => Promise<void>,
) {
	const saved = { ...config }
	const redis = redisStandIn()
	let watchdog: Timer | undefined
	try {
		config.redisUrl = await redis.listen()
		config.requestTimeout = requestTimeout
		config.redisReinitAfterMs = threshold
		await initRedis()
		await redis.drop()
		expect(getClient().connected).toBe(false)
		watchdog = startRedisWatchdog()

		// Observe every handler, even if the HTTP race ends first.
		const handlers: Promise<unknown>[] = []
		const app = new Hono()
			.onError(errorHandler)
			.use("*", timeoutMiddleware)
			.post("/:key", async (c) => {
				const key = c.req.param("key")
				const write = () =>
					getClient().send("EVAL", ["return redis.call('SET', KEYS[1], 1)", "1", key])
				const command = key === "control" ? requestContext.exit(write) : write()
				handlers.push(command)
				await command
				return c.text("OK")
			})
		await run({
			redis,
			handlers,
			async post(key) {
				const response = await app.request(`/${key}`, { method: "POST" })
				return { status: response.status, at: Date.now() }
			},
		})
	} finally {
		clearInterval(watchdog)
		redis.recover()
		Object.assign(config, saved)
		await closeRedis()
		redis.close()
	}
}

test.each([0, 20])("nothing runs after the deadline, watchdog threshold %i ms", (threshold) =>
	duringCut(threshold, 100, async ({ redis, handlers, post }) => {
		const original = getClient()
		// Compare the native queue (outside request tracking) with the request path
		// on the same connection. Even if the watchdog closes the first client
		// early, hold HELLO past expiry.
		const [control, request] = await Promise.all([
			post("control"),
			post("request"),
			Bun.sleep(config.requestTimeout + 1),
		])
		if (threshold) await redis.replacement
		expect(getClient() !== original).toBe(threshold > 0)
		redis.recover()
		await Promise.allSettled(handlers)
		expect(await getClient().ping()).toBe("PONG")
		expect((await post("fresh")).status).toBe(200)
		console.log(
			JSON.stringify({ bun: Bun.version, threshold, control, request, writes: redis.writes }),
		)
		expect(request.status).toBe(504)
		expect(redis.writes.filter((w) => w.key !== "control").map((w) => w.key)).toEqual(["fresh"])
	}),
)

test.each([0, 20])("a short cut goes unnoticed, watchdog threshold %i ms", (threshold) =>
	duringCut(threshold, 5000, async ({ redis, post }) => {
		const pending = post("short-cut")
		await Bun.sleep(100)
		// The request must also survive the watchdog replacing its client.
		if (threshold) await redis.replacement
		expect(redis.writes).toEqual([])
		redis.recover()
		expect((await pending).status).toBe(200)
		expect(redis.writes.map((w) => w.key)).toEqual(["short-cut"])
	}),
)
