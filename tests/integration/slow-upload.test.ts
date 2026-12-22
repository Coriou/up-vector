import { expect, test } from "bun:test"
import { connect } from "node:net"
import { config } from "../../src/config"
import { app } from "../../src/server"
import { eventually } from "../wait"

test("a chunked upload that never ends is answered and dropped at the deadline", async () => {
	const saved = config.requestTimeout
	config.requestTimeout = 200
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch: app.fetch })
	const socket = connect(server.port as number, "127.0.0.1")
	let reply = ""
	let closed = false
	socket.on("data", (chunk) => {
		reply += chunk.toString()
	})
	socket.on("error", () => {}) // Writing to a dropped connection.
	socket.on("close", () => {
		closed = true
	})
	socket.write(
		`POST /upsert HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${config.token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n[\r\n`,
	)
	// Keep sending, so that no idle timeout can end the upload instead.
	const drip = setInterval(() => socket.write("1\r\n \r\n"), 25)
	try {
		await eventually(async () => expect(reply).toContain("HTTP/1.1 504"))
		// While the connection lives, the server keeps buffering what arrives.
		await eventually(async () => expect(closed).toBe(true))
	} finally {
		clearInterval(drip)
		socket.destroy()
		await server.stop(true)
		config.requestTimeout = saved
	}
})
