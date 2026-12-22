import { expect } from "bun:test"
import { eventually } from "../wait"

export const BASE_URL = process.env.UPVECTOR_TEST_URL ?? "http://localhost:8080"
const TOKEN = process.env.UPVECTOR_TOKEN ?? "test-token-123"

export const AUTH = { Authorization: `Bearer ${TOKEN}` }
export const HEADERS = { ...AUTH, "Content-Type": "application/json" }

export async function api(
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; data: unknown }> {
	const res = await fetch(`${BASE_URL}${path}`, {
		method,
		headers: HEADERS,
		body: body ? JSON.stringify(body) : undefined,
	})
	const data = await res.json()
	return { status: res.status, data }
}

/** Leave no vector and no listed namespace, whatever an earlier run left behind. */
export async function resetAll(): Promise<void> {
	await api("POST", "/reset?all=true")
	const { data } = await api("GET", "/list-namespaces")
	for (const ns of (data as { result: string[] }).result) {
		if (ns) await api("DELETE", `/delete-namespace/${encodeURIComponent(ns)}`)
	}
}

/** Wait until the index of a namespace holds exactly `count` vectors. */
export async function awaitIndexed(count: number, ns = ""): Promise<void> {
	await eventually(async () => {
		const { data } = await api("GET", "/info")
		const { namespaces } = (data as { result: { namespaces: Record<string, unknown> } }).result
		expect(namespaces[ns]).toMatchObject({ vectorCount: count })
	})
}
