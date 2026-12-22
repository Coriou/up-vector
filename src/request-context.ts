import { AsyncLocalStorage } from "node:async_hooks"
import { HTTPException } from "hono/http-exception"

export const requestContext = new AsyncLocalStorage<{
	deadline: number
	expired: boolean
	projectedReadBytes?: number
}>()

export function assertRequestActive(): void {
	const request = requestContext.getStore()
	if (request && (request.expired || Date.now() >= request.deadline)) {
		throw new HTTPException(504, { message: "Request Timeout" })
	}
}

const RECONNECT_POLL_MS = 25

/**
 * Guard at invocation, including handles acquired before an awaited command.
 *
 * Bun queues commands sent while it reconnects and runs them later, even after
 * the request timed out. A request therefore waits here instead, on whichever
 * client is current, and sends nothing once its deadline has passed. Background
 * work keeps Bun's queue.
 */
export function guardRedisCommands<T extends object>(
	client: T,
	current: () => T | null = () => client,
): T {
	return new Proxy(client, {
		get(target, property) {
			const value = Reflect.get(target, property, target)
			if (typeof value !== "function") return value
			const offline = (redis: T | null) =>
				!redis || ("connected" in redis && redis.connected === false)
			return (...args: unknown[]) => {
				assertRequestActive()
				if (!requestContext.getStore() || !offline(target)) {
					return Reflect.apply(value, target, args)
				}
				return (async () => {
					while (offline(current())) {
						await Bun.sleep(RECONNECT_POLL_MS)
						assertRequestActive()
					}
					// Nothing may be awaited between these checks and the send.
					return Reflect.apply(value, current(), args)
				})()
			}
		},
	})
}
