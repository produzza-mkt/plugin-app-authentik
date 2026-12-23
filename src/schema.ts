import { kit } from "@/db/schema/kits";
import { users } from "@/db/schema";

const { table: sqliteTable, text, timestamp } = kit;

/** One row per account seen linked. It outlives the link: unlinking must not take an account out of the offboarding. */
export const authentikAccounts = sqliteTable("authentik_accounts", {
	userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
	/** The last identity seen, and the issuer it was under. */
	issuer: text("issuer").notNull(),
	subject: text("subject").notNull(),
	/** Since when the person is not in Authentik's list; null when they are in it. */
	missingSince: timestamp("missing_since"),
	/** Since when the account looks gone but is left for an admin to decide; null when it is not. */
	heldAt: timestamp("held_at"),
	/** When this plugin suspended the account; null when it did not. Only these are restored. */
	suspendedAt: timestamp("suspended_at"),
});
