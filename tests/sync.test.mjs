import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";

// The offboarding job against a stand-in for Authentik's user list, on real migrations.

const { app, newDatabase } = await loadApp("app-authentik", `
	export { syncAccounts } from "./packages/plugin-app-authentik/src/sync.ts";
	export { applyPluginMigrations } from "./src/lib/plugins/migrations.ts";
`, { mocks: { "@/lib/licenses/seats": "export async function getAccountSeatError(){return globalThis.authentikNoSeat ?? null}" } });

const ISSUER = "https://auth.example.com/application/o/mailflare";
const NOW = new Date("2026-12-23T12:00:00Z");
const later = (minutes) => new Date(NOW.getTime() + minutes * 60_000);

/** `people`: uid to `{ active, groups }`. `reply` replaces the answer. */
async function authentik(t, people) {
	const state = { people, reply: null, requests: [] };
	const server = createServer((request, response) => {
		const url = new URL(request.url, "http://x");
		state.requests.push({ url, authorization: request.headers.authorization });
		if (state.reply) return state.reply(url, response);
		const all = Object.entries(state.people).map(([uid, { active = true, groups = ["staff"] } = {}]) => ({ uid, is_active: active, groups_obj: groups?.map((name) => ({ name })) }));
		const page = Number(url.searchParams.get("page")), size = state.pageSize ?? Number(url.searchParams.get("page_size"));
		send(response, { pagination: { next: page * size < all.length ? page + 1 : 0, count: all.length }, results: all.slice((page - 1) * size, page * size) });
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => { server.closeAllConnections(); server.close(); });
	return Object.assign(state, { url: `http://127.0.0.1:${server.address().port}` });
}

const send = (response, body, status = 200) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(typeof body === "string" ? body : JSON.stringify(body)); };

/** The primary admin and `names`, each linked to `sub-<name>`, signed in and with an app password. */
async function world(t, names, extraEnv = {}) {
	const { env, sqlite } = await newDatabase(t);
	await app.applyPluginMigrations(env.DB, "sqlite");
	for (const name of ["admin", ...names]) {
		sqlite.prepare("insert into users (id, email, password_hash, name, role, is_primary_admin, created_at) values (?, ?, 'x', ?, ?, ?, 1)").run(name, `${name}@example.com`, name, name === "admin" ? "admin" : "user", name === "admin" ? 1 : 0);
		sqlite.prepare("insert into user_identities (id, issuer, subject, user_id, created_at) values (?, ?, ?, ?, 1)").run(`i-${name}`, ISSUER, `sub-${name}`, name);
		sqlite.prepare("insert into sessions (id, user_id, token_hash, expires_at, created_at) values (?, ?, ?, 9999999999, 1)").run(`s-${name}`, name, name);
		sqlite.prepare("insert into api_keys (id, user_id, name, prefix, key_hash, kind, scopes, created_at) values (?, ?, 'k', ?, ?, 'app', '[]', 1)").run(`k-${name}`, name, name, name);
	}
	const idp = await authentik(t, Object.fromEntries(["admin", ...names].map((name) => [`sub-${name}`, {}])));
	const full = { ...env, COWORKINC_OIDC_ISSUER: `${ISSUER}/`, COWORKINC_OIDC_CLIENT_ID: "c", COWORKINC_OIDC_CLIENT_SECRET: "s", AUTHENTIK_URL: `${idp.url}/`, AUTHENTIK_API_TOKEN: "token", ...extraEnv };
	const disabled = () => sqlite.prepare("select id from users where disabled = 1 order by id").all().map((row) => row.id);
	const count = (table, userId) => sqlite.prepare(`select count(*) n from ${table} where user_id = ?`).get(userId).n;
	const audits = () => sqlite.prepare("select action, target_user_id, metadata from audit_logs order by created_at, id").all();
	return { env: full, sqlite, idp, disabled, count, audits, run: (minutes = 0, env = full) => app.syncAccounts(env, later(minutes)) };
}

