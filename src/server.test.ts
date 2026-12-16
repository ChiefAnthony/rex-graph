import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type DiscoveredRexAgent,
	type DockBlockBesideGraphOptions,
	type RexAdapter,
	type RexEventSubscription,
	type RexSessionEvent,
	type SpawnDetachedAgentOptions,
	type UndockGraphWindowOptions,
	buildRexEnv,
	createLiveRexAdapter,
	detectAgentFromProcessPayload,
	formatDiscoveredAgentTitle,
} from "./rex.js";
import { type GraphServerHandle, createGraphServer } from "./server.js";
import type {
	GraphResponse,
	GraphState,
	HealthResponse,
	MarkDoneResponse,
	NodeMutationResponse,
} from "./types.js";

interface FakeRexHarness {
	readonly adapter: RexAdapter;
	readonly spawned: SpawnDetachedAgentOptions[];
	readonly docked: DockBlockBesideGraphOptions[];
	readonly undocked: UndockGraphWindowOptions[];
	readonly closedBlocks: Array<{ readonly sessionId: string; readonly blockId: string }>;
	readonly liveBlocks: Set<string>;
	emit(sessionId: string, event: RexSessionEvent): void;
}

function createFakeRex(): FakeRexHarness {
	const spawned: SpawnDetachedAgentOptions[] = [];
	const docked: DockBlockBesideGraphOptions[] = [];
	const undocked: UndockGraphWindowOptions[] = [];
	const closedBlocks: Array<{ readonly sessionId: string; readonly blockId: string }> = [];
	const liveBlocks = new Set<string>();
	const listeners = new Map<string, Set<(ev: RexSessionEvent) => void>>();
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
			sessionId: string,
			onEvent: (ev: RexSessionEvent) => void,
		): RexEventSubscription {
			let set = listeners.get(sessionId);
			if (!set) {
				set = new Set();
				listeners.set(sessionId, set);
			}
			set.add(onEvent);
			return {
				close(): void {
					set?.delete(onEvent);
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
		liveBlocks,
		emit(sessionId: string, event: RexSessionEvent): void {
			const set = listeners.get(sessionId);
			if (!set) {
				return;
			}
			for (const listener of set) {
				listener(event);
			}
		},
	};
}

class SseFrameCollector {
	private readonly frames: GraphState[] = [];
	private readonly waiters: Array<(frame: GraphState) => void> = [];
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
						const lines = rawChunk.split("\n");
						const hasCustomEvent = lines.some((line) => line.startsWith("event:"));
						if (!hasCustomEvent) {
							for (const line of lines) {
								if (line.startsWith("data: ")) {
									const parsed: GraphState = JSON.parse(line.slice("data: ".length));
									const waiter = this.waiters.shift();
									if (waiter) {
										waiter(parsed);
									} else {
										this.frames.push(parsed);
									}
								}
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

	nextFrame(timeoutMs = 3000): Promise<GraphState> {
		const queued = this.frames.shift();
		if (queued) {
			return Promise.resolve(queued);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const index = this.waiters.indexOf(onFrame);
				if (index !== -1) {
					this.waiters.splice(index, 1);
				}
				reject(new Error("Timed out waiting for SSE frame"));
			}, timeoutMs);
			const onFrame = (frame: GraphState): void => {
				clearTimeout(timer);
				resolve(frame);
			};
			this.waiters.push(onFrame);
		});
	}

	close(): void {
		this.controller.abort();
	}
}

