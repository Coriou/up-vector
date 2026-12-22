/** Retry a check until it passes; after five seconds, fail with its last error. */
export async function eventually<T>(check: () => Promise<T>): Promise<T> {
	const end = Date.now() + 5000
	for (;;) {
		try {
			return await check()
		} catch (err) {
			if (Date.now() >= end) throw err
		}
		await Bun.sleep(20)
	}
}
