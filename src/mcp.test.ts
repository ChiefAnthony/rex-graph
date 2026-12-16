import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	DockBlockBesideGraphOptions,
	RexAdapter,
	RexEventSubscription,
	RexSessionEvent,
	SpawnDetachedAgentOptions,
	UndockGraphWindowOptions,
} from "./rex.js";
import { type GraphServerHandle, type GraphServerOptions, createGraphServer } from "./server.js";
import type {
	AppCommandRequest,
	AppCommandResult,
	DevChatResponse,
	GraphState,
	UiClientState,
} from "./types.js";

interface FakeRexHarness {
	readonly adapter: RexAdapter;
	readonly spawned: SpawnDetachedAgentOptions[];
	readonly docked: DockBlockBesideGraphOptions[];
	readonly undocked: UndockGraphWindowOptions[];
	readonly closedBlocks: Array<{ readonly sessionId: string; readonly blockId: string }>;
}

function createFakeRex(): FakeRexHarness {
	const spawned: SpawnDetachedAgentOptions[] = [];
	const docked: DockBlockBesideGraphOptions[] = [];
	const undocked: UndockGraphWindowOptions[] = [];
	const closedBlocks: Array<{ readonly sessionId: string; readonly blockId: string }> = [];
	const liveBlocks = new Set<string>();
	let nextBlockCounter = 1;

	const adapter: RexAdapter = {
		async spawnDetachedAgent(opts: SpawnDetachedAgentOptions): Promise<{ blockId: string }> {
			spawned.push(opts);
			const blockId = `blk-${nextBlockCounter}`;
			nextBlockCounter += 1;
			liveBlocks.add(blockId);
			return { blockId };
		},
		async dockBlockBesideGraph(opts: DockBlockBesideGraphOptions): Promise<void> {
			docked.push(opts);
		},
		async undockGraphWindow(opts: UndockGraphWindowOptions): Promise<void> {
			undocked.push(opts);
		},
		async closeBlock(sessionId: string, blockId: string): Promise<void> {
			closedBlocks.push({ sessionId, blockId });
			liveBlocks.delete(blockId);
		},
		async listSessionBlockIds(): Promise<Set<string>> {
			return new Set(liveBlocks);
		},
		subscribeSessionEvents(
			_sessionId: string,
			_onEvent: (ev: RexSessionEvent) => void,
		): RexEventSubscription {
			return {
				close(): void {
					return;
				},
			};
		},
	};

	return {
		adapter,
		spawned,
		docked,
		undocked,
		closedBlocks,
	};
}

interface ParsedSseEvent {
	readonly event: string;
	readonly data: unknown;
}

class SseEventCollector {
	private readonly events: ParsedSseEvent[] = [];
	private readonly waiters: Array<(ev: ParsedSseEvent) => void> = [];
	private readonly controller = new AbortController();

	async connect(url: string): Promise<void> {
		const response = await fetch(url, {
			headers: { Accept: "text/event-stream" },
			signal: this.controller.signal,
		});
		expect(response.status).toBe(200);
		const body = response.body;
		if (!body) {
			throw new Error("Missing SSE response stream");
		}
		const reader = body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		void (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}
					buffer += decoder.decode(value, { stream: true });
					let boundary = buffer.indexOf("\n\n");
					while (boundary !== -1) {
						const rawChunk = buffer.slice(0, boundary);
						buffer = buffer.slice(boundary + 2);
						let eventName = "message";
						let dataText = "";
						for (const line of rawChunk.split("\n")) {
							if (line.startsWith("event: ")) {
								eventName = line.slice("event: ".length).trim();
							} else if (line.startsWith("data: ")) {
								dataText += line.slice("data: ".length);
							}
						}
						if (dataText.length > 0) {
							const parsed: ParsedSseEvent = {
								event: eventName,
								data: JSON.parse(dataText),
							};
							const waiter = this.waiters.shift();
							if (waiter) {
								waiter(parsed);
							} else {
								this.events.push(parsed);
							}
						}
						boundary = buffer.indexOf("\n\n");
					}
				}
			} catch {
				return;
			}
		})();
	}

	nextEvent(timeoutMs = 3000): Promise<ParsedSseEvent> {
		const queued = this.events.shift();
		if (queued) {
			return Promise.resolve(queued);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.waiters.indexOf(onEvent);
				if (idx !== -1) {
					this.waiters.splice(idx, 1);
				}
				reject(new Error("Timed out waiting for SSE event"));
			}, timeoutMs);
			const onEvent = (ev: ParsedSseEvent): void => {
				clearTimeout(timer);
				resolve(ev);
			};
			this.waiters.push(onEvent);
		});
	}

	async waitForEvent(
		predicate: (ev: ParsedSseEvent) => boolean,
		timeoutMs = 3000,
	): Promise<ParsedSseEvent> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error("Timed out waiting for matching SSE event");
			}
			const ev = await this.nextEvent(remaining);
			if (predicate(ev)) {
				return ev;
			}
		}
	}

	close(): void {
		this.controller.abort();
	}
}

