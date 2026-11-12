import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	completeMcpSignIn,
	type McpOAuthServerStore,
	type McpSignInOptions,
	startMcpSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { afterEach, describe, expect, it } from "vitest";
import { authorizeInBrowser, startAuthorizationServer } from "../../mcp/test/authorization-server.ts";
import { closeServers } from "../../mcp/test/helpers.ts";
import { FileAuthStorageBackend } from "../src/core/auth-storage.ts";
import { createMcpAuthProvider, McpOAuthCredentialStore } from "../src/extensions/mcp/oauth.ts";

const REDIRECT = "http://127.0.0.1:1/callback";
const cleanups: (() => void)[] = [];
afterEach(async () => {
	await closeServers();
	while (cleanups.length) cleanups.pop()?.();
});

async function browserStep(options: McpSignInOptions) {
	const authorization = await startMcpSignIn(options);
	if (authorization.kind !== "redirect") throw new Error("Expected authorization step");
	const location = new URL(await authorizeInBrowser(authorization.authorizationUrl));
	const response = { code: location.searchParams.get("code") ?? "", state: location.searchParams.get("state") ?? "" };
	return { authorization, response };
}

async function fixture() {
	const server = await startAuthorizationServer();
	const dir = mkdtempSync(join(tmpdir(), "pi-mcp-signin-lock-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const credentials = () => new McpOAuthCredentialStore(new FileAuthStorageBackend(join(dir, "fake-auth.json")), dir);
	const process = () => credentials().forServer("work", server.serverUrl);
	const options: McpSignInOptions = {
		serverUrl: server.serverUrl,
		store: process(),
		settings: {},
		redirectUrl: REDIRECT,
		clientName: "pi",
	};
	await completeMcpSignIn({ ...options, ...(await browserStep(options)) });
	return { server, credentials, process, options };
}

describe("MCP sign-in and refresh share the native store lock", () => {
	// MEL-783: use the real sign-in writer, not a direct write that bypasses its lock.
	it("keeps a new sign-in after an in-flight old refresh is rejected", async () => {
		const { server, process, options } = await fixture();
		const pending = await browserStep({
			...options,
			challenge: { error: "insufficient_scope", scope: "issues:write" },
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		server.failNextRefresh("invalid_grant", async () => {
			started.resolve();
			await release.promise;
		});
		const provider = createMcpAuthProvider({
			serverUrl: server.serverUrl,
			store: process(),
			settings: () => ({}),
			onChallenge: () => {},
		});
		const refresh = provider.onUnauthorized?.({
			response: new Response(null, { status: 401 }),
			serverUrl: new URL(server.serverUrl),
			fetch: globalThis.fetch,
			token: "access-1",
		});
		const rejectedRefresh = Promise.resolve(refresh).then(
			() => false,
			() => true,
		);
		await started.promise;
		const queued = Promise.withResolvers<void>();
		const store = process();
		const completionStore: McpOAuthServerStore = {
			...store,
			withRefreshLock: (fn) => {
				queued.resolve();
				return store.withRefreshLock(fn);
			},
		};
		const completion = completeMcpSignIn({ ...options, store: completionStore, ...pending });
		try {
			// Baseline completes without the lock; the candidate queues behind the failed refresh.
			await Promise.race([completion, queued.promise]);
		} finally {
			release.resolve();
		}
		expect(await rejectedRefresh).toBe(true);
		await completion;
		expect((await process().load())?.tokens).toMatchObject({
			access_token: "access-2",
			refresh_token: "refresh-2",
			scope: "issues:write",
		});
		// A new native store/provider instance uses the persisted sign-in and its rotated refresh.
		const fresh = createMcpAuthProvider({
			serverUrl: server.serverUrl,
			store: process(),
			settings: () => ({}),
			onChallenge: () => {},
		});
		expect(await fresh.token()).toBe("access-2");
		await fresh.onUnauthorized?.({
			response: new Response(null, { status: 401 }),
			serverUrl: new URL(server.serverUrl),
			fetch: globalThis.fetch,
			token: "access-2",
		});
		expect((await process().load())?.tokens?.access_token).toBe("access-3");
	});

	it("prepares a browser step only after the same-account lock is free", async () => {
		const { server, process, options } = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const held = process().withRefreshLock(async () => {
			started.resolve();
			await release.promise;
		});
		await started.promise;
		let saves = 0;
		const queued = Promise.withResolvers<void>();
		const store = process();
		const recording: McpOAuthServerStore = {
			...store,
			save: (state) => {
				saves++;
				return store.save(state);
			},
			withRefreshLock: (fn) => {
				queued.resolve();
				return store.withRefreshLock(fn);
			},
		};
		const preparing = startMcpSignIn({
			...options,
			store: recording,
			challenge: { error: "insufficient_scope", scope: "issues:write" },
		});
		try {
			await Promise.race([preparing, queued.promise]);
			expect(saves).toBe(0);
		} finally {
			release.resolve();
			await held;
			await preparing;
		}
		expect(server.authorizations).toHaveLength(1);
	});

	it("does not hold the lock during browser wait or block another account", async () => {
		const { server, credentials, process, options } = await fixture();
		const pending = await browserStep({
			...options,
			challenge: { error: "insufficient_scope", scope: "issues:write" },
		});
		// The caller can wait for browser approval without retaining the lock.
		await process().withRefreshLock(async () => {});
		const other = credentials().forServer("personal", server.serverUrl);
		await process().withRefreshLock(async () => {
			await other.withRefreshLock(async () => {
				expect(await other.load()).toBeUndefined();
			});
		});
		await completeMcpSignIn({ ...options, ...pending });
		expect((await other.load())?.tokens).toBeUndefined();
	});
});