test("deactivated in Authentik: suspended at once, sessions gone, keys kept, and restored when active again", async (t) => {
	const { idp, disabled, count, audits, run } = await world(t, ["ana", "bia"]);
	await run();
	assert.deepEqual(disabled(), []);
	assert.equal(idp.requests[0].authorization, "Bearer token");
	idp.people["sub-ana"] = { active: false };
	await run(5);
	assert.deepEqual(disabled(), ["ana"]);
	assert.equal(count("sessions", "ana"), 0);
	assert.equal(count("sessions", "bia"), 1);
	assert.equal(count("api_keys", "ana"), 1);
	assert.deepEqual(audits().map((row) => [row.action, row.target_user_id, row.metadata]), [["auth.authentik_suspended", "ana", '{"reason":"inactive"}']]);
	await run(10);
	assert.equal(audits().length, 1, "a repeat changes nothing");
	idp.people["sub-ana"] = {};
	await run(15);
	assert.deepEqual(disabled(), []);
	assert.equal(audits().some((row) => row.action === "auth.authentik_restored" && row.target_user_id === "ana"), true);
});

test("an account an admin suspended is never restored, and an unlinked one is never touched", async (t) => {
	const { sqlite, idp, disabled, run } = await world(t, ["ana", "bia", "caio"]);
	sqlite.exec("update users set disabled = 1 where id = 'ana'; delete from user_identities where user_id = 'bia'");
	idp.people["sub-ana"] = { active: false };
	idp.people["sub-bia"] = { active: false };
	await run();
	idp.people["sub-ana"] = {};
	await run(5);
	assert.deepEqual(disabled(), ["ana"]);
});

test("unlinking after being seen does not escape: still suspended, and restored", async (t) => {
	const { sqlite, idp, disabled, run } = await world(t, ["ana", "bia"]);
	await run();
	sqlite.exec("delete from user_identities where user_id = 'ana'");
	idp.people["sub-ana"] = { active: false };
	await run(5);
	assert.deepEqual(disabled(), ["ana"]);
	idp.people["sub-ana"] = {};
	await run(10);
	assert.deepEqual(disabled(), []);
	// The identity moved to another account: it no longer speaks for the first one.
	sqlite.exec(`update user_identities set subject = 'sub-ana' where user_id = 'bia'`);
	idp.people["sub-ana"] = { active: false };
	await run(15);
	assert.deepEqual(disabled(), ["bia"]);
});

test("a new issuer: people seen under the old one are still judged when Authentik knows them, never when it does not", async (t) => {
	const { env, sqlite, idp, disabled, run } = await world(t, ["ana", "bia", "caio"]);
	idp.people["sub-caio"] = { active: false };
	await run();
	assert.deepEqual(disabled(), ["caio"]);
	const moved = { ...env, COWORKINC_OIDC_ISSUER: "https://auth.example.com/application/o/new" };
	idp.people["sub-caio"] = {};
	idp.people["sub-ana"] = { active: false };
	delete idp.people["sub-bia"];
	for (const minutes of [5, 10, 15]) await run(minutes, moved);
	assert.deepEqual(disabled(), ["ana"]);
	assert.equal(sqlite.prepare("select missing_since m from authentik_accounts where user_id = 'bia'").get().m, null);
});

test("two rounds at once suspend once, and the account is still restored later", async (t) => {
	const { idp, disabled, audits, run } = await world(t, ["ana", "bia"]);
	await run();
	idp.people["sub-ana"] = { active: false };
	await Promise.all([run(5), run(5)]);
	assert.deepEqual(disabled(), ["ana"]);
	assert.equal(audits().length, 1);
	idp.people["sub-ana"] = {};
	await run(10);
	assert.deepEqual(disabled(), []);
});

test("the very first round, twice at once: both finish and every account is noted once", async (t) => {
	const { sqlite, run } = await world(t, ["ana", "bia"]);
	await Promise.all([run(), run()]);
	assert.equal(sqlite.prepare("select count(*) n from authentik_accounts").get().n, 3);
});

