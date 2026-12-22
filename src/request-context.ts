import { AsyncLocalStorage } from "node:async_hooks"
import { HTTPException } from "hono/http-exception"
import { redisGeneration } from "./redis-generation"

export const requestContext = new AsyncLocalStorage<{
	deadline: number
	expired: boolean
	generation?: number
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
				const request = requestContext.getStore()
				if (!request) return Reflect.apply(value, target, args)
				const send = (redis: T | null) => {
					assertRequestActive()
					// SCAN cursors and earlier checks belong to one Redis connection.
					// Only the first command can safely wait through a reconnect.
					const generation = redisGeneration()
					request.generation ??= generation
					if (request.generation !== generation || offline(redis)) {
						throw new HTTPException(503, { message: "Redis connection changed during request" })
					}
					return Reflect.apply(value, redis, args)
				}
				const redis = current()
				if (request.generation !== undefined || !offline(redis)) return send(redis)
				assertRequestActive()
				return (async () => {
					while (offline(current())) {
						await Bun.sleep(RECONNECT_POLL_MS)
						assertRequestActive()
					}
					return send(current())
				})()
			}
		},
	})
}
