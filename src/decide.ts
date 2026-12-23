export type Person = { active: boolean; /** Null when the answer carried no group list. */ groups: string[] | null };

export type LinkedAccount = {
	userId: string;
	subject: string;
	disabled: boolean;
	isPrimaryAdmin: boolean;
	/** The identity is only remembered from an issuer that is no longer the configured one. */
	oldIssuer: boolean;
	missingSince: Date | null;
	heldAt: Date | null;
	/** Set when this plugin suspended the account. */
	suspendedAt: Date | null;
};

export type SuspendReason = "inactive" | "outside_group" | "missing";
export type Decision = {
	suspend: { userId: string; reason: SuspendReason }[];
	restore: string[];
	/** Not in the list: remembered, since only a second round in a row suspends. */
	missing: string[];
	/** In the list again. */
	found: string[];
	/** Accounts that look gone but are left for an admin: the evidence may be ours to blame (see below). */
	held: string[];
	/** Held before and not any more. */
	released: string[];
	/** Marked as suspended by us, but enabled: an admin reactivated the account, or a round died halfway. */
	unmark: string[];
};

/** Two rounds can run seconds apart, right after a deploy: that is one observation, not two. */
export const MIN_ROUND_GAP_MS = 4 * 60_000;

/**
 * What to do with each linked account. `is_active: false` is Authentik's own word and suspends at once. Not being in the
 * list, or not in the required group, can also come from a token that sees little or a group name typed wrong, so it
 * suspends only when another linked person is seen as fine, and never when it would reach more than half of them.
 */
export function decide(linked: LinkedAccount[], people: Map<string, Person>, group: string | null, now: Date): Decision {
	const settled = (since: Date | null) => !!since && now.getTime() - since.getTime() >= MIN_ROUND_GAP_MS;
	const state = (account: LinkedAccount): SuspendReason | "fine" | "unknown" => {
		const person = people.get(account.subject);
		// Another Authentik may answer for the new issuer: not knowing someone from the old one says nothing.
		if (!person) return account.oldIssuer ? "unknown" : "missing";
		if (!person.active) return "inactive";
		if (!group) return "fine";
		if (!person.groups) return "unknown";
		return person.groups.includes(group) ? "fine" : "outside_group";
	};
	const all = linked.map((account) => ({ account, state: state(account) }));
	const enabled = all.filter(({ account }) => !account.disabled);
	const indirect = enabled.filter((item) => item.state === "missing" || item.state === "outside_group");
	const trusted = enabled.some((item) => item.state === "fine") && indirect.length * 2 <= enabled.length;

	const decision: Decision = { suspend: [], restore: [], missing: [], found: [], held: [], released: [], unmark: [] };
	for (const { account, state } of all) {
		const { userId } = account;
		if (state === "missing" && !account.missingSince) decision.missing.push(userId);
		if (state !== "missing" && account.missingSince) decision.found.push(userId);
		if (!account.disabled && settled(account.suspendedAt)) decision.unmark.push(userId);
		if (state === "fine" && account.disabled && account.suspendedAt) decision.restore.push(userId);
		const gone = state !== "fine" && state !== "unknown" && !account.disabled && !account.isPrimaryAdmin;
		const held = gone && state !== "inactive" && !trusted;
		if (held) decision.held.push(userId);
		else if (account.heldAt) decision.released.push(userId);
		if (gone && !held && (state !== "missing" || settled(account.missingSince))) decision.suspend.push({ userId, reason: state });
	}
	return decision;
}