test("a round that died after marking is finished by a later one", async (t) => {
	const { sqlite, idp, disabled, run } = await world(t, ["ana", "bia"]);
	await run();
	sqlite.exec(`update authentik_accounts set suspended_at = ${NOW.getTime() / 1000} where user_id = 'ana'`);
	idp.people["sub-ana"] = { active: false };
	await run(5);
	assert.deepEqual(disabled(), ["ana"]);
});

test("reactivated by an admin, then suspended by an admin for another reason: not restored", async (t) => {
	const { sqlite, idp, disabled, run } = await world(t, ["ana", "bia"], { AUTHENTIK_REQUIRED_GROUP: "staff" });
	idp.people["sub-ana"] = { active: false };
	await run();
	assert.deepEqual(disabled(), ["ana"]);
	sqlite.exec("update users set disabled = 0 where id = 'ana'");
	idp.people["sub-ana"] = { groups: null };
	await run(5);
	sqlite.exec("update users set disabled = 1 where id = 'ana'");
	idp.people["sub-ana"] = {};
	await run(10);
	assert.deepEqual(disabled(), ["ana"]);
});

test("restoring drops sessions a dead round left, and waits for a free seat", async (t) => {
	const { env, sqlite, idp, disabled, count, run } = await world(t, ["ana", "bia"]);
	idp.people["sub-ana"] = { active: false };
	await run();
	sqlite.exec("insert into sessions (id, user_id, token_hash, expires_at, created_at) values ('left', 'ana', 'left', 9999999999, 1)");
	idp.people["sub-ana"] = {};
	globalThis.authentikNoSeat = "no seat";
	t.after(() => { delete globalThis.authentikNoSeat; });
	await run(5, env);
	assert.deepEqual(disabled(), ["ana"], "no seat is free");
	delete globalThis.authentikNoSeat;
	await run(10, env);
	assert.deepEqual(disabled(), []);
	assert.equal(count("sessions", "ana"), 0);
});

test("a link under another issuer is not judged by this Authentik", async (t) => {
	const { sqlite, idp, disabled, run } = await world(t, ["ana"]);
	sqlite.exec("update user_identities set issuer = 'https://other.example.com' where user_id = 'ana'");
	idp.people["sub-ana"] = { active: false };
	await run();
	assert.deepEqual(disabled(), []);
});

test("the primary admin is never suspended", async (t) => {
	const { idp, disabled, run } = await world(t, ["ana", "bia"]);
	idp.people["sub-admin"] = { active: false };
	await run();
	delete idp.people["sub-admin"];
	await run(5);
	await run(10);
	assert.deepEqual(disabled(), []);
});

test("deleted from Authentik: suspended only when missing in two rounds in a row", async (t) => {
	const { idp, disabled, run } = await world(t, ["ana", "bia"]);
	delete idp.people["sub-ana"];
	await run();
	assert.deepEqual(disabled(), []);
	idp.people["sub-ana"] = {};
	await run(5);
	delete idp.people["sub-ana"];
	await run(10);
	assert.deepEqual(disabled(), [], "back in between: the count starts again");
	await run(11);
	assert.deepEqual(disabled(), [], "a minute apart, as after a deploy, is one observation");
	await run(15);
	assert.deepEqual(disabled(), ["ana"]);
});

test("a list without most linked people suspends nobody, and tells the admin once per account", async (t) => {
	const { idp, disabled, audits, run } = await world(t, ["ana", "bia", "caio"]);
	idp.people = { "sub-admin": {} };
	for (const minutes of [0, 5, 10]) await run(minutes);
	assert.deepEqual(disabled(), []);
	assert.deepEqual(audits().map((row) => [row.action, row.target_user_id]).sort(), ["ana", "bia", "caio"].map((name) => ["auth.authentik_held", name]));
	idp.people = { "sub-stranger": {} };
	for (const minutes of [15, 20]) await run(minutes);
	assert.deepEqual(disabled(), []);
});

