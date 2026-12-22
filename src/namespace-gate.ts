import { assertRequestActive } from "./request-context"
import { assertWritable } from "./translate/keys"

type Gate = { exclusive?: Promise<void>; shared: Set<Promise<void>> }
const gates = new Map<string | null, Gate>()

export function writeNamespace<T>(ns: string, work: () => Promise<T>) {
	return reserve([ns], false, work)
}

// A rename reserves both names. An empty list means reset-all.
export function changeNamespaces<T>(names: string[], work: () => Promise<T>) {
	return reserve([...new Set(names)], true, work)
}

async function reserve<T>(names: string[], exclusive: boolean, work: () => Promise<T>) {
	const done = Promise.withResolvers<void>()
	const wait = new Set<Promise<void>>()
	// Reserve every slot before the first await. All dependencies point to
	// earlier requests, even for opposite renames. A queued exclusive request
	// also blocks later writes, so a busy namespace cannot starve a reset.
	const slots = [null, ...names]
	for (const name of slots) {
		let gate = gates.get(name)
		if (!gate) {
			gate = { shared: new Set() }
			gates.set(name, gate)
		}
		if (gate.exclusive) wait.add(gate.exclusive)
		// Everyone shares the global slot except reset-all.
		if (name === null ? names.length === 0 : exclusive) {
			for (const writer of gate.shared) wait.add(writer)
			gate.shared.clear()
			gate.exclusive = done.promise
		} else {
			gate.shared.add(done.promise)
		}
	}

	try {
		if (wait.size) await Promise.all(wait)
		assertRequestActive()
		if (names.length === 1) await assertWritable(names[0])
		return await work()
	} finally {
		for (const name of slots) {
			const gate = gates.get(name)
			if (!gate) continue
			gate.shared.delete(done.promise)
			if (gate.exclusive === done.promise) gate.exclusive = undefined
			if (!gate.exclusive && !gate.shared.size) gates.delete(name)
		}
		done.resolve()
	}
}
