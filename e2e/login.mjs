// Scripted end-to-end run of sign-in and offboarding: real server process, real browser, fake Authentik (provider and API).
// An imported, pre-bound account with no known password signs in by single sign-on, creates an app password, reads mail over
// IMAP, and loses everything once deactivated in Authentik. No outside network.
// Needs app-authentik, app-import-api and app-imap in the tree, `next build` + `node scripts/build-server.mjs` done and
// Playwright's chromium. Run: node packages/plugin-app-authentik/e2e/login.mjs [server.log]
import { spawn, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createWriteStream, copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "../../..").replaceAll("\\", "/"), req = createRequire(root + "/package.json");
const Database = req("better-sqlite3"), { ImapFlow } = req("imapflow"), esbuild = req("esbuild"), { chromium } = req("@playwright/test");
const dir = mkdtempSync(join(tmpdir(), "mf-login-"));
const P = { http: 38300, idp: 38301, smtp: 38325, imap: 38343, imaps: 38393 };
const base = `http://127.0.0.1:${P.http}`, idp = `http://127.0.0.1:${P.idp}`;
let bad = 0;
const ok = (name, value, extra = "") => { if (!value) bad++; console.log(value ? "ok  " : "FAIL", name, extra); };
const until = async (f, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await f(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, 200)); } return null; };