test("required group: leaving it suspends, a wrong group name or an answer without groups does not", async (t) => {
	const { env, idp, disabled, run } = await world(t, ["ana", "bia"], { AUTHENTIK_REQUIRED_GROUP: "staff" });
	idp.people["sub-ana"] = { groups: ["other"] };
	await run(0, { ...env, AUTHENTIK_REQUIRED_GROUP: "stafff" });
	assert.deepEqual(disabled(), []);
	idp.people["sub-bia"] = { groups: null };
	await run(5);
	assert.deepEqual(disabled(), ["ana"]);
	idp.people["sub-ana"] = { groups: ["staff"] };
	await run(10);
	assert.deepEqual(disabled(), []);
});

test("the hourly limit spreads suspensions and suspends the rest later", async (t) => {
	const { sqlite, idp, disabled, run } = await world(t, ["ana", "bia", "caio"], { AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR: "2" });
	for (const name of ["ana", "bia", "caio"]) idp.people[`sub-${name}`] = { active: false };
	await run();
	assert.equal(disabled().length, 2);
	sqlite.exec(`update audit_logs set created_at = ${NOW.getTime() / 1000}`);
	await run(30);
	assert.equal(disabled().length, 2);
	await run(61);
	assert.equal(disabled().length, 3);
});

test("no answer, a refusal, a broken answer or half a list suspends nobody and is an error", async (t) => {
	const { idp, disabled, run, env } = await world(t, ["ana", "bia"]);
	const gone = { uid: "sub-ana", is_active: false, groups_obj: [] };
	const replies = {
		unauthorized: (_, response) => send(response, { detail: "no" }, 401),
		forbidden: (_, response) => send(response, { detail: "no" }, 403),
		down: (_, response) => send(response, "oops", 502),
		html: (_, response) => send(response, "<html>"),
		redirect: (_, response) => { response.writeHead(302, { Location: `${env.AUTHENTIK_URL}elsewhere` }); response.end(); },
		shape: (_, response) => send(response, { results: [gone] }),
		noFlag: (_, response) => send(response, { pagination: { next: 0, count: 1 }, results: [{ uid: "sub-ana" }] }),
		short: (_, response) => send(response, { pagination: { next: 0, count: 3 }, results: [gone] }),
		samePage: (_, response) => send(response, { pagination: { next: 1, count: 3 }, results: [gone] }),
		cut: (_, response) => { response.writeHead(200, { "Content-Length": 999 }); response.write("{"); response.destroy(); },
	};
	for (const [name, reply] of Object.entries(replies)) {
		idp.reply = reply;
		await assert.rejects(run(), undefined, name);
		assert.deepEqual(disabled(), [], name);
	}
});

test("every page is read", async (t) => {
	const { idp, disabled, run } = await world(t, ["ana", "bia", "caio", "davi"]);
	idp.pageSize = 2;
	idp.people["sub-davi"] = { active: false };
	await run();
	assert.deepEqual(idp.requests.map(({ url }) => url.searchParams.get("page")), ["1", "2", "3"]);
	assert.deepEqual(disabled(), ["davi"]);
});

test("off without settings or without single sign-on; a half-set or unsafe one is an error, not a silent stop", async (t) => {
	const { env, idp, run } = await world(t, ["ana"]);
	await run(0, { ...env, AUTHENTIK_URL: "", AUTHENTIK_API_TOKEN: "" });
	await run(0, { ...env, COWORKINC_OIDC_ISSUER: "" });
	assert.equal(idp.requests.length, 0);
	await assert.rejects(run(0, { ...env, AUTHENTIK_API_TOKEN: "" }), /both be set/);
	await assert.rejects(run(0, { ...env, AUTHENTIK_URL: "http://auth.example.com" }), /https/);
	await assert.rejects(run(0, { ...env, AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR: "0" }), /whole number/);
	assert.equal(idp.requests.length, 0);
});