interface JsonRpcResponseEnvelope {
	readonly jsonrpc: "2.0";
	readonly id: string | number | null;
	readonly result?: Record<string, unknown>;
	readonly error?: { readonly code: number; readonly message: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAppCommandRequest(value: unknown): value is AppCommandRequest {
	return isRecord(value) && typeof value.requestId === "string" && typeof value.action === "string";
}

function parseToolTextJson(envelope: JsonRpcResponseEnvelope | null): {
	readonly isError: boolean;
	readonly payload: unknown;
} {
	if (!envelope || !envelope.result || !Array.isArray(envelope.result.content)) {
		throw new Error(`Expected tools/call content array: ${JSON.stringify(envelope)}`);
	}
	const first = envelope.result.content[0];
	if (!isRecord(first) || typeof first.text !== "string") {
		throw new Error(`Expected text block in tools/call result: ${JSON.stringify(envelope)}`);
	}
	return {
		isError: envelope.result.isError === true,
		payload: JSON.parse(first.text),
	};
}

describe("rex-graph MCP server, app command bridge, and dev AI chat", () => {
	const tempDirs: string[] = [];
	const runningServers: GraphServerHandle[] = [];
	const openCollectors: SseEventCollector[] = [];
	const auxHttpServers: http.Server[] = [];
	const savedEnv = new Map<string, string | undefined>();

	function setEnvTemp(key: string, value: string | undefined): void {
		if (!savedEnv.has(key)) {
			savedEnv.set(key, process.env[key]);
		}
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	function makeTempDir(prefix: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	async function startTestServer(
		opts?: Omit<GraphServerOptions, "port" | "stateDir" | "rex"> & { stateDir?: string },
	): Promise<{
		readonly baseUrl: string;
		readonly stateDir: string;
		readonly fakeRex: FakeRexHarness;
		readonly handle: GraphServerHandle;
	}> {
		const stateDir = opts?.stateDir ?? makeTempDir("rex-graph-mcp-");
		const fakeRex = createFakeRex();
		const handle = createGraphServer({
			port: 0,
			stateDir,
			rex: fakeRex.adapter,
			...(opts?.devMode !== undefined ? { devMode: opts.devMode } : {}),
			...(opts?.uiDistDir !== undefined ? { uiDistDir: opts.uiDistDir } : {}),
			...(opts?.watchUiDist !== undefined ? { watchUiDist: opts.watchUiDist } : {}),
			...(opts?.opencodeBin !== undefined ? { opencodeBin: opts.opencodeBin } : {}),
			...(opts?.projectRoot !== undefined ? { projectRoot: opts.projectRoot } : {}),
			...(opts?.claudeBin !== undefined ? { claudeBin: opts.claudeBin } : {}),
			...(opts?.devChatProvider !== undefined ? { devChatProvider: opts.devChatProvider } : {}),
		});
		runningServers.push(handle);
		const port = await handle.start();
		return {
			baseUrl: `http://127.0.0.1:${port}`,
			stateDir,
			fakeRex,
			handle,
		};
	}

	async function callMcp(
		baseUrl: string,
		body: Record<string, unknown>,
		opts?: { readonly session?: string; readonly headers?: Record<string, string> },
	): Promise<{ readonly response: Response; readonly json: JsonRpcResponseEnvelope | null }> {
		const query = opts?.session ? `?session=${encodeURIComponent(opts.session)}` : "";
		const response = await fetch(`${baseUrl}/mcp${query}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(opts?.headers ?? {}),
			},
			body: JSON.stringify(body),
		});
		if (response.status === 202) {
			return { response, json: null };
		}
		const json: JsonRpcResponseEnvelope = await response.json();
		return { response, json };
	}

	afterEach(async () => {
		for (const [key, value] of savedEnv.entries()) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		savedEnv.clear();

		while (openCollectors.length > 0) {
			openCollectors.pop()?.close();
		}
		while (auxHttpServers.length > 0) {
			const srv = auxHttpServers.pop();
			if (srv) {
				await new Promise<void>((resolve) => srv.close(() => resolve()));
			}
		}
		while (runningServers.length > 0) {
			const srv = runningServers.pop();
			if (srv) {
				await srv.close();
			}
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("handles MCP Streamable HTTP JSON-RPC 2.0 handshake, metadata, resources, and error codes", async () => {
		const { baseUrl } = await startTestServer();

		const metaRes = await fetch(`${baseUrl}/mcp`);
		expect(metaRes.status).toBe(200);
		expect(metaRes.headers.get("access-control-allow-headers")).toContain("Mcp-Session-Id");
		expect(metaRes.headers.get("access-control-allow-headers")).toContain("x-rex-graph-dev");
		expect(metaRes.headers.get("access-control-allow-headers")).toContain("x-rex-graph-trace-id");
		const meta: {
			name: string;
			protocol: string;
			endpoint: string;
			tools: string[];
		} = await metaRes.json();
		expect(meta.name).toBe("rex-graph");
		expect(meta.protocol).toBe("mcp-streamable-http");
		expect(meta.endpoint).toBe("/mcp");
		expect(meta.tools).toHaveLength(12);

		const init = await callMcp(baseUrl, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
		});
		expect(init.response.status).toBe(200);
		expect(init.json?.result).toEqual({
			protocolVersion: "2025-03-26",
			capabilities: { tools: {}, resources: {} },
			serverInfo: { name: "rex-graph", version: "0.1.0" },
		});

		const notify = await callMcp(baseUrl, {
			jsonrpc: "2.0",
			method: "notifications/initialized",
		});
		expect(notify.response.status).toBe(202);
		expect(await notify.response.text()).toBe("");

		const ping = await callMcp(baseUrl, { jsonrpc: "2.0", id: 2, method: "ping" });
		expect(ping.json?.result).toEqual({});

		const toolsList = await callMcp(baseUrl, { jsonrpc: "2.0", id: 3, method: "tools/list" });
		const listedTools = toolsList.json?.result?.tools;
		expect(Array.isArray(listedTools)).toBe(true);
		const toolNames = Array.isArray(listedTools)
			? listedTools.map((t) => (isRecord(t) ? t.name : null))
			: [];
		expect(toolNames).toEqual([
			"get_app_state",
			"add_thread",
			"update_thread",
			"start_thread",
			"complete_thread",
			"reopen_thread",
			"delete_thread",
			"dock_thread",
			"send_to_thread",
			"report_to_parent",
			"read_thread_output",
			"run_app_action",
		]);

		const resList = await callMcp(baseUrl, { jsonrpc: "2.0", id: 4, method: "resources/list" });
		const listedResources = resList.json?.result?.resources;
		expect(Array.isArray(listedResources)).toBe(true);
		const resourceUris = Array.isArray(listedResources)
			? listedResources.map((r) => (isRecord(r) ? r.uri : null))
			: [];
		expect(resourceUris).toEqual(["rex-graph://sessions", "rex-graph://session/default/state"]);

		const readSessions = await callMcp(baseUrl, {
			jsonrpc: "2.0",
			id: 5,
			method: "resources/read",
			params: { uri: "rex-graph://sessions" },
		});
		const sessionContents = readSessions.json?.result?.contents;
		expect(Array.isArray(sessionContents)).toBe(true);
		if (Array.isArray(sessionContents) && isRecord(sessionContents[0]) && typeof sessionContents[0].text === "string") {
			expect(sessionContents[0].mimeType).toBe("application/json");
			expect(JSON.parse(sessionContents[0].text)).toEqual({ sessions: ["default"] });
		} else {
			throw new Error("Expected resource contents for rex-graph://sessions");
		}

		const readState = await callMcp(baseUrl, {
			jsonrpc: "2.0",
			id: 6,
			method: "resources/read",
			params: { uri: "rex-graph://session/default/state" },
		});
		const stateContents = readState.json?.result?.contents;
		if (Array.isArray(stateContents) && isRecord(stateContents[0]) && typeof stateContents[0].text === "string") {
			const parsedState: unknown = JSON.parse(stateContents[0].text);
			expect(isRecord(parsedState) && isRecord(parsedState.graph)).toBe(true);
		} else {
			throw new Error("Expected resource contents for default session state");
		}

		const unknownMethod = await callMcp(baseUrl, {
			jsonrpc: "2.0",
			id: 7,
			method: "nonexistent/method",
		});
		expect(unknownMethod.json?.error?.code).toBe(-32601);

		const invalidJsonRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{not valid json",
		});
		const invalidJson: JsonRpcResponseEnvelope = await invalidJsonRes.json();
		expect(invalidJson.error?.code).toBe(-32700);
	});

	it("mutates live graph state through add_thread, update_thread, start_thread, complete_thread, get_app_state, dock_thread, and delete_thread", async () => {
		const { baseUrl, stateDir, fakeRex } = await startTestServer();
		const session = "mcp-crud";

		const uiState: UiClientState = {
			rootFilter: "all",
			statusFilter: "active",
			panel: { kind: "closed" },
			selectedEdgeIds: [],
			devMode: true,
			updatedAt: 1700000000000,
		};
		const uiStateRes = await fetch(`${baseUrl}/api/ui-state?session=${session}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(uiState),
		});
		expect(uiStateRes.status).toBe(200);

		const addRoot = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "add_thread",
					arguments: {
						title: "Spec API",
						agent: "claude",
						mode: "discuss",
						prompt: "Draft API spec",
						cwd: stateDir,
					},
				},
			},
			{ session },
		);
		const rootParsed = parseToolTextJson(addRoot.json);
		expect(rootParsed.isError).toBe(false);
		expect(isRecord(rootParsed.payload) && isRecord(rootParsed.payload.node)).toBe(true);
		const rootNodeId =
			isRecord(rootParsed.payload) && isRecord(rootParsed.payload.node) && typeof rootParsed.payload.node.id === "string"
				? rootParsed.payload.node.id
				: "";
		expect(rootNodeId.length).toBeGreaterThan(0);

		const addManualDraft = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 11,
				method: "tools/call",
				params: {
					name: "add_thread",
					arguments: {
						title: "Manual Draft",
						cwd: stateDir,
						autoStart: false,
					},
				},
			},
			{ session },
		);
		const manualDraftParsed = parseToolTextJson(addManualDraft.json);
		expect(manualDraftParsed.isError).toBe(false);
		const manualDraftId =
			isRecord(manualDraftParsed.payload) &&
			isRecord(manualDraftParsed.payload.node) &&
			typeof manualDraftParsed.payload.node.id === "string"
				? manualDraftParsed.payload.node.id
				: "";
		expect(manualDraftId.length).toBeGreaterThan(0);

