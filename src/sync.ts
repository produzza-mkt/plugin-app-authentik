import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLogs, sessions, userIdentities, users } from "@/db/schema";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { getAccountSeatError } from "@/lib/licenses/seats";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { readAuthentikConfig } from "./config";
import { decide, type LinkedAccount, type SuspendReason } from "./decide";
import { readDirectory } from "./directory";
import { authentikAccounts } from "./schema";

export const SUSPENDED = "auth.authentik_suspended";
export const RESTORED = "auth.authentik_restored";
export const HELD = "auth.authentik_held";

/** Any failure to read Authentik throws before anyone is judged: no answer never suspends anyone. */
export async function syncAccounts(env: CloudflareEnv, now: Date): Promise<void> {
	const config = readAuthentikConfig(env as unknown as Record<string, unknown>);
	const oidc = getOidcConfig(env);
	if (!config || !oidc) return;
	const accounts = await knownAccounts(env, oidc.issuer);
	if (!accounts.length) return;
	const decision = decide(accounts, await readDirectory(config), config.group, now);

	for (const userId of decision.missing) await remember(env, userId, { missingSince: now });
	for (const userId of decision.found) await remember(env, userId, { missingSince: null });
	for (const userId of decision.released) await remember(env, userId, { heldAt: null });
	for (const userId of decision.unmark) await remember(env, userId, { suspendedAt: null });
	for (const userId of decision.restore) await restore(env, userId);

	const left = Math.max(0, config.maxPerHour - (await suspendedSince(env, new Date(now.getTime() - 3_600_000))));
	for (const { userId, reason } of decision.suspend.slice(0, left)) await suspend(env, userId, reason, now);
	for (const userId of decision.held) await hold(env, userId, now);

	if (decision.suspend.length > left) console.warn(`Authentik: ${decision.suspend.length - left} account(s) wait for the hourly limit of ${config.maxPerHour} suspensions`);
	if (decision.held.length) console.warn(`Authentik: ${decision.held.length} account(s) not found or outside the required group were left alone, since too few people were found to trust the answer. Suspend them by hand if they left, or check the token's permission and AUTHENTIK_REQUIRED_GROUP`);
}

/** Every linked account, and every one that was linked before: its person may have unlinked it and kept a password. */
async function knownAccounts(env: CloudflareEnv, issuer: string): Promise<LinkedAccount[]> {
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB });
	const person = { userId: users.id, disabled: users.disabled, isPrimaryAdmin: users.isPrimaryAdmin };
	const linked = await db.select({ ...person, subject: userIdentities.subject }).from(userIdentities).innerJoin(users, eq(users.id, userIdentities.userId)).where(and(eq(userIdentities.issuer, issuer), isNull(users.deletedAt)));
	const { issuer: seenIssuer, subject, missingSince, heldAt, suspendedAt } = authentikAccounts;
	const known = await db.select({ ...person, issuer: seenIssuer, subject, missingSince, heldAt, suspendedAt }).from(authentikAccounts).innerJoin(users, eq(users.id, authentikAccounts.userId)).where(isNull(users.deletedAt));
	const byUser = new Map(known.map((row) => [row.userId, row]));
	const accounts: LinkedAccount[] = [];
	for (const account of linked) {
		const row = byUser.get(account.userId);
		byUser.delete(account.userId);
		const same = row?.issuer === issuer && row.subject === account.subject;
		// Another identity starts clean, except that a suspension of ours stays ours to undo.
		if (!row) await getDb(env).insert(authentikAccounts).values({ userId: account.userId, issuer, subject: account.subject }).onConflictDoNothing(); // Two rounds can meet a new account at once.
		else if (!same) await remember(env, account.userId, { issuer, subject: account.subject, missingSince: null, heldAt: null });
		accounts.push({ ...account, oldIssuer: false, missingSince: same ? row.missingSince : null, heldAt: same ? row.heldAt : null, suspendedAt: row?.suspendedAt ?? null });
	}
	const taken = new Set(linked.map((account) => account.subject));
	for (const { issuer: seen, ...row } of byUser.values()) {
		// The identity moved to another account: it says nothing about this one any more.
		if (!taken.has(row.subject)) accounts.push({ ...row, oldIssuer: seen !== issuer });
	}
	return accounts;
}

/** Counted in the audit log, which keeps a suspension that was undone since. */
async function suspendedSince(env: CloudflareEnv, since: Date): Promise<number> {
	const [row] = await getDb(env).select({ n: sql<number>`count(*)` }).from(auditLogs).where(and(eq(auditLogs.action, SUSPENDED), gt(auditLogs.createdAt, since)));
	return Number(row?.n ?? 0);
}

async function remember(env: CloudflareEnv, userId: string, values: Partial<typeof authentikAccounts.$inferInsert>): Promise<void> {
	await getDb(env).update(authentikAccounts).set(values).where(eq(authentikAccounts.userId, userId));
}

/**
 * Suspended the way an admin does it (`users.disabled`), so every sign-in, API key and app password is refused, and none
 * is deleted: the person's mail apps work again if they come back. Marked as ours first, or a crash in between would leave
 * an account nobody restores; the mark is also the claim, so of two rounds at once only one goes on. A mark whose round
 * died is dropped by a later one (`unmark`), which then suspends.
 */
async function suspend(env: CloudflareEnv, userId: string, reason: SuspendReason, now: Date): Promise<void> {
	const db = getDb(env);
	const claimed = await db.update(authentikAccounts).set({ suspendedAt: now }).where(and(eq(authentikAccounts.userId, userId), isNull(authentikAccounts.suspendedAt))).returning({ userId: authentikAccounts.userId });
	if (!claimed.length) return;
	const changed = await db.update(users).set({ disabled: true }).where(and(eq(users.id, userId), eq(users.disabled, false), eq(users.isPrimaryAdmin, false), isNull(users.deletedAt))).returning({ id: users.id });
	if (!changed.length) return remember(env, userId, { suspendedAt: null });
	await db.delete(sessions).where(eq(sessions.userId, userId));
	await createAuditLog(env, { targetUserId: userId, action: SUSPENDED, metadata: { reason } });
}

async function restore(env: CloudflareEnv, userId: string): Promise<void> {
	const seatError = await getAccountSeatError(env);
	if (seatError) return console.warn(`Authentik: an account whose person is back stays suspended. ${seatError}`);
	const db = getDb(env);
	// Sessions a round left behind when it died after suspending must not come back to life.
	await db.delete(sessions).where(eq(sessions.userId, userId));
	const changed = await db.update(users).set({ disabled: false }).where(and(eq(users.id, userId), eq(users.disabled, true), isNull(users.deletedAt))).returning({ id: users.id });
	await remember(env, userId, { suspendedAt: null });
	if (changed.length) await createAuditLog(env, { targetUserId: userId, action: RESTORED });
}

/** Told once, in the audit log an admin reads. */
async function hold(env: CloudflareEnv, userId: string, now: Date): Promise<void> {
	const first = await getDb(env).update(authentikAccounts).set({ heldAt: now }).where(and(eq(authentikAccounts.userId, userId), isNull(authentikAccounts.heldAt))).returning({ userId: authentikAccounts.userId });
	if (first.length) await createAuditLog(env, { targetUserId: userId, action: HELD });
}
