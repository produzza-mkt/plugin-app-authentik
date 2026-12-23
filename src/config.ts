import { isAllowedIdpUrl } from "@/lib/auth/oidc/config";

export type AuthentikConfig = { url: string; token: string; group: string | null; maxPerHour: number };

const DEFAULT_MAX_PER_HOUR = 5;

/** Null when the plugin is off. A setting that is present but wrong throws, so the job's error is in the log. */
export function readAuthentikConfig(env: Record<string, unknown>): AuthentikConfig | null {
	const read = (name: string) => String(env[name] ?? process.env[name] ?? "").trim();
	const url = read("AUTHENTIK_URL").replace(/\/+$/, "");
	const token = read("AUTHENTIK_API_TOKEN");
	if (!url && !token) return null;
	if (!url || !token) throw new Error("AUTHENTIK_URL and AUTHENTIK_API_TOKEN must both be set");
	if (!isAllowedIdpUrl(url)) throw new Error("AUTHENTIK_URL must be an https URL (http only on loopback)");
	const max = read("AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR");
	if (max && !/^[1-9]\d{0,3}$/.test(max)) throw new Error("AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR must be a whole number from 1 to 9999");
	return { url, token, group: read("AUTHENTIK_REQUIRED_GROUP") || null, maxPerHour: max ? Number(max) : DEFAULT_MAX_PER_HOUR };
}