// --- fake Authentik -------------------------------------------------------------------------------------------------
const TOKEN = "read-only-token", CLIENT = "mailflare", SECRET = "s3cret";
const people = [{ uid: "sub-ana", is_active: true }, { uid: "sub-bia", is_active: true }];
let signedInAs = "sub-ana", freshLogin = true, rounds = 0;
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const codes = new Map(), authorizations = [];
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const provider = createServer(async (request, response) => {
	const url = new URL(request.url, idp), json = (body, status = 200) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
	if (url.pathname === "/o/.well-known/openid-configuration") return json({ issuer: `${idp}/o/`, authorization_endpoint: `${idp}/authorize`, token_endpoint: `${idp}/token`, jwks_uri: `${idp}/jwks` });
	if (url.pathname === "/jwks") return json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }] });
	if (url.pathname === "/authorize") {
		const q = Object.fromEntries(url.searchParams), code = randomBytes(16).toString("hex");
		authorizations.push(q);
		const now = Math.floor(Date.now() / 1000);
		codes.set(code, { ...q, sub: signedInAs, auth_time: freshLogin ? now : now - 3600 });
		const back = new URL(q.redirect_uri); back.searchParams.set("code", code); back.searchParams.set("state", q.state);
		response.writeHead(200, { "Content-Type": "text/html" });
		return response.end(`<title>Authentik</title><a id="go" href="${back.toString().replaceAll("&", "&amp;")}">Entrar</a>`);
	}
	if (url.pathname === "/token") {
		let body = ""; for await (const chunk of request) body += chunk;
		const form = new URLSearchParams(body), grant = codes.get(form.get("code")); codes.delete(form.get("code"));
		if (!grant || request.headers.authorization !== `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString("base64")}` || createHash("sha256").update(form.get("code_verifier")).digest("base64url") !== grant.code_challenge) return json({ error: "invalid_grant" }, 400);
		const now = Math.floor(Date.now() / 1000);
		const data = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: `${idp}/o/`, aud: CLIENT, sub: grant.sub, nonce: grant.nonce, iat: now, exp: now + 300, auth_time: grant.auth_time })}`;
		return json({ access_token: "x", token_type: "Bearer", id_token: `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}` });
	}
	if (url.pathname === "/api/v3/core/users/") {
		if (request.headers.authorization !== `Bearer ${TOKEN}`) return json({ detail: "forbidden" }, 403);
		rounds++;
		return json({ pagination: { next: 0, count: people.length }, results: people.map((p) => ({ ...p, groups_obj: [] })) });
	}
	json({}, 404);
});
await new Promise((r) => provider.listen(P.idp, "127.0.0.1", r));

// --- server ---------------------------------------------------------------------------------------------------------
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const keep = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC", "PATHEXT"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const tickFile = join(dir, "tick"), log = createWriteStream(process.argv[2] ?? join(tmpdir(), "mf-login-server.log"));
let ticks = 0;
const tick = () => writeFileSync(tickFile, String(++ticks));
const start = () => {
	const child = spawn(process.execPath, ["--import", pathToFileURL(join(import.meta.dirname, "tick.mjs")).href, "dist/server.mjs"], { cwd: root, env: { ...keep, NODE_ENV: "production", MAILFLARE_RUNTIME: "node", HOST: "127.0.0.1", PORT: String(P.http), DATA_DIR: join(dir, "data"), APP_URL: base, E2E_TICK_FILE: tickFile,
		SMTP_INBOUND_PORT: String(P.smtp), SMTP_INBOUND_HOST: "127.0.0.1", MAIL_HOSTNAME: "localhost", SMTP_TLS_KEY: join(dir, "k.pem"), SMTP_TLS_CERT: join(dir, "c.pem"),
		IMAP_ENABLED: "1", IMAP_HOST: "127.0.0.1", IMAP_PORT: String(P.imaps), IMAP_STARTTLS_PORT: String(P.imap), MAILFLARE_IMPORT_API: "1", MAILFLARE_LICENSE_PLAN: "team",
		COWORKINC_OIDC_ISSUER: `${idp}/o`, COWORKINC_OIDC_CLIENT_ID: CLIENT, COWORKINC_OIDC_CLIENT_SECRET: SECRET, COWORKINC_OIDC_LABEL: "Produzza",
		AUTHENTIK_URL: idp, AUTHENTIK_API_TOKEN: TOKEN } });
	child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
	return child;
};
const stop = async (child) => { child.kill(); await new Promise((r) => (child.exitCode === null && child.signalCode === null ? child.once("exit", r) : r())); };
let srv = start(), browser, db;
const up = () => until(async () => (await fetch(base + "/api/setup/status")).ok, 40000);
const imap = (pass) => new ImapFlow({ host: "127.0.0.1", port: P.imaps, secure: true, auth: { user: "ana@example.test", pass }, logger: false, tls: { rejectUnauthorized: false } });

try {
	ok("server up", await up());
	const file = await until(() => readdirSync(join(dir, "data"), { recursive: true }).find((f) => /\.(db|sqlite3?)$/.test(f)));
	db = new Database(join(dir, "data", file)); db.pragma("busy_timeout=5000");
	const row = (sql, ...args) => db.prepare(sql).get(...args);
	const bundle = join(root, "node_modules", ".mf-e2e-login-keys.mjs");
	await esbuild.build({ stdin: { contents: 'export * from "./src/lib/api-keys.ts"', resolveDir: root }, bundle: true, platform: "node", format: "esm", packages: "external", tsconfig: root + "/tsconfig.json", outfile: join(dir, "keys.mjs"), logLevel: "silent" });
	copyFileSync(join(dir, "keys.mjs"), bundle);
	const keys = await import(pathToFileURL(bundle).href); rmSync(bundle);
	db.exec(`INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES ('adm','admin@example.test','x','Admin','admin',1);
	INSERT INTO domains (id,user_id,hostname,zone_id,status,receiving_provider,sending_provider,sending_enabled,created_at) VALUES ('d1','adm','example.test','manual','active','none','cloudflare',1,1);
	INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES ('ma','adm','d1','admin','personal',1);`);

	// --- import, pre-bound
	const prefix = readFileSync(root + "/packages/plugin-app-import-api/src/import-api/scopes.ts", "utf8").match(/IMPORT_CREDENTIAL_PREFIX = "([^"]+)"/)[1], key = prefix + "a1".repeat(32), now = Math.floor(Date.now() / 1000);
	db.prepare("insert into import_credentials (id,name,prefix,key_sha256,scopes,created_by_user_id,created_at,expires_at,rate_per_minute) values ('c1','t',?,?,?,'adm',?,?,1200)").run(key.slice(0, prefix.length + 6), await keys.hashApiKey(key), JSON.stringify(["accounts", "mail"]), now, now + 3600);
	const api = async (path, body, query = "", type = "application/json") => { const r = await fetch(`${base}/api/migration/v1/${path}${query}`, { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": type }, body: type === "application/json" ? JSON.stringify(body) : body }); return { s: r.status, j: await r.json().catch(() => null) }; };
	const ana = await api("accounts", { email: "ana@example.test", name: "Ana", sourceKey: "g:u:1", oidcSubject: "sub-ana" }), bia = await api("accounts", { email: "bia@example.test", name: "Bia", sourceKey: "g:u:2", oidcSubject: "sub-bia" });
	ok("accounts imported and pre-bound", ana.s < 300 && bia.s < 300 && ana.j.oidcBound === true, JSON.stringify(ana.j).slice(0, 160));
	const userId = ana.j.userId ?? ana.j.user?.id, mailboxId = ana.j.mailboxId ?? ana.j.mailbox?.id ?? ana.j.mailboxes?.[0]?.id;
	const mail = await api("messages", "From: x@fora.test\r\nTo: ana@example.test\r\nSubject: Importada\r\nMessage-ID: <1@fora.test>\r\nDate: Tue, 06 Oct 2026 10:00:00 +0000\r\n\r\nCorpo\r\n", `?mailboxId=${mailboxId}&sourceKey=g:m1&status=received`, "message/rfc822"); ok("message imported", mail.s === 201, mail.s);

	// --- first sign-in, by SSO only
	browser = await chromium.launch(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {});
	const context = await browser.newContext({ locale: "en-US" }), page = await context.newPage(); context.setDefaultTimeout(8000);
	const signIn = async (target) => { await target.goto(base + "/login"); await target.getByRole("link", { name: "Continue with Produzza" }).click(); await target.waitForURL(idp + "/**"); await target.click("#go"); };
	await signIn(page); await page.waitForURL((u) => u.origin === base && !/login|oidc/.test(u.pathname), { timeout: 20000 }).catch(() => {});
	ok("pre-bound account signs in by SSO", !!row("select 1 from sessions where user_id=?", userId), page.url());
	ok("ordinary sign-in does not ask to sign in again", authorizations[0].prompt === undefined);

	// --- app password, confirmed by SSO in the provider's window
	await page.goto(base + "/settings/app-passwords");
	await page.getByRole("button", { name: "Create app password" }).first().click();
	await page.locator("#app-password-name").fill("Celular");
	const confirm = async () => { const [popup] = await Promise.all([context.waitForEvent("page"), page.getByRole("button", { name: /Produzza/ }).click()]); await popup.waitForURL(idp + "/**"); return popup; };
	await page.locator("form", { has: page.locator("#app-password-name") }).locator("button[type=submit]").click();
	const dialog = page.getByRole("dialog", { name: "Confirm to create an app password" }); await dialog.waitFor();
	ok("no password field for an account without one", (await dialog.locator("input[type=password]").count()) === 0);

	freshLogin = false;
	const stale = await confirm(); ok("provider asked to sign in again", authorizations.at(-1).prompt === "login" && authorizations.at(-1).max_age === "0");
	await stale.click("#go"); await dialog.getByRole("alert").waitFor(); ok("an old provider session is refused", !row("select 1 from api_keys where user_id=?", userId), await dialog.getByRole("alert").innerText()); await stale.close();
	freshLogin = true; signedInAs = "sub-bia";
	const other = await confirm(); await other.click("#go"); await other.waitForURL(base + "/**"); await until(async () => (await dialog.getByRole("alert").count()) > 0);
	ok("another person's sign-in is refused", !row("select 1 from api_keys where user_id=?", userId), await dialog.getByRole("alert").innerText()); await other.close();
	signedInAs = "sub-ana";
	const abandoned = await confirm(); await abandoned.close();
	const good = await confirm(); await good.click("#go");
	ok("the provider's window closes itself", await until(() => good.isClosed()));
	const pass = (await page.locator("div", { has: page.locator(`> span:text-is("Password")`) }).locator("> code").innerText()).replace(/\s/g, "");
	ok("app password created after closing one window and trying again", !!row("select 1 from api_keys where user_id=? and kind='app'", userId), pass.length + " characters");

	// --- it works in a mail client
	const client = imap(pass); await client.connect(); const box = await client.mailboxOpen("INBOX"); ok("app password reads mail over IMAP", box.exists === 1, box.exists);
	let closed = false; client.on("close", () => (closed = true)); client.on("error", () => {});

	const apiKey = await keys.generateApiKey();
	db.prepare("INSERT INTO api_keys (id,user_id,name,prefix,key_hash,key_sha256,kind,scopes,mailbox_scope_enabled,created_at) VALUES ('ak',?,'k',?,?,?,'legacy',?,0,1)").run(userId, apiKey.prefix, apiKey.hash, apiKey.sha256, JSON.stringify(["read"]));
	const rest = async () => (await fetch(base + "/api/v1/messages", { headers: { Authorization: "Bearer " + apiKey.fullKey } })).status;
	const restBefore = await rest(); ok("API key works", restBefore === 200, restBefore);

	// --- control: a round with everyone active changes nothing
	tick(); ok("the round read Authentik", await until(() => rounds === 1)); await new Promise((r) => setTimeout(r, 1500));
	ok("nobody is suspended while active", row("select count(*) n from users where disabled=1").n === 0); ok("open IMAP connection survives the re-check", !closed);

	// --- offboarding. The five-minute job runs on the first tick of a process, so the server is restarted around it.
	people[0].is_active = false;
	await client.logout().catch(() => {}); await stop(srv); srv = start(); ok("server back", await up());
	const held = imap(pass); let heldClosed = false; held.on("close", () => (heldClosed = true)); held.on("error", () => {});
	await held.connect(); await held.mailboxOpen("INBOX"); ok("still in before the round", (await page.request.get(base + "/api/app-passwords")).status() === 200);
	tick(); ok("suspended by the round", await until(() => row("select disabled from users where id=?", userId).disabled === 1));
	ok("the other person is untouched", row("select disabled from users where id=?", bia.j.userId ?? bia.j.user?.id).disabled === 0);
	ok("audited", JSON.stringify(db.prepare("select * from audit_logs").all()).includes("auth.authentik_suspended"));
	const status = (await page.request.get(base + "/api/app-passwords")).status(); ok("browser session stops", status === 401 || status === 403, status);
	tick(); ok("open IMAP connection is dropped", await until(() => heldClosed));
	ok("app password stops", (await imap(pass).connect().then(() => null, (e) => e)) instanceof Error);
	const restAfter = await rest(); ok("API key stops", restAfter === 401 || restAfter === 403, restAfter);
	const fresh = await (await browser.newContext({ locale: "en-US" })).newPage(); await signIn(fresh); await fresh.waitForURL(base + "/**"); await fresh.waitForTimeout(1500);
	ok("SSO stops", !row("select 1 from sessions where user_id=?", userId), fresh.url());

	// --- coming back
	people[0].is_active = true; await stop(srv); srv = start(); await up(); tick();
	ok("restored by the round", await until(() => row("select disabled from users where id=?", userId).disabled === 0));
	const again = imap(pass); ok("app password works again", await again.connect().then(() => true, () => false)); await again.logout().catch(() => {});
} catch (e) { ok("run", false, e.stack); if (process.env.E2E_SHOT) await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: process.env.E2E_SHOT }).catch(() => {}); }
await browser?.close(); db?.close(); await stop(srv); provider.closeAllConnections(); provider.close(); log.end();
try { rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(bad ? `${bad} FAILED` : "ALL OK"); process.exit(bad ? 1 : 0);