describe("rex-graph HTTP/SSE server", () => {
	const tempDirs: string[] = [];
	const runningServers: GraphServerHandle[] = [];
	const openCollectors: SseFrameCollector[] = [];

	function makeTempDir(prefix: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	async function startTestServer(opts?: {
		stateDir?: string;
		uiDistDir?: string;
		rex?: RexAdapter;
	}): Promise<{
		readonly baseUrl: string;
		readonly stateDir: string;
		readonly fakeRex: FakeRexHarness;
		readonly handle: GraphServerHandle;
	}> {
		const stateDir = opts?.stateDir ?? makeTempDir("rex-graph-state-");
		const fakeRex = createFakeRex();
		const handle = createGraphServer({
			port: 0,
			stateDir,
			uiDistDir: opts?.uiDistDir,
			rex: opts?.rex ?? fakeRex.adapter,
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

	afterEach(async () => {
		while (openCollectors.length > 0) {
			openCollectors.pop()?.close();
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

	it("auto-starts root nodes, holds dependent children in draft until done, and injects parent notes into child brief", async () => {
		const { baseUrl, stateDir, fakeRex } = await startTestServer();

		const healthRes = await fetch(`${baseUrl}/api/health`);
		expect(healthRes.status).toBe(200);
		const health: HealthResponse = await healthRes.json();
		expect(health.ok).toBe(true);
		expect(health.pid).toBe(process.pid);

		const createRootRes = await fetch(`${baseUrl}/api/nodes?session=sess-1`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Design schema",
				agent: "claude",
				mode: "discuss",
				prompt: "Agree on API schema.",
				cwd: stateDir,
			}),
		});
		expect(createRootRes.status).toBe(201);
		const rootCreated: NodeMutationResponse = await createRootRes.json();
		expect(rootCreated.node.status).toBe("running");
		expect(rootCreated.node.blockId).toBe("blk-1");
		expect(fakeRex.spawned).toHaveLength(1);

		const createChildRes = await fetch(`${baseUrl}/api/nodes?session=sess-1`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Implement endpoint",
				agent: "codex",
				mode: "build",
				prompt: "Build endpoint from upstream schema.",
				cwd: stateDir,
				dependsOn: [rootCreated.node.id],
			}),
		});
		expect(createChildRes.status).toBe(201);
		const childCreated: NodeMutationResponse = await createChildRes.json();
		expect(childCreated.node.status).toBe("draft");
		expect(childCreated.node.blockId).toBeNull();
		expect(fakeRex.spawned).toHaveLength(1);

		const prematureStartRes = await fetch(
			`${baseUrl}/api/nodes/${childCreated.node.id}/start?session=sess-1`,
			{ method: "POST" },
		);
		expect(prematureStartRes.status).toBe(400);

		const doneRes = await fetch(
			`${baseUrl}/api/nodes/${rootCreated.node.id}/done?session=sess-1`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ note: "Schema v1" }),
			},
		);
		expect(doneRes.status).toBe(200);
		const donePayload: MarkDoneResponse = await doneRes.json();
		expect(donePayload.node.status).toBe("done");
		expect(donePayload.node.note).toBe("Schema v1");
		expect(donePayload.startedIds).toEqual([childCreated.node.id]);
		expect(fakeRex.spawned).toHaveLength(2);

		const updatedChild = donePayload.graph.nodes.find((n) => n.id === childCreated.node.id);
		expect(updatedChild?.status).toBe("running");
		expect(updatedChild?.blockId).toBe("blk-2");

		const childBriefPath = path.join(stateDir, "briefs", `${childCreated.node.id}.md`);
		const childBrief = fs.readFileSync(childBriefPath, "utf8");
		expect(childBrief).toContain("Implement endpoint");
		expect(childBrief).toContain("Mode: build");
		expect(childBrief).toContain("Schema v1");
		expect(childBrief).toContain("rex-graph done --note");
		expect(childBrief).not.toContain("rex-graph report");

		const persistedSessionPath = path.join(stateDir, "sessions", "sess-1.json");
		expect(fs.existsSync(persistedSessionPath)).toBe(true);

		const reopenRes = await fetch(
			`${baseUrl}/api/nodes/${rootCreated.node.id}/reopen?session=sess-1`,
			{ method: "POST" },
		);
		expect(reopenRes.status).toBe(200);
		const reopened: NodeMutationResponse = await reopenRes.json();
		expect(reopened.node.status).toBe("needs_you");
		expect(reopened.node.note).toBe("Schema v1");

		const reopenNotDoneRes = await fetch(
			`${baseUrl}/api/nodes/${childCreated.node.id}/reopen?session=sess-1`,
			{ method: "POST" },
		);
		expect(reopenNotDoneRes.status).toBe(400);
	});

	it("rejects dependency cycles with HTTP 400 on PATCH /api/nodes/:id while permitting valid DAG updates", async () => {
		const { baseUrl, stateDir } = await startTestServer();

		const makeDraftNode = async (title: string, dependsOn: string[] = []): Promise<string> => {
			const res = await fetch(`${baseUrl}/api/nodes`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title,
					cwd: stateDir,
					autoStart: false,
					dependsOn,
					position: { x: 10, y: 20 },
				}),
			});
			expect(res.status).toBe(201);
			const payload: NodeMutationResponse = await res.json();
			return payload.node.id;
		};

		const nodeA = await makeDraftNode("Node A");
		const nodeB = await makeDraftNode("Node B", [nodeA]);
		const nodeC = await makeDraftNode("Node C", [nodeB]);

		const selfCycleRes = await fetch(`${baseUrl}/api/nodes/${nodeA}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dependsOn: [nodeA] }),
		});
		expect(selfCycleRes.status).toBe(400);

		const transitiveCycleRes = await fetch(`${baseUrl}/api/nodes/${nodeA}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dependsOn: [nodeC] }),
		});
		expect(transitiveCycleRes.status).toBe(400);

		const diamondPatchRes = await fetch(`${baseUrl}/api/nodes/${nodeC}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ dependsOn: [nodeA, nodeB], position: null }),
		});
		expect(diamondPatchRes.status).toBe(200);
		const diamondPayload: NodeMutationResponse = await diamondPatchRes.json();
		expect(diamondPayload.node.dependsOn).toEqual([nodeA, nodeB]);
		expect("position" in diamondPayload.node).toBe(false);
	});

	it("docks Node A beside graphBlockId, swaps to Node B, and undocks when nodeId is null", async () => {
		const { baseUrl, stateDir, fakeRex } = await startTestServer();

		const createNode = async (title: string) => {
			const res = await fetch(`${baseUrl}/api/nodes?session=dock-sess`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title, cwd: stateDir }),
			});
			expect(res.status).toBe(201);
			const data: NodeMutationResponse = await res.json();
			return data.node;
		};

		const nodeA = await createNode("Thread A");
		const nodeB = await createNode("Thread B");

		const missingGraphBlockRes = await fetch(`${baseUrl}/api/dock?session=dock-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ nodeId: nodeA.id }),
		});
		expect(missingGraphBlockRes.status).toBe(400);

		const registerRes = await fetch(`${baseUrl}/api/register-view?session=dock-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ windowId: "win-main", graphBlockId: "blk-graph" }),
		});
		expect(registerRes.status).toBe(200);

		const dockARes = await fetch(`${baseUrl}/api/dock?session=dock-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ nodeId: nodeA.id, focus: true }),
		});
		expect(dockARes.status).toBe(200);
		const dockAPayload: GraphResponse = await dockARes.json();
		expect(dockAPayload.graph.view.dockedNodeId).toBe(nodeA.id);
		expect(fakeRex.docked).toHaveLength(1);
		const expectedManaged = new Set([nodeA.blockId ?? "", nodeB.blockId ?? ""]);
		expect(fakeRex.docked[0]).toEqual({
			sessionId: "dock-sess",
			windowId: "win-main",
			graphBlockId: "blk-graph",
			targetBlockId: nodeA.blockId,
			focus: true,
			managedBlockIds: expectedManaged,
		});

		const dockBRes = await fetch(`${baseUrl}/api/dock?session=dock-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ nodeId: nodeB.id, focus: false }),
		});
		expect(dockBRes.status).toBe(200);
		const dockBPayload: GraphResponse = await dockBRes.json();
		expect(dockBPayload.graph.view.dockedNodeId).toBe(nodeB.id);
		expect(fakeRex.docked).toHaveLength(2);
		expect(fakeRex.docked[1]).toEqual({
			sessionId: "dock-sess",
			windowId: "win-main",
			graphBlockId: "blk-graph",
			targetBlockId: nodeB.blockId,
			focus: false,
			managedBlockIds: expectedManaged,
		});

		const undockRes = await fetch(`${baseUrl}/api/dock?session=dock-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ nodeId: null }),
		});
		expect(undockRes.status).toBe(200);
		const undockPayload: GraphResponse = await undockRes.json();
		expect(undockPayload.graph.view.dockedNodeId).toBeNull();
		expect(fakeRex.undocked).toEqual([
			{
				sessionId: "dock-sess",
				windowId: "win-main",
				graphBlockId: "blk-graph",
				managedBlockIds: expectedManaged,
			},
		]);

		const deleteBRes = await fetch(
			`${baseUrl}/api/nodes/${nodeB.id}?session=dock-sess`,
			{ method: "DELETE" },
		);
		expect(deleteBRes.status).toBe(200);
		expect(fakeRex.closedBlocks).toEqual([
			{ sessionId: "dock-sess", blockId: nodeB.blockId ?? "" },
		]);
	});

	it("transitions working -> running and idle/blocked/block_closed -> needs_you while streaming SSE updates", async () => {
		const { baseUrl, stateDir, fakeRex } = await startTestServer();

		const collector = new SseFrameCollector();
		openCollectors.push(collector);
		await collector.connect(`${baseUrl}/api/events?session=sse-sess`);

		const initialFrame = await collector.nextFrame();
		expect(initialFrame.sessionId).toBe("sse-sess");
		expect(initialFrame.nodes).toHaveLength(0);

		const createRes = await fetch(`${baseUrl}/api/nodes?session=sse-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Live agent", cwd: stateDir }),
		});
		expect(createRes.status).toBe(201);
		const created: NodeMutationResponse = await createRes.json();
		const blockId = created.node.blockId;
		if (!blockId) {
			throw new Error("Expected spawned blockId");
		}

		const afterCreateFrame = await collector.nextFrame();
		expect(afterCreateFrame.nodes[0]?.status).toBe("running");

		fakeRex.emit("sse-sess", { kind: "program_status", blockId, state: "idle" });
		const graphAfterStartupIdle: GraphState = await (
			await fetch(`${baseUrl}/api/graph?session=sse-sess`)
		).json();
		expect(graphAfterStartupIdle.nodes[0]?.status).toBe("running");

		fakeRex.emit("sse-sess", { kind: "program_status", blockId, state: "blocked" });
		const blockedFrame = await collector.nextFrame();
		expect(blockedFrame.nodes[0]?.status).toBe("needs_you");

		fakeRex.emit("sse-sess", { kind: "program_status", blockId, state: "working" });
		const workingFrame = await collector.nextFrame();
		expect(workingFrame.nodes[0]?.status).toBe("running");

		fakeRex.emit("sse-sess", { kind: "program_status", blockId, state: "idle" });
		const idleFrame = await collector.nextFrame();
		expect(idleFrame.nodes[0]?.status).toBe("needs_you");

		fakeRex.emit("sse-sess", { kind: "program_status", blockId, state: "working" });
		const secondWorkingFrame = await collector.nextFrame();
		expect(secondWorkingFrame.nodes[0]?.status).toBe("running");

		fakeRex.emit("sse-sess", { kind: "block_closed", blockId });
		const closedFrame = await collector.nextFrame();
		expect(closedFrame.nodes[0]?.status).toBe("needs_you");
		expect(closedFrame.nodes[0]?.blockId).toBeNull();
	});

	it("creates an isolated git worktree on branch rex/<nodeId> when worktree is true and serves static UI assets", async () => {
		const repoDir = makeTempDir("rex-graph-repo-");
		execFileSync("git", ["init"], { cwd: repoDir });
		execFileSync(
			"git",
			["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial"],
			{ cwd: repoDir },
		);
		const canonicalRepoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: repoDir,
			encoding: "utf8",
		}).trim();

		const uiDir = makeTempDir("rex-graph-ui-");
		fs.mkdirSync(path.join(uiDir, "assets"), { recursive: true });
		fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>Rex Graph</title>");
		fs.writeFileSync(path.join(uiDir, "assets", "main.js"), "export const ready = true;");

		const { baseUrl, fakeRex } = await startTestServer({ uiDistDir: uiDir });

		const createRes = await fetch(`${baseUrl}/api/nodes?session=wt-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Build in worktree",
				agent: "codex",
				mode: "build",
				cwd: repoDir,
				worktree: true,
			}),
		});
		expect(createRes.status).toBe(201);
		const created: NodeMutationResponse = await createRes.json();

		const expectedWorktreePath = path.join(canonicalRepoRoot, ".worktrees", created.node.id);
		const expectedBranch = `rex/${created.node.id}`;

		expect(created.node.cwd).toBe(expectedWorktreePath);
		expect(created.node.worktreeBranch).toBe(expectedBranch);
		expect(fs.existsSync(expectedWorktreePath)).toBe(true);
		expect(fakeRex.spawned[0]?.cwd).toBe(expectedWorktreePath);

		const actualBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd: expectedWorktreePath,
			encoding: "utf8",
		}).trim();
		expect(actualBranch).toBe(expectedBranch);

		const indexRes = await fetch(`${baseUrl}/`);
		expect(indexRes.status).toBe(200);
		expect(await indexRes.text()).toContain("Rex Graph");

		const assetRes = await fetch(`${baseUrl}/assets/main.js`);
		expect(assetRes.status).toBe(200);
		expect(assetRes.headers.get("content-type")).toContain("text/javascript");
		expect(await assetRes.text()).toContain("ready = true");
	});

	it("drives the Rex CLI subprocess protocol in createLiveRexAdapter", async () => {
		const binDir = makeTempDir("rex-cli-stub-");
		const logPath = path.join(binDir, "calls.jsonl");
		const stubPath = path.join(binDir, "rex");
		const stubScript = [
			`#!${process.execPath}`,
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			`fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");`,
			'if (args[0] === "api" && args[1] === "call") {',
			"  const method = args[4];",
			'  if (method === "session.new_block") {',
			'    process.stdout.write(JSON.stringify({ block_id: "blk-live-1" }));',
			"    process.exit(0);",
			"  }",
			'  if (method === "session.view") {',
			"    process.stdout.write(JSON.stringify({",
			"      windows: [{",
			'        window_id: "w-1",',
			"        layers: [{",
			"          layout: {",
			"            split: {",
			'              before: { block_id: "blk-user-chat" },',
			"              after: {",
			"                split: {",
			'                  before: { block_id: "blk-graph" },',
			'                  after: { block_id: "blk-old" }',
			"                }",
			"              }",
			"            }",
			"          }",
			"        }]",
			"      }]",
			"    }));",
			"    process.exit(0);",
			"  }",
			'  if (method === "block.close") {',
			'    process.stderr.write("error: not_found\\n");',
			"    process.exit(1);",
			"  }",
			'  process.stdout.write("{}");',
			"  process.exit(0);",
			"}",
			'if (args[0] === "block" && args[1] === "ls") {',
			'  process.stdout.write(JSON.stringify([{ block_id: "blk-graph" }, { block_id: "blk-live-1" }]));',
			"  process.exit(0);",
			"}",
			'if (args[0] === "events") {',
			'  process.stdout.write(JSON.stringify({ type: "session_event", payload: { event: { type: "block_event", payload: { name: "program_status_changed", block_id: "blk-live-1", payload: { record: { state: "working" } } } } } }) + "\\n");',
			'  process.stdout.write(JSON.stringify({ type: "session_event", payload: { event: { type: "block_closed", payload: { block_id: "blk-live-1" } } } }) + "\\n");',
			"  process.exit(0);",
			"}",
			"process.exit(0);",
		].join("\n");
		fs.writeFileSync(stubPath, stubScript, { mode: 0o755 });

		const env = buildRexEnv({ PATH: "/usr/bin" });
		expect(env.PATH).toContain("/Users/anthony/.local/bin");
		expect(env.PATH).toContain("/opt/homebrew/bin");

		const live = createLiveRexAdapter({
			rexBin: stubPath,
			kickstartInitialDelayMs: 15,
			kickstartEnterDelayMs: 10,
		});

		const spawned = await live.spawnDetachedAgent({
			sessionId: "s-live",
			nodeId: "n-abc",
			label: "Test Agent",
			cwd: binDir,
			agent: "claude",
			briefPath: "/tmp/brief.md",
			serverUrl: "http://127.0.0.1:7780",
		});
		expect(spawned.blockId).toBe("blk-live-1");

		await new Promise((resolve) => setTimeout(resolve, 90));

		await live.dockBlockBesideGraph({
			sessionId: "s-live",
			windowId: "w-1",
			graphBlockId: "blk-graph",
			targetBlockId: "blk-target",
			focus: true,
			managedBlockIds: new Set(["blk-old", "blk-target"]),
		});

		await live.undockGraphWindow({
			sessionId: "s-live",
			windowId: "w-1",
			graphBlockId: "blk-graph",
			managedBlockIds: new Set(["blk-old", "blk-target"]),
		});

		await live.closeBlock("s-live", "blk-missing");

		const listed = await live.listSessionBlockIds("s-live");
		expect(listed).toEqual(new Set(["blk-graph", "blk-live-1"]));

		const receivedEvents: RexSessionEvent[] = [];
		await new Promise<void>((resolve) => {
			const sub = live.subscribeSessionEvents("s-live", (ev) => {
				receivedEvents.push(ev);
				if (receivedEvents.length === 2) {
					sub.close();
					resolve();
				}
			});
		});

		expect(receivedEvents).toEqual([
			{ kind: "program_status", blockId: "blk-live-1", state: "working" },
			{ kind: "block_closed", blockId: "blk-live-1" },
		]);

		const calls: string[][] = fs
			.readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));

		expect(calls.some((args) => args[0] === "send" && args[5]?.includes("/tmp/brief.md"))).toBe(
			true,
		);
		expect(calls.some((args) => args[0] === "send-key" && args[5] === "enter")).toBe(true);
		expect(
			calls.some(
				(args) =>
					args[4] === "session.detach_block" && args[5] === JSON.stringify({ block_id: "blk-old" }),
			),
		).toBe(true);
		expect(
			calls.some(
				(args) =>
					args[4] === "session.detach_block" &&
					args[5] === JSON.stringify({ block_id: "blk-user-chat" }),
			),
		).toBe(false);
		expect(
			calls.some(
				(args) =>
					args[4] === "session.move_block" &&
					args[5]?.includes('"side":"before"') &&
					args[5]?.includes('"ratio":0.68'),
			),
		).toBe(true);
		expect(
			calls.some(
				(args) =>
					args[4] === "session.focus_block" &&
					args[5] === JSON.stringify({ block_id: "blk-target" }),
			),
		).toBe(true);
	});

	it("detects running agent processes and adopts existing session agents as external HEAD nodes without closing or detaching them", async () => {
		expect(
			detectAgentFromProcessPayload({
				foreground: { name: "agy", path: "/Users/anthony/.local/bin/agy", cwd: "/tmp/proj" },
			}),
		).toEqual({ agent: "agy", cwd: "/tmp/proj" });

		expect(
			detectAgentFromProcessPayload({
				foreground: { name: "2.1.14", cwd: "/tmp/proj" },
			}),
		).toEqual({ agent: "claude", cwd: "/tmp/proj" });

		expect(
			detectAgentFromProcessPayload({
				foreground: { name: "rg", cwd: "/tmp/proj" },
				ancestors: [{ name: "codex", cwd: "/tmp/proj" }],
			}),
		).toEqual({ agent: "codex", cwd: "/tmp/proj" });

		expect(
			detectAgentFromProcessPayload({
				foreground: { name: "zsh", cwd: "/tmp/proj" },
			}),
		).toBeNull();

		expect(
			detectAgentFromProcessPayload({
				foreground: { name: "terminal-browser", cwd: "/tmp/proj" },
			}),
		).toBeNull();

		expect(
			formatDiscoveredAgentTitle({
				agent: "agy",
				terminalTitle: "agy",
				blockLabel: "shell",
				windowLabel: "Window 7826a922",
				cwd: "/tmp/rex-graph",
			}),
		).toBe("agy · rex-graph");

		const discoveredAgents: DiscoveredRexAgent[] = [
			{
				blockId: "blk-existing-agy",
				windowId: "win-main",
				windowLabel: "Window 7826a922",
				blockLabel: "shell",
				agent: "agy",
				title: "agy · rex-graph",
				cwd: "/tmp/rex-graph",
			},
		];
		const focusedBlocks: string[] = [];
		const { baseUrl, stateDir, fakeRex, handle } = await startTestServer();
		await handle.close();

		const customRex: RexAdapter = {
			...fakeRex.adapter,
			async focusBlock(_sessionId: string, blockId: string): Promise<void> {
				focusedBlocks.push(blockId);
			},
			async listSessionAgents(
				_sessionId: string,
				excludeBlockIds?: ReadonlySet<string>,
			): Promise<readonly DiscoveredRexAgent[]> {
				return discoveredAgents.filter((item) => !excludeBlockIds?.has(item.blockId));
			},
		};
		const server = createGraphServer({
			port: 0,
			stateDir,
			rex: customRex,
		});
		runningServers.push(server);
		const port = await server.start();
		const url = `http://127.0.0.1:${port}`;
		void baseUrl;

		const registerRes = await fetch(`${url}/api/register-view?session=adopt-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ windowId: "win-main", graphBlockId: "blk-graph" }),
		});
		expect(registerRes.status).toBe(200);
		const registered: GraphResponse = await registerRes.json();
		expect(registered.graph.nodes).toHaveLength(1);
		const headNode = registered.graph.nodes[0];
		expect(headNode?.agent).toBe("agy");
		expect(headNode?.blockId).toBe("blk-existing-agy");
		expect(headNode?.external).toBe(true);
		expect(headNode?.dependsOn).toEqual([]);
		expect(headNode?.status).toBe("running");

		const focusRes = await fetch(`${url}/api/dock?session=adopt-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ nodeId: headNode?.id ?? null, focus: true }),
		});
		expect(focusRes.status).toBe(200);
		expect(fakeRex.docked).toHaveLength(1);
		expect(fakeRex.docked[0]?.targetBlockId).toBe("blk-existing-agy");
		expect(fakeRex.docked[0]?.focus).toBe(true);

		const childRes = await fetch(`${url}/api/nodes?session=adopt-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Follow-up task",
				agent: "codex",
				mode: "build",
				cwd: stateDir,
				autoStart: true,
			}),
		});
		expect(childRes.status).toBe(201);
		const child: NodeMutationResponse = await childRes.json();
		const dockChildRes = await fetch(`${url}/api/dock?session=adopt-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ nodeId: child.node.id, focus: false }),
		});
		expect(dockChildRes.status).toBe(200);
		expect(fakeRex.docked[1]?.managedBlockIds?.has("blk-existing-agy")).toBe(true);
		expect(fakeRex.docked[1]?.managedBlockIds?.has(child.node.blockId ?? "")).toBe(true);
		void focusedBlocks;

		const delHeadRes = await fetch(
			`${url}/api/nodes/${encodeURIComponent(headNode?.id ?? "")}?session=adopt-sess`,
			{ method: "DELETE" },
		);
		expect(delHeadRes.status).toBe(200);
		expect(fakeRex.closedBlocks.some((entry) => entry.blockId === "blk-existing-agy")).toBe(false);

		const afterDeleteRes = await fetch(`${url}/api/register-view?session=adopt-sess`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ windowId: "win-main", graphBlockId: "blk-graph" }),
		});
		expect(afterDeleteRes.status).toBe(200);
		const afterDelete: GraphResponse = await afterDeleteRes.json();
		expect(afterDelete.graph.nodes.some((n) => n.blockId === "blk-existing-agy")).toBe(false);
	});

	it("supports immediate recursive delegation, parent completion callbacks, mid-task reports, direct send, and output capture", async () => {
		const sentMessages: Array<{ readonly blockId: string; readonly text: string }> = [];
		const stateDir = makeTempDir("rex-graph-delegate-");
		const fakeRex = createFakeRex();
		const customRex: RexAdapter = {
			...fakeRex.adapter,
			async sendTextToBlock(_sessionId: string, blockId: string, text: string): Promise<void> {
				sentMessages.push({ blockId, text });
			},
			async captureBlockOutput(_sessionId: string, blockId: string): Promise<string> {
				return `live output from ${blockId}\nExporting tree.glb...`;
			},
		};
		const handle = createGraphServer({
			port: 0,
			stateDir,
			rex: customRex,
		});
		runningServers.push(handle);
		const port = await handle.start();
		const baseUrl = `http://127.0.0.1:${port}`;

		const headRes = await fetch(`${baseUrl}/api/nodes?session=game-dev`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Game Director",
				agent: "agy",
				mode: "orchestrate",
				cwd: stateDir,
			}),
		});
		expect(headRes.status).toBe(201);
		const head: NodeMutationResponse = await headRes.json();
		expect(head.node.status).toBe("running");

		const childRes = await fetch(`${baseUrl}/api/nodes?session=game-dev`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Forest Assets Lead",
				agent: "claude",
				mode: "orchestrate",
				prompt: "Build forest Blender assets",
				cwd: stateDir,
				dependsOn: [head.node.id],
				startNow: true,
			}),
		});
		expect(childRes.status).toBe(201);
		const child: NodeMutationResponse = await childRes.json();
		expect(child.node.status).toBe("running");
		expect(child.node.blockId).not.toBeNull();

		const subChildRes = await fetch(`${baseUrl}/api/nodes?session=game-dev`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Blender Tree Worker",
				agent: "opencode",
				mode: "build",
				prompt: "Model low-poly pine tree in Blender",
				cwd: stateDir,
				dependsOn: [child.node.id],
				startNow: true,
			}),
		});
		expect(subChildRes.status).toBe(201);
		const subChild: NodeMutationResponse = await subChildRes.json();
		expect(subChild.node.status).toBe("running");
		expect(subChild.node.blockId).not.toBeNull();

		const headBrief = fs.readFileSync(path.join(stateDir, "briefs", `${head.node.id}.md`), "utf8");
		expect(headBrief).toContain("Mode: orchestrate");
		expect(headBrief).toContain("rex-graph delegate");

		const subChildBrief = fs.readFileSync(
			path.join(stateDir, "briefs", `${subChild.node.id}.md`),
			"utf8",
		);
		expect(subChildBrief).toContain("rex-graph report");
		expect(subChildBrief).toContain("parent orchestrator");

		const sendRes = await fetch(
			`${baseUrl}/api/nodes/${encodeURIComponent(child.node.id)}/send?session=game-dev`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					fromNodeId: head.node.id,
					message: "Keep polycount under 2k tris",
				}),
			},
		);
		expect(sendRes.status).toBe(200);
		expect(sentMessages.at(-1)?.blockId).toBe(child.node.blockId);
		expect(sentMessages.at(-1)?.text).toContain("Game Director");
		expect(sentMessages.at(-1)?.text).toContain("Keep polycount under 2k tris");

		const outputRes = await fetch(
			`${baseUrl}/api/nodes/${encodeURIComponent(subChild.node.id)}/output?session=game-dev&lines=40`,
		);
		expect(outputRes.status).toBe(200);
		const outputJson = await outputRes.json();
		expect(outputJson.output).toContain("Exporting tree.glb...");

		const reportRes = await fetch(
			`${baseUrl}/api/nodes/${encodeURIComponent(subChild.node.id)}/report?session=game-dev`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ message: "Need confirmation on bark texture size" }),
			},
		);
		expect(reportRes.status).toBe(200);
		expect(sentMessages.at(-1)?.blockId).toBe(child.node.blockId);
		expect(sentMessages.at(-1)?.text).toContain("Blender Tree Worker");
		expect(sentMessages.at(-1)?.text).toContain("bark texture size");

		const subDoneRes = await fetch(
			`${baseUrl}/api/nodes/${encodeURIComponent(subChild.node.id)}/done?session=game-dev`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ note: "Exported assets/models/pine_tree.glb (1.4k tris)." }),
			},
		);
		expect(subDoneRes.status).toBe(200);
		const subDone: MarkDoneResponse = await subDoneRes.json();
		expect(subDone.notifiedParentIds).toEqual([child.node.id]);
		expect(sentMessages.at(-1)?.blockId).toBe(child.node.blockId);
		expect(sentMessages.at(-1)?.text).toContain("1/1 children done");
		expect(sentMessages.at(-1)?.text).toContain("pine_tree.glb");

		const childDoneRes = await fetch(
			`${baseUrl}/api/nodes/${encodeURIComponent(child.node.id)}/done?session=game-dev`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ note: "All forest assets exported and verified." }),
			},
		);
		expect(childDoneRes.status).toBe(200);
		const childDone: MarkDoneResponse = await childDoneRes.json();
		expect(childDone.notifiedParentIds).toEqual([head.node.id]);
		expect(sentMessages.at(-1)?.blockId).toBe(head.node.blockId);
		expect(sentMessages.at(-1)?.text).toContain("Forest Assets Lead");
		expect(sentMessages.at(-1)?.text).toContain("All forest assets exported and verified.");

		const threadParentRes = await fetch(`${baseUrl}/api/nodes?session=game-dev`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Architecture Discussion",
				agent: "claude",
				mode: "discuss",
				cwd: stateDir,
			}),
		});
		expect(threadParentRes.status).toBe(201);
		const threadParent: NodeMutationResponse = await threadParentRes.json();

		const threadChildRes = await fetch(`${baseUrl}/api/nodes?session=game-dev`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Scratch Exploration",
				agent: "opencode",
				mode: "build",
				cwd: stateDir,
				dependsOn: [threadParent.node.id],
				startNow: true,
			}),
		});
		expect(threadChildRes.status).toBe(201);
		const threadChild: NodeMutationResponse = await threadChildRes.json();

		const beforeCount = sentMessages.length;
		const threadChildDoneRes = await fetch(
			`${baseUrl}/api/nodes/${encodeURIComponent(threadChild.node.id)}/done?session=game-dev`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ note: "Done with exploration" }),
			},
		);
		expect(threadChildDoneRes.status).toBe(200);
		const threadChildDone: MarkDoneResponse = await threadChildDoneRes.json();
		expect(threadChildDone.notifiedParentIds ?? []).toEqual([]);
		expect(sentMessages.length).toBe(beforeCount);
	});
});
