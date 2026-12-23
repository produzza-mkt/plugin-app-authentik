import { definePlugin } from "@mailflare/plugin-sdk";

/** Keeps linked accounts in step with Authentik. Off until AUTHENTIK_URL and AUTHENTIK_API_TOKEN are set. */
export default definePlugin({
	id: "app-authentik",
	version: "1.0.0",
	mailflare: ">=0.6.0",
	name: "Authentik offboarding",
	description: "Suspends the account of a person who was deactivated in Authentik, and restores it when they come back.",
	capabilities: [],
	registers: {
		"app.jobs": [
			{
				id: "authentik-sync",
				name: "Authentik offboarding",
				schedule: "spaced",
				run: async ({ env, now }) => (await import("./sync")).syncAccounts(env as CloudflareEnv, now),
			},
		],
	},
});