		const startManual = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 12,
				method: "tools/call",
				params: {
					name: "start_thread",
					arguments: { nodeId: manualDraftId, force: false },
				},
			},
			{ session },
		);
		const startedManualParsed = parseToolTextJson(startManual.json);
		expect(startedManualParsed.isError).toBe(false);
		if (isRecord(startedManualParsed.payload) && isRecord(startedManualParsed.payload.node)) {
			expect(startedManualParsed.payload.node.status).toBe("running");
		}

		const addChild = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "add_thread",
					arguments: {
						title: "Build API",
						agent: "codex",
						mode: "build",
						cwd: stateDir,
						dependsOn: [rootNodeId],
					},
				},
			},
			{ session },
		);
		const childParsed = parseToolTextJson(addChild.json);
		expect(childParsed.isError).toBe(false);
		const childNodeId =
			isRecord(childParsed.payload) && isRecord(childParsed.payload.node) && typeof childParsed.payload.node.id === "string"
				? childParsed.payload.node.id
				: "";
		expect(childNodeId.length).toBeGreaterThan(0);

		const updateChild = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "update_thread",
					arguments: {
						nodeId: childNodeId,
						title: "Build API v2",
						note: "Ready to implement",
						position: { x: 120, y: 240 },
					},
				},
			},
			{ session },
		);
		const updatedParsed = parseToolTextJson(updateChild.json);
		expect(updatedParsed.isError).toBe(false);
		if (isRecord(updatedParsed.payload) && isRecord(updatedParsed.payload.node)) {
			expect(updatedParsed.payload.node.title).toBe("Build API v2");
			expect(updatedParsed.payload.node.note).toBe("Ready to implement");
			expect(updatedParsed.payload.node.position).toEqual({ x: 120, y: 240 });
		}

		const completeRoot = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "complete_thread",
					arguments: {
						nodeId: rootNodeId,
						note: "Spec approved",
					},
				},
			},
			{ session },
		);
		const completedParsed = parseToolTextJson(completeRoot.json);
		expect(completedParsed.isError).toBe(false);
		if (isRecord(completedParsed.payload)) {
			expect(completedParsed.payload.startedIds).toEqual([childNodeId]);
		}

		const reopenRoot = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 13,
				method: "tools/call",
				params: {
					name: "reopen_thread",
					arguments: { nodeId: rootNodeId },
				},
			},
			{ session },
		);
		const reopenedParsed = parseToolTextJson(reopenRoot.json);
		expect(reopenedParsed.isError).toBe(false);
		if (isRecord(reopenedParsed.payload) && isRecord(reopenedParsed.payload.node)) {
			expect(reopenedParsed.payload.node.status).toBe("needs_you");
			expect(reopenedParsed.payload.node.note).toBe("Spec approved");
		}

		const appStateCall = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: { name: "get_app_state", arguments: {} },
			},
			{ session },
		);
		const stateParsed = parseToolTextJson(appStateCall.json);
		expect(stateParsed.isError).toBe(false);
		if (isRecord(stateParsed.payload) && isRecord(stateParsed.payload.graph) && isRecord(stateParsed.payload.views)) {
			expect(stateParsed.payload.uiState).toEqual(uiState);
			expect(isRecord(stateParsed.payload.views[childNodeId])).toBe(true);
		} else {
			throw new Error("Expected graph and views from get_app_state");
		}

		const registerViewRes = await fetch(`${baseUrl}/api/register-view?session=${session}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ windowId: "w-1", graphBlockId: "blk-graph" }),
		});
		expect(registerViewRes.status).toBe(200);

		const dockCall = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 6,
				method: "tools/call",
				params: {
					name: "dock_thread",
					arguments: { nodeId: childNodeId, focus: true },
				},
			},
			{ session },
		);
		const dockParsed = parseToolTextJson(dockCall.json);
		expect(dockParsed.isError).toBe(false);
		expect(fakeRex.docked).toHaveLength(1);

		const undockCall = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 7,
				method: "tools/call",
				params: {
					name: "dock_thread",
					arguments: { nodeId: null },
				},
			},
			{ session },
		);
		expect(parseToolTextJson(undockCall.json).isError).toBe(false);
		expect(fakeRex.undocked).toHaveLength(1);

		const deleteCall = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 8,
				method: "tools/call",
				params: {
					name: "delete_thread",
					arguments: { nodeId: childNodeId },
				},
			},
			{ session },
		);
		const deleteParsed = parseToolTextJson(deleteCall.json);
		expect(deleteParsed.isError).toBe(false);
		expect(fakeRex.closedBlocks).toHaveLength(1);

		const finalGraph: GraphState = await (
			await fetch(`${baseUrl}/api/graph?session=${session}`)
		).json();
		expect(finalGraph.nodes.map((n) => n.id)).toEqual([rootNodeId, manualDraftId]);
	});

	it("bridges run_app_action over SSE app_command events and enforces dev mode for eval_js", async () => {
		setEnvTemp("REX_GRAPH_DEV", undefined);
		const { baseUrl } = await startTestServer({ devMode: false });
		const session = "bridge-sess";

		const noClientCall = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "run_app_action",
					arguments: { action: "fit_view" },
				},
			},
			{ session },
		);
		const noClientParsed = parseToolTextJson(noClientCall.json);
		expect(noClientParsed.isError).toBe(true);

		const collector = new SseEventCollector();
		openCollectors.push(collector);
		await collector.connect(`${baseUrl}/api/events?session=${session}`);
		const initialFrame = await collector.nextEvent();
		expect(initialFrame.event).toBe("message");

		const filterPromise = callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "run_app_action",
					arguments: {
						action: "set_status_filter",
						payload: { status: "needs_you" },
					},
				},
			},
			{ session },
		);

		const cmdEvent = await collector.waitForEvent((ev) => ev.event === "app_command");
		expect(cmdEvent.event).toBe("app_command");
		if (!isAppCommandRequest(cmdEvent.data)) {
			throw new Error(`Expected AppCommandRequest over SSE, got ${JSON.stringify(cmdEvent.data)}`);
		}
		expect(cmdEvent.data.action).toBe("set_status_filter");
		expect(cmdEvent.data.payload).toEqual({ status: "needs_you" });

		const ackPayload: AppCommandResult = {
			requestId: cmdEvent.data.requestId,
			ok: true,
			result: { activeFilter: "needs_you" },
		};
		const ackRes = await fetch(`${baseUrl}/api/app-command-result?session=${session}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(ackPayload),
		});
		expect(ackRes.status).toBe(200);

		const filterResult = await filterPromise;
		const filterParsed = parseToolTextJson(filterResult.json);
		expect(filterParsed.isError).toBe(false);
		expect(filterParsed.payload).toEqual(ackPayload);

		const rejectedEval = await callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "run_app_action",
					arguments: { action: "eval_js", code: "1 + 1" },
				},
			},
			{ session },
		);
		const rejectedParsed = parseToolTextJson(rejectedEval.json);
		expect(rejectedParsed.isError).toBe(true);

		const evalPromise = callMcp(
			baseUrl,
			{
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "run_app_action",
					arguments: { action: "eval_js", code: "2 + 2" },
				},
			},
			{ session, headers: { "x-rex-graph-dev": "1" } },
		);

		const evalEvent = await collector.nextEvent();
		expect(evalEvent.event).toBe("app_command");
		if (!isAppCommandRequest(evalEvent.data)) {
			throw new Error("Expected eval_js AppCommandRequest");
		}
		expect(evalEvent.data.action).toBe("eval_js");
		expect(evalEvent.data.code).toBe("2 + 2");

		const evalAck: AppCommandResult = {
			requestId: evalEvent.data.requestId,
			ok: true,
			result: 4,
		};
		await fetch(`${baseUrl}/api/app-command-result?session=${session}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(evalAck),
		});

		const evalResult = await evalPromise;
		const evalParsed = parseToolTextJson(evalResult.json);
		expect(evalParsed.isError).toBe(false);
		expect(evalParsed.payload).toEqual(evalAck);
	});

	it("gates /api/dev/chat on dev mode, embeds live state in claude CLI prompt, and captures traced MCP tool calls", async () => {
		setEnvTemp("ANTHROPIC_API_KEY", undefined);
		setEnvTemp("OPENAI_API_KEY", undefined);
		setEnvTemp("REX_GRAPH_DEV", undefined);

		const stubDir = makeTempDir("rex-graph-claude-stub-");
		const capturedPromptPath = path.join(stubDir, "prompt.txt");
		const claudeStubPath = path.join(stubDir, "claude");
		const stubScript = [
			`#!${process.execPath}`,
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			'const pIdx = args.indexOf("-p");',
			'const cfgIdx = args.indexOf("--mcp-config");',
			'const prompt = pIdx >= 0 ? args[pIdx + 1] : "";',
			'const mcpCfg = cfgIdx >= 0 ? JSON.parse(args[cfgIdx + 1]) : {};',
			`fs.writeFileSync(${JSON.stringify(capturedPromptPath)}, prompt, "utf8");`,
			'const serverCfg = mcpCfg.mcpServers && mcpCfg.mcpServers["rex-graph"];',
			"(async () => {",
			"  const res = await fetch(serverCfg.url, {",
			'    method: "POST",',
			'    headers: { "Content-Type": "application/json", ...serverCfg.headers },',
			"    body: JSON.stringify({",
			'      jsonrpc: "2.0",',
			"      id: 99,",
			'      method: "tools/call",',
			"      params: {",
			'        name: "add_thread",',
			'        arguments: { title: "Follow-up from Claude", autoStart: false },',
			"      },",
			"    }),",
			"  });",
			"  if (!res.ok) { process.exit(2); }",
			'  process.stdout.write(JSON.stringify({ result: "Added follow-up thread via MCP." }));',
			"})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });",
		].join("\n");
		fs.writeFileSync(claudeStubPath, stubScript, { mode: 0o755 });

		const { baseUrl, stateDir } = await startTestServer({
			devMode: false,
			claudeBin: claudeStubPath,
		});
		const session = "dev-chat-sess";

		const forbiddenRes = await fetch(`${baseUrl}/api/dev/chat?session=${session}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
		});
		expect(forbiddenRes.status).toBe(403);

		const createNodeRes = await fetch(`${baseUrl}/api/nodes?session=${session}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Existing Root Thread",
				cwd: stateDir,
				autoStart: false,
			}),
		});
		expect(createNodeRes.status).toBe(201);

		const uiState: UiClientState = {
			rootFilter: "root-only",
			statusFilter: "waiting",
			panel: { kind: "compose", dependsOn: [] },
			selectedEdgeIds: ["e-1"],
			devMode: true,
			updatedAt: 1700000001234,
		};

		const chatRes = await fetch(`${baseUrl}/api/dev/chat?session=${session}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-rex-graph-dev": "1",
			},
			body: JSON.stringify({
				messages: [{ role: "user", content: "Please add a follow-up thread." }],
				uiState,
			}),
		});
		expect(chatRes.status).toBe(200);
		const chatPayload: DevChatResponse = await chatRes.json();

		expect(chatPayload.provider).toBe("claude-cli");
		expect(chatPayload.reply).toBe("Added follow-up thread via MCP.");
		expect(chatPayload.toolCalls).toHaveLength(1);
		expect(chatPayload.toolCalls[0]?.name).toBe("add_thread");
		expect(chatPayload.graph.nodes.map((n) => n.title)).toEqual([
			"Existing Root Thread",
			"Follow-up from Claude",
		]);

		const capturedPrompt = fs.readFileSync(capturedPromptPath, "utf8");
		expect(capturedPrompt).toContain("Existing Root Thread");
		expect(capturedPrompt).toContain('"rootFilter": "root-only"');
		expect(capturedPrompt).toContain('"statusFilter": "waiting"');
		expect(capturedPrompt).toContain("Please add a follow-up thread.");
	});

	it("executes a multi-turn OpenAI-compatible tool-calling loop via OPENAI_API_KEY and REX_GRAPH_OPENAI_BASE_URL", async () => {
		setEnvTemp("ANTHROPIC_API_KEY", undefined);
		setEnvTemp("REX_GRAPH_DEV", undefined);

		let round = 0;
		const receivedRequests: Array<Record<string, unknown>> = [];
		const openAiStub = http.createServer((req, res) => {
			if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
				res.writeHead(404);
				res.end();
				return;
			}
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				if (isRecord(parsed)) {
					receivedRequests.push(parsed);
				}
				round += 1;

				if (round === 1) {
					const body = JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: null,
									tool_calls: [
										{
											id: "call_add_1",
											type: "function",
											function: {
												name: "add_thread",
												arguments: JSON.stringify({
													title: "OpenAI Planned Task",
													autoStart: false,
												}),
											},
										},
									],
								},
							},
						],
					});
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(body);
					return;
				}

				if (round === 2) {
					let createdNodeId = "";
					if (isRecord(parsed) && Array.isArray(parsed.messages)) {
						const toolMsg = parsed.messages.find(
							(m) => isRecord(m) && m.role === "tool" && m.tool_call_id === "call_add_1",
						);
						if (isRecord(toolMsg) && typeof toolMsg.content === "string") {
							const toolResult: unknown = JSON.parse(toolMsg.content);
							if (
								isRecord(toolResult) &&
								isRecord(toolResult.node) &&
								typeof toolResult.node.id === "string"
							) {
								createdNodeId = toolResult.node.id;
							}
						}
					}
					const body = JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: null,
									tool_calls: [
										{
											id: "call_update_2",
											type: "function",
											function: {
												name: "update_thread",
												arguments: JSON.stringify({
													nodeId: createdNodeId,
													note: "Annotated in round 2",
												}),
											},
										},
									],
								},
							},
						],
					});
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(body);
					return;
				}

				const body = JSON.stringify({
					choices: [
						{
							message: {
								role: "assistant",
								content: "Created and annotated OpenAI Planned Task.",
							},
						},
					],
				});
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(body);
			});
		});
		auxHttpServers.push(openAiStub);

		const openAiPort = await new Promise<number>((resolve, reject) => {
			openAiStub.once("error", reject);
			openAiStub.listen(0, "127.0.0.1", () => {
				const addr = openAiStub.address();
				if (addr && typeof addr === "object") {
					resolve(addr.port);
				} else {
					reject(new Error("Failed to bind stub OpenAI server"));
				}
			});
		});

		setEnvTemp("OPENAI_API_KEY", "test-openai-key");
		setEnvTemp("REX_GRAPH_OPENAI_BASE_URL", `http://127.0.0.1:${openAiPort}/v1`);

		const { baseUrl } = await startTestServer({ devMode: true });
		const chatRes = await fetch(`${baseUrl}/api/dev/chat?session=openai-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				messages: [{ role: "user", content: "Create a task and add a note." }],
			}),
		});
		expect(chatRes.status).toBe(200);
		const payload: DevChatResponse = await chatRes.json();

		expect(payload.provider).toBe("openai");
		expect(payload.reply).toBe("Created and annotated OpenAI Planned Task.");
		expect(payload.toolCalls.map((t) => t.name)).toEqual(["add_thread", "update_thread"]);
		expect(payload.graph.nodes).toHaveLength(1);
		expect(payload.graph.nodes[0]?.title).toBe("OpenAI Planned Task");
		expect(payload.graph.nodes[0]?.note).toBe("Annotated in round 2");
		expect(receivedRequests).toHaveLength(3);
	});

	it("lists opencode models and drives opencode run with model selection, session continuity, and tool traces", async () => {
		setEnvTemp("ANTHROPIC_API_KEY", undefined);
		setEnvTemp("OPENAI_API_KEY", undefined);

		const projectRoot = makeTempDir("rex-graph-opencode-proj-");
		const binDir = makeTempDir("rex-graph-opencode-bin-");
		const argsLogPath = path.join(binDir, "opencode-calls.jsonl");
		const opencodeStubPath = path.join(binDir, "opencode");

		const stubScript = [
			`#!${process.execPath}`,
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			`fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");`,
			'if (args[0] === "models") {',
			'  process.stdout.write("claude-agent/sonnet\\ngoogle-ai-plan/gemini-4-neon\\nopenai/gpt-6.3-astra\\n");',
			"  process.exit(0);",
			"}",
			'if (args[0] === "run") {',
			'  const sessionIdx = args.indexOf("--session");',
			'  const sid = sessionIdx !== -1 ? args[sessionIdx + 1] : "ses_oc_test_1";',
			'  process.stdout.write(JSON.stringify({ type: "step_start", sessionID: sid, part: { type: "step-start" } }) + "\\n");',
			'  process.stdout.write(JSON.stringify({ type: "tool_use", sessionID: sid, part: { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "src/ui/styles.css" }, output: "Edited styles.css" } } }) + "\\n");',
			'  process.stdout.write(JSON.stringify({ type: "text", sessionID: sid, part: { type: "text", text: "Updated card padding in styles.css." } }) + "\\n");',
			'  process.stdout.write(JSON.stringify({ type: "step_finish", sessionID: sid, part: { type: "step-finish", reason: "stop" } }) + "\\n");',
			"  process.exit(0);",
			"}",
			"process.exit(1);",
		].join("\n");
		fs.writeFileSync(opencodeStubPath, stubScript, { mode: 0o755 });

		const { baseUrl } = await startTestServer({
			opencodeBin: opencodeStubPath,
			projectRoot,
		});

		const modelsRes = await fetch(`${baseUrl}/api/dev/models`);
		expect(modelsRes.status).toBe(200);
		const modelsPayload = await modelsRes.json();
		expect(modelsPayload).toEqual({
			models: ["claude-agent/sonnet", "google-ai-plan/gemini-4-neon", "openai/gpt-6.3-astra"],
			defaultModel: "claude-agent/sonnet",
		});

		const chatRes1 = await fetch(`${baseUrl}/api/dev/chat?session=oc-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "google-ai-plan/gemini-4-neon",
				messages: [{ role: "user", content: "Make the cards tighter" }],
			}),
		});
		expect(chatRes1.status).toBe(200);
		const first: DevChatResponse = await chatRes1.json();
		expect(first.provider).toBe("opencode");
		expect(first.model).toBe("google-ai-plan/gemini-4-neon");
		expect(first.opencodeSessionId).toBe("ses_oc_test_1");
		expect(first.reply).toBe("Updated card padding in styles.css.");
		expect(first.toolCalls).toEqual([
			{
				name: "edit",
				args: { filePath: "src/ui/styles.css" },
				result: "Edited styles.css",
			},
		]);

		const chatRes2 = await fetch(`${baseUrl}/api/dev/chat?session=oc-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "openai/gpt-6.3-astra",
				opencodeSessionId: first.opencodeSessionId,
				messages: [
					{ role: "user", content: "Make the cards tighter" },
					{ role: "assistant", content: first.reply },
					{ role: "user", content: "Now adjust the border radius" },
				],
			}),
		});
		expect(chatRes2.status).toBe(200);
		const second: DevChatResponse = await chatRes2.json();
		expect(second.opencodeSessionId).toBe("ses_oc_test_1");

		const recorded = fs
			.readFileSync(argsLogPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(recorded[1]?.cwd).toBe(fs.realpathSync(projectRoot));
		expect(recorded[1]?.args).toContain("--model");
		expect(recorded[1]?.args).toContain("google-ai-plan/gemini-4-neon");
		expect(recorded[1]?.args).toContain("--auto");
		expect(recorded[1]?.args.at(-1)).toContain(projectRoot);
		expect(recorded[2]?.args).toContain("--session");
		expect(recorded[2]?.args).toContain("ses_oc_test_1");
		expect(recorded[2]?.args).toContain("openai/gpt-6.3-astra");

		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const pngDataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;
		const imgChatRes = await fetch(`${baseUrl}/api/dev/chat?session=oc-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "claude-agent/sonnet",
				messages: [{ role: "user", content: "Fix this spacing" }],
				images: [{ name: "shot.png", mimeType: "image/png", dataUrl: pngDataUrl }],
			}),
		});
		expect(imgChatRes.status).toBe(200);

		const recordedWithImg = fs
			.readFileSync(argsLogPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const imgCallArgs: string[] = recordedWithImg[3]?.args ?? [];
		const fileFlagIndex = imgCallArgs.indexOf("--file");
		expect(fileFlagIndex).toBeGreaterThan(-1);
		const savedImagePath = imgCallArgs[fileFlagIndex + 1] ?? "";
		expect(savedImagePath.endsWith(".png")).toBe(true);
		expect(fs.readFileSync(savedImagePath).equals(pngBytes)).toBe(true);

		const badImgRes = await fetch(`${baseUrl}/api/dev/chat?session=oc-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				messages: [{ role: "user", content: "Bad file" }],
				images: [{ name: "note.txt", mimeType: "text/plain", dataUrl: "data:text/plain;base64,aGk=" }],
			}),
		});
		expect(badImgRes.status).toBe(400);

		const streamRes = await fetch(`${baseUrl}/api/dev/chat?session=oc-sess&stream=1`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			},
			body: JSON.stringify({
				model: "claude-agent/sonnet",
				messages: [{ role: "user", content: "Stream progress" }],
			}),
		});
		expect(streamRes.status).toBe(200);
		expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
		const streamBody = await streamRes.text();
		const events = streamBody
			.split("\n\n")
			.map((block) => block.trim())
			.filter((block) => block.startsWith("data:"))
			.map((block) => JSON.parse(block.slice(5).trim()));
		expect(events.some((ev) => ev.kind === "status" && ev.phase === "starting")).toBe(true);
		expect(events.some((ev) => ev.kind === "status" && ev.phase === "thinking")).toBe(true);
		expect(
			events.some(
				(ev) => ev.kind === "status" && ev.phase === "tool" && ev.label === "Editing styles.css",
			),
		).toBe(true);
		expect(events.some((ev) => ev.kind === "tool" && ev.trace?.name === "edit")).toBe(true);
		expect(events.some((ev) => ev.kind === "status" && ev.phase === "generating")).toBe(true);
		expect(events.some((ev) => ev.kind === "text" && ev.delta.includes("Updated card padding"))).toBe(
			true,
		);
		expect(events.at(-1)?.kind).toBe("done");
	});

	it("persists dev chat across restarts, syncs dev_chat across different graph tabs, and broadcasts ui_version on dist updates", async () => {
		const sharedStateDir = makeTempDir("rex-graph-persist-state-");
		const uiDistDir = makeTempDir("rex-graph-ui-dist-");
		fs.writeFileSync(
			path.join(uiDistDir, "index.html"),
			'<!doctype html><html><head><script type="module" src="/assets/index-aaa.js"></script><link rel="stylesheet" href="/assets/index-111.css"></head></html>',
		);

		const server1 = await startTestServer({
			stateDir: sharedStateDir,
			uiDistDir,
			watchUiDist: true,
			devChatProvider: async () => ({
				reply: "Persisted reply across tabs.",
				provider: "opencode",
				toolCalls: [],
			}),
		});

		const sseTabA = new SseEventCollector();
		openCollectors.push(sseTabA);
		await sseTabA.connect(`${server1.baseUrl}/api/events?session=tab-session-a`);

		const sseTabB = new SseEventCollector();
		openCollectors.push(sseTabB);
		await sseTabB.connect(`${server1.baseUrl}/api/events?session=tab-session-b`);

		await sseTabA.waitForEvent((ev) => ev.event === "dev_chat");
		await sseTabB.waitForEvent((ev) => ev.event === "dev_chat");
		const initialUiEv = await sseTabB.waitForEvent((ev) => ev.event === "ui_version");
		expect(initialUiEv.data).toEqual({
			jsSrc: "/assets/index-aaa.js",
			cssHref: "/assets/index-111.css",
		});

		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const pngDataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;
		const postRes = await fetch(`${server1.baseUrl}/api/dev/chat?session=tab-session-a`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "claude-agent/sonnet",
				messages: [{ role: "user", content: "Sync this across tabs" }],
				images: [{ name: "snap.png", mimeType: "image/png", dataUrl: pngDataUrl }],
			}),
		});
		expect(postRes.status).toBe(200);

		const syncedOnTabB = await sseTabB.waitForEvent((ev) => {
			if (ev.event !== "dev_chat" || !isRecord(ev.data)) {
				return false;
			}
			const run = isRecord(ev.data.run) ? ev.data.run : null;
			return Array.isArray(ev.data.entries) && ev.data.entries.length === 2 && run?.running === false;
		});
		const syncedState = isRecord(syncedOnTabB.data) ? syncedOnTabB.data : {};
		expect(syncedState.model).toBe("claude-agent/sonnet");
		const syncedEntries = Array.isArray(syncedState.entries) ? syncedState.entries : [];
		const firstEntry = isRecord(syncedEntries[0]) ? syncedEntries[0] : {};
		const secondEntry = isRecord(syncedEntries[1]) ? syncedEntries[1] : {};
		expect(firstEntry.content).toBe("Sync this across tabs");
		const firstImages = Array.isArray(firstEntry.images) ? firstEntry.images : [];
		expect(firstImages).toHaveLength(1);
		expect(secondEntry.content).toBe("Persisted reply across tabs.");

		const firstImage = isRecord(firstImages[0]) ? firstImages[0] : {};
		const attachmentUrl = typeof firstImage.url === "string" ? firstImage.url : "";
		expect(attachmentUrl.startsWith("/api/dev/attachments/")).toBe(true);
		const attachmentRes = await fetch(`${server1.baseUrl}${attachmentUrl}`);
		expect(attachmentRes.status).toBe(200);
		expect(attachmentRes.headers.get("content-type")).toBe("image/png");
		expect(Buffer.from(await attachmentRes.arrayBuffer()).equals(pngBytes)).toBe(true);

		fs.writeFileSync(
			path.join(uiDistDir, "index.html"),
			'<!doctype html><html><head><script type="module" src="/assets/index-aaa.js"></script><link rel="stylesheet" href="/assets/index-222.css"></head></html>',
		);
		const cssUpdateEv = await sseTabB.waitForEvent((ev) => {
			if (ev.event !== "ui_version" || !isRecord(ev.data)) {
				return false;
			}
			return ev.data.cssHref === "/assets/index-222.css";
		});
		expect(cssUpdateEv.data).toEqual({
			jsSrc: "/assets/index-aaa.js",
			cssHref: "/assets/index-222.css",
		});

		sseTabA.close();
		sseTabB.close();
		await server1.handle.close();

		const server2 = await startTestServer({
			stateDir: sharedStateDir,
			uiDistDir,
		});
		const reloadedRes = await fetch(`${server2.baseUrl}/api/dev/chat`);
		expect(reloadedRes.status).toBe(200);
		const reloadedState = await reloadedRes.json();
		expect(reloadedState.entries).toHaveLength(2);
		expect(reloadedState.entries[0]?.content).toBe("Sync this across tabs");
		expect(reloadedState.entries[1]?.content).toBe("Persisted reply across tabs.");
		expect(reloadedState.model).toBe("claude-agent/sonnet");

		const clearRes = await fetch(`${server2.baseUrl}/api/dev/chat`, { method: "DELETE" });
		expect(clearRes.status).toBe(200);
		const clearedState = await clearRes.json();
		expect(clearedState.entries).toEqual([]);
	});
});
