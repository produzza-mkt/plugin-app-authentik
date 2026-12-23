import type { AuthentikConfig } from "./config";
import type { Person } from "./decide";

const PAGE_SIZE = 100;
const MAX_PAGES = 200;
const TIMEOUT_MS = 15_000;

const invalid = () => new Error("Authentik answered something that is not a user list");

/**
 * Everyone in Authentik, by `uid` (the `sub` of a provider in the default "hashed user ID" mode). The API has no filter
 * by `uid`, so the whole list is read. Throws unless every page came and the total matches: half a list would read as
 * people who left.
 */
export async function readDirectory(config: AuthentikConfig): Promise<Map<string, Person>> {
	const people = new Map<string, Person>();
	let page = 1;
	for (let read = 0; read < MAX_PAGES; read += 1) {
		const url = `${config.url}/api/v3/core/users/?ordering=username&page_size=${PAGE_SIZE}&page=${page}`;
		const response = await fetch(url, { headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!response.ok) throw new Error(`Authentik answered ${response.status} to the user list`);
		const body = (await response.json()) as { results?: unknown; pagination?: { next?: unknown; count?: unknown } } | null;
		const { next, count } = body?.pagination ?? {};
		if (!Array.isArray(body?.results) || typeof next !== "number" || typeof count !== "number") throw invalid();
		for (const user of body.results as Record<string, unknown>[]) {
			if (typeof user?.uid !== "string" || !user.uid || typeof user.is_active !== "boolean") throw invalid();
			const groups = Array.isArray(user.groups_obj) ? user.groups_obj.map((group: { name?: unknown } | null) => group?.name) : null;
			people.set(user.uid, { active: user.is_active, groups: groups?.every((name) => typeof name === "string") ? (groups as string[]) : null });
		}
		if (next === 0) {
			if (people.size !== count) throw new Error(`Authentik listed ${people.size} of ${count} users`);
			return people;
		}
		if (next <= page) throw invalid();
		page = next;
	}
	throw new Error(`Authentik has more than ${MAX_PAGES * PAGE_SIZE} users`);
}
