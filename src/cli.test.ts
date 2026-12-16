import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import type {
	GraphResponse,
	GraphState,
	MarkDoneResponse,
	NodeMutationResponse,
	ThreadNode,
} from "./types.js";

interface RecordedRequest {
	readonly method: string;
	readonly url: string;
	readonly body: unknown;
}

function makeNode(overrides: Partial<ThreadNode> & Pick<ThreadNode, "id" | "title">): ThreadNode {
	return {
		agent: "claude",
		mode: "discuss",
		prompt: "",
		cwd: "/tmp/repo",
		worktree: false,
		worktreeBranch: null,
		autoStart: true,
		dependsOn: [],
		status: "draft",
		blockId: null,
		note: "",
		createdAt: 100,
		updatedAt: 100,
		...overrides,
	};
}

function makeGraph(overrides?: Partial<GraphState>): GraphState {
	return {
		sessionId: "sess-test",
		defaultCwd: "/tmp/repo",
		nodes: [],
		view: {
			windowId: null,
			graphBlockId: null,
			dockedNodeId: null,
		},
		...overrides,
	};
}

async function readBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (text.length === 0) {
		return null;
	}
	return JSON.parse(text);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
	res.writeHead(statusCode, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
}

describe("rex-graph CLI", () => {
	const activeServers: Server[] = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		while (activeServers.length > 0) {
			const srv = activeServers.pop();
			if (srv) {
				await new Promise<void>((resolve) => {
					srv.close(() => resolve());
				});
			}
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	async function startTestServer(
		handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void,
	): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
		const requests: RecordedRequest[] = [];
		const server = createServer(async (req, res) => {
			const body = await readBody(req);
			requests.push({
				method: req.method ?? "GET",
				url: req.url ?? "/",
				body,
			});
			if (req.method === "GET" && req.url === "/api/health") {
				sendJson(res, 200, { ok: true, pid: process.pid });
				return;
			}
			handler(req, res, body);
		});
		activeServers.push(server);

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});

		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Expected TCP server address");
		}
		return {
			baseUrl: `http://127.0.0.1:${address.port}`,
			requests,
		};
	}

	function createTempDir(): string {
		const dir = mkdtempSync(path.join(os.tmpdir(), "rex-graph-cli-test-"));
		tempDirs.push(dir);
		return dir;
	}

	it("add posts CreateNodeInput and prints ONLY the created node ID for shell substitution", async () => {
		const createdNode = makeNode({
			id: "node-42",
			title: "Implement server routes",
			agent: "codex",
			mode: "build",
			prompt: "Build endpoints from spec",
			cwd: "/tmp/custom-cwd",
			worktree: true,
			autoStart: false,
			dependsOn: ["a", "b"],
		});
		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "POST" && req.url === "/api/nodes?session=sess-1") {
				const payload: NodeMutationResponse = {
					node: createdNode,
					graph: makeGraph({ sessionId: "sess-1", nodes: [createdNode] }),
				};
				sendJson(res, 201, payload);
				return;
			}
			sendJson(res, 404, { error: "Unexpected route" });
		});

		const dir = createTempDir();
		const promptFile = path.join(dir, "brief.md");
		writeFileSync(promptFile, "Build endpoints from spec", "utf8");

		const out: string[] = [];
		const err: string[] = [];
		const code = await runCli(
			[
				"add",
				"Implement server routes",
				"--agent",
				"codex",
				"--mode",
				"build",
				"--after",
				"a, b ,",
				"--worktree",
				"--draft",
				"--cwd",
				"/tmp/custom-cwd",
				"--prompt-file",
				promptFile,
			],
			{
				env: { REX_GRAPH_URL: baseUrl, REX_SESSION: "sess-1" },
				stdout: (line) => out.push(line),
				stderr: (line) => err.push(line),
			},
		);

		expect(err).toEqual([]);
		expect(code).toBe(0);
		expect(out).toEqual(["node-42"]);

		const postReq = requests.find((item) => item.method === "POST");
		expect(postReq).toEqual({
			method: "POST",
			url: "/api/nodes?session=sess-1",
			body: {
				title: "Implement server routes",
				agent: "codex",
				mode: "build",
				prompt: "Build endpoints from spec",
				cwd: "/tmp/custom-cwd",
				worktree: true,
				autoStart: false,
				dependsOn: ["a", "b"],
			},
		});
	});

	it("done falls back to REX_GRAPH_NODE_ID, posts note, and reports newly started child IDs", async () => {
		const doneNode = makeNode({
			id: "parent-9",
			title: "Parent task",
			status: "done",
			note: "All routes verified",
		});
		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "POST" && req.url === "/api/nodes/parent-9/done?session=sess-2") {
				const payload: MarkDoneResponse = {
					node: doneNode,
					startedIds: ["child-1", "child-2"],
					graph: makeGraph({ sessionId: "sess-2", nodes: [doneNode] }),
				};
				sendJson(res, 200, payload);
				return;
			}
			sendJson(res, 404, { error: "Unexpected route" });
		});

		const out: string[] = [];
		const err: string[] = [];
		const code = await runCli(["done", "--note", "All routes verified"], {
			env: {
				REX_GRAPH_URL: baseUrl,
				REX_GRAPH_SESSION: "sess-2",
				REX_GRAPH_NODE_ID: "parent-9",
			},
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});

		expect(err).toEqual([]);
		expect(code).toBe(0);
		expect(out).toHaveLength(1);
		expect(out[0]).toContain("parent-9");
		expect(out[0]).toContain("child-1");
		expect(out[0]).toContain("child-2");

		const postReq = requests.find((item) => item.method === "POST");
		expect(postReq).toEqual({
			method: "POST",
			url: "/api/nodes/parent-9/done?session=sess-2",
			body: { note: "All routes verified" },
		});

		const missingErr: string[] = [];
		const missingCode = await runCli(["done"], {
			env: { REX_GRAPH_URL: baseUrl, REX_GRAPH_SESSION: "sess-2" },
			stdout: () => {},
			stderr: (line) => missingErr.push(line),
		});
		expect(missingCode).toBe(1);
		expect(missingErr.join("\n")).toContain("REX_GRAPH_NODE_ID");
	});

	it("ls prints derived pills (Done, Discussing, Waiting 0/1) and ls --json outputs valid JSON", async () => {
		const graph = makeGraph({
			sessionId: "sess-ls",
			nodes: [
				makeNode({
					id: "n-root",
					title: "Contract finished",
					agent: "claude",
					mode: "discuss",
					status: "done",
				}),
				makeNode({
					id: "n-live",
					title: "API discussion",
					agent: "claude",
					mode: "discuss",
					dependsOn: ["n-root"],
					status: "running",
				}),
				makeNode({
					id: "n-wait",
					title: "Build worker",
					agent: "codex",
					mode: "build",
					dependsOn: ["n-live"],
					status: "draft",
				}),
			],
		});

		const { baseUrl } = await startTestServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/graph?session=sess-ls") {
				const payload: GraphResponse = { graph };
				sendJson(res, 200, payload);
				return;
			}
			sendJson(res, 404, { error: "Unexpected route" });
		});

		const tableLines: string[] = [];
		const tableCode = await runCli(["ls", "--session", "sess-ls"], {
			env: { REX_GRAPH_URL: baseUrl },
			stdout: (line) => tableLines.push(line),
			stderr: () => {},
		});

		expect(tableCode).toBe(0);
		expect(tableLines).toHaveLength(3);
		expect(tableLines[0]).toContain("n-root");
		expect(tableLines[0]).toContain("HEAD");
		expect(tableLines[0]).toContain("Done");
		expect(tableLines[0]).toContain("discuss:claude");
		expect(tableLines[1]).toContain("n-live");
		expect(tableLines[1]).toContain("THREAD");
		expect(tableLines[1]).toContain("Discussing");
		expect(tableLines[1]).toContain("deps=[n-root]");
		expect(tableLines[2]).toContain("n-wait");
		expect(tableLines[2]).toContain("DRAFT");
		expect(tableLines[2]).toContain("Waiting 0/1");
		expect(tableLines[2]).toContain("build:codex");
		expect(tableLines[2]).toContain("deps=[n-live]");

		const jsonLines: string[] = [];
		const jsonCode = await runCli(["ls", "--session", "sess-ls", "--json"], {
			env: { REX_GRAPH_URL: baseUrl },
			stdout: (line) => jsonLines.push(line),
			stderr: () => {},
		});

		expect(jsonCode).toBe(0);
		const parsedJson: unknown = JSON.parse(jsonLines.join("\n"));
		expect(parsedJson).toEqual(graph);
	});

	it("dock, undock, start, rm, and open hit expected endpoints and invalid --agent exits non-zero", async () => {
		const initialGraph = makeGraph({ sessionId: "sess-ops" });
		const startedNode = makeNode({
			id: "n-1",
			title: "Worker",
			status: "running",
			blockId: "blk-99",
		});

		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/graph?session=sess-ops") {
				sendJson(res, 200, { graph: initialGraph });
				return;
			}
			if (req.method === "POST" && req.url === "/api/register-view?session=sess-ops") {
				sendJson(res, 200, { ok: true });
				return;
			}
			if (req.method === "POST" && req.url === "/api/dock?session=sess-ops") {
				sendJson(res, 200, { ok: true });
				return;
			}
			if (req.method === "POST" && req.url === "/api/nodes/n-1/start?session=sess-ops&force=1") {
				sendJson(res, 200, { node: startedNode, graph: initialGraph });
				return;
			}
			if (req.method === "DELETE" && req.url === "/api/nodes/n-1?session=sess-ops") {
				sendJson(res, 200, { ok: true });
				return;
			}
			sendJson(res, 404, { error: `Unhandled ${req.method} ${req.url}` });
		});

		const env = { REX_GRAPH_URL: baseUrl, REX_SESSION: "sess-ops" };

		const openOut: string[] = [];
		let openOptsReceived: unknown = null;
		const openCode = await runCli(["open"], {
			env,
			stdout: (line) => openOut.push(line),
			stderr: () => {},
			openRexGraphTab: async (opts) => {
				openOptsReceived = opts;
				return { windowId: "win-7", graphBlockId: "blk-graph" };
			},
		});
		expect(openCode).toBe(0);
		expect(openOptsReceived).toEqual({
			sessionId: "sess-ops",
			baseUrl,
			currentGraph: initialGraph,
		});
		expect(openOut).toEqual([`Graph ready in pane blk-graph (${baseUrl})`]);

		const dockCode = await runCli(["dock", "n-1", "--focus"], {
			env,
			stdout: () => {},
			stderr: () => {},
		});
		expect(dockCode).toBe(0);

		const undockCode = await runCli(["undock"], {
			env,
			stdout: () => {},
			stderr: () => {},
		});
		expect(undockCode).toBe(0);

		const startOut: string[] = [];
		const startCode = await runCli(["start", "n-1", "--force"], {
			env,
			stdout: (line) => startOut.push(line),
			stderr: () => {},
		});
		expect(startCode).toBe(0);
		expect(startOut[0]).toContain("n-1");
		expect(startOut[0]).toContain("blk-99");

		const rmCode = await runCli(["rm", "n-1"], {
			env,
			stdout: () => {},
			stderr: () => {},
		});
		expect(rmCode).toBe(0);

		const nonHealthRequests = requests.filter((req) => req.url !== "/api/health");
		expect(nonHealthRequests).toEqual([
			{
				method: "GET",
				url: "/api/graph?session=sess-ops",
				body: null,
			},
			{
				method: "POST",
				url: "/api/register-view?session=sess-ops",
				body: { windowId: "win-7", graphBlockId: "blk-graph" },
			},
			{
				method: "POST",
				url: "/api/dock?session=sess-ops",
				body: { nodeId: "n-1", focus: true },
			},
			{
				method: "POST",
				url: "/api/dock?session=sess-ops",
				body: { nodeId: null },
			},
			{
				method: "POST",
				url: "/api/nodes/n-1/start?session=sess-ops&force=1",
				body: {},
			},
			{
				method: "DELETE",
				url: "/api/nodes/n-1?session=sess-ops",
				body: null,
			},
		]);

		const badAgentOut: string[] = [];
		const badAgentErr: string[] = [];
		const badAgentCode = await runCli(["add", "Bad agent node", "--agent", "unknown-bot"], {
			env,
			stdout: (line) => badAgentOut.push(line),
			stderr: (line) => badAgentErr.push(line),
		});
		expect(badAgentCode).not.toBe(0);
		expect(badAgentOut).toEqual([]);
		expect(badAgentErr.join("\n")).toContain("Invalid --agent");
		expect(badAgentErr.join("\n")).toContain("unknown-bot");
	});

	it("splits inside the current tab by default and supports --tab for a new window", async () => {
		const binDir = createTempDir();
		const logFile = path.join(binDir, "rex-calls.jsonl");
		const fakeRexPath = path.join(binDir, "rex");
		const script = [
			`#!${process.execPath}`,
			`const fs = require("node:fs");`,
			`const args = process.argv.slice(2);`,
			`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");`,
			`if (args[0] === "whoami") { process.exit(1); }`,
			`if (args[0] === "ls") { process.stdout.write(JSON.stringify({ sessions: [{ session_id: "sess-from-ls" }] })); process.exit(0); }`,
			`if (args[0] === "api" && args[4] === "session.view") {`,
			`  process.stdout.write(JSON.stringify({ windows: [{ window_id: "w-cur", layers: [{ kind: "tiled", layout: { block_id: "b-anchor" } }] }] }));`,
			`  process.exit(0);`,
			`}`,
			`if (args[0] === "api" && args[4] === "session.new_split") {`,
			`  process.stdout.write(JSON.stringify({ anchor_id: "b-anchor", block_ids: ["b-split-graph"], split_ids: ["sp-1"], revision: 2 }));`,
			`  process.exit(0);`,
			`}`,
			`if (args[0] === "api" && args[4] === "session.new_window") {`,
			`  process.stdout.write(JSON.stringify({ window_id: "w-new", block_ids: ["b-tab-graph"] }));`,
			`  process.exit(0);`,
			`}`,
			`if (args[0] === "block" && args[1] === "call") {`,
			`  process.stdout.write("{}");`,
			`  process.exit(0);`,
			`}`,
			`process.exit(1);`,
		].join("\n");
		writeFileSync(fakeRexPath, script, "utf8");
		chmodSync(fakeRexPath, 0o755);

		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/graph?session=sess-from-ls") {
				sendJson(res, 200, {
					graph: makeGraph({
						sessionId: "sess-from-ls",
						view: { windowId: "w-stale", graphBlockId: "b-gone", dockedNodeId: null },
					}),
				});
				return;
			}
			if (req.method === "POST" && req.url === "/api/register-view?session=sess-from-ls") {
				sendJson(res, 200, { ok: true });
				return;
			}
			sendJson(res, 404, { error: "Not found" });
		});

		const out: string[] = [];
		const err: string[] = [];
		const code = await runCli(["open", "--block", "b-anchor"], {
			env: {
				REX_GRAPH_URL: baseUrl,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			},
			isTTY: false,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});

		expect(err).toEqual([]);
		expect(code).toBe(0);
		expect(out).toEqual([`Graph ready in pane b-split-graph (${baseUrl})`]);

		const calls = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(calls[0]).toEqual(["whoami", "--json"]);
		expect(calls[1]).toEqual(["ls", "--json"]);
		expect(calls[2]).toEqual(["api", "call", "-s", "sess-from-ls", "session.view", "{}"]);
		expect(calls[3]?.slice(0, 5)).toEqual([
			"api",
			"call",
			"-s",
			"sess-from-ls",
			"session.new_split",
		]);
		expect(JSON.parse(calls[3]?.[5] ?? "{}")).toMatchObject({
			anchor_id: "b-anchor",
			direction: "horizontal",
			side: "after",
			focus: true,
		});
		const expectedUrl = `${baseUrl}/?session=sess-from-ls&window=w-cur&block=b-split-graph`;
		expect(calls[4]?.[7]).toBe(
			JSON.stringify({ data: `exec terminal-browser open ${JSON.stringify(expectedUrl)}\r` }),
		);

		const registerReq = requests.find((item) => item.url.startsWith("/api/register-view"));
		expect(registerReq?.body).toEqual({ windowId: "w-cur", graphBlockId: "b-split-graph" });

		const tabCode = await runCli(["open", "--tab"], {
			env: {
				REX_GRAPH_URL: baseUrl,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			},
			isTTY: false,
			stdout: () => {},
			stderr: () => {},
		});
		expect(tabCode).toBe(0);
	});

	it("opens in-place inside the current pane when run interactively on a TTY with bare rex-graph", async () => {
		const binDir = createTempDir();
		const fakeRexPath = path.join(binDir, "rex");
		const script = [
			`#!${process.execPath}`,
			`const args = process.argv.slice(2);`,
			`if (args[0] === "api" && args[4] === "session.view") {`,
			`  process.stdout.write(JSON.stringify({ windows: [{ window_id: "w-here", layers: [{ kind: "tiled", layout: { block_id: "b-here" } }] }] }));`,
			`  process.exit(0);`,
			`}`,
			`process.exit(1);`,
		].join("\n");
		writeFileSync(fakeRexPath, script, "utf8");
		chmodSync(fakeRexPath, 0o755);

		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/graph?session=s-tty") {
				sendJson(res, 200, { graph: makeGraph({ sessionId: "s-tty" }) });
				return;
			}
			if (req.method === "POST" && req.url === "/api/register-view?session=s-tty") {
				sendJson(res, 200, { ok: true });
				return;
			}
			sendJson(res, 404, { error: "Not found" });
		});

		let launchedUrl = "";
		const code = await runCli([], {
			env: {
				REX_GRAPH_URL: baseUrl,
				REX_SESSION: "s-tty",
				REX_BLOCK: "b-here",
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			},
			isTTY: true,
			runInPlace: async (url) => {
				launchedUrl = url;
				return 0;
			},
			stdout: () => {},
			stderr: () => {},
		});

		expect(code).toBe(0);
		expect(launchedUrl).toBe(`${baseUrl}/?session=s-tty&window=w-here&block=b-here`);
		const registerReq = requests.find((item) => item.url.startsWith("/api/register-view"));
		expect(registerReq?.body).toEqual({ windowId: "w-here", graphBlockId: "b-here" });
	});

	it("focuses existing graph block when currentGraph.view.graphBlockId is still in a split tiled layout", async () => {
		const binDir = createTempDir();
		const logFile = path.join(binDir, "rex-focus-calls.jsonl");
		const fakeRexPath = path.join(binDir, "rex");
		const script = [
			`#!${process.execPath}`,
			`const fs = require("node:fs");`,
			`const args = process.argv.slice(2);`,
			`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");`,
			`if (args[0] === "api" && args[4] === "session.view") {`,
			`  process.stdout.write(JSON.stringify({`,
			`    windows: [{`,
			`      window_id: "w-existing",`,
			`      layers: [{`,
			`        kind: "tiled",`,
			`        layout: { split: { before: { block_id: "b-existing" }, after: { block_id: "b-docked" } } }`,
			`      }]`,
			`    }]`,
			`  }));`,
			`  process.exit(0);`,
			`}`,
			`if (args[0] === "api" && args[4] === "session.focus_block") {`,
			`  process.stdout.write("{}");`,
			`  process.exit(0);`,
			`}`,
			`process.exit(1);`,
		].join("\n");
		writeFileSync(fakeRexPath, script, "utf8");
		chmodSync(fakeRexPath, 0o755);

		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/graph?session=s-focus") {
				sendJson(res, 200, {
					graph: makeGraph({
						sessionId: "s-focus",
						view: { windowId: "w-old", graphBlockId: "b-existing", dockedNodeId: "n-1" },
					}),
				});
				return;
			}
			if (req.method === "POST" && req.url === "/api/register-view?session=s-focus") {
				sendJson(res, 200, { ok: true });
				return;
			}
			sendJson(res, 404, { error: "Not found" });
		});

		const out: string[] = [];
		const code = await runCli(["open", "--session", "s-focus"], {
			env: {
				REX_GRAPH_URL: baseUrl,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			},
			isTTY: false,
			stdout: (line) => out.push(line),
			stderr: () => {},
		});

		expect(code).toBe(0);
		expect(out).toEqual([`Graph ready in pane b-existing (${baseUrl})`]);

		const calls = readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(calls).toEqual([
			["api", "call", "-s", "s-focus", "session.view", "{}"],
			[
				"api",
				"call",
				"-s",
				"s-focus",
				"session.focus_block",
				JSON.stringify({ block_id: "b-existing" }),
			],
		]);
		const registerReq = requests.find((item) => item.url.startsWith("/api/register-view"));
		expect(registerReq?.body).toEqual({ windowId: "w-existing", graphBlockId: "b-existing" });
	});

	it("mcp forwards JSON-RPC lines sequentially over stdio, skips 202 notifications, compacts responses, and exits 0 on EOF", async () => {
		const observedHeaders: Array<{ contentType: string | undefined; accept: string | undefined }> =
			[];
		const arrivalOrder: string[] = [];

		const { baseUrl, requests } = await startTestServer((req, res, body) => {
			if (req.method === "POST" && req.url === "/mcp?session=sess-mcp") {
				observedHeaders.push({
					contentType: req.headers["content-type"],
					accept: req.headers.accept,
				});
				const method =
					typeof body === "object" && body !== null && "method" in body && typeof body.method === "string"
						? body.method
						: "";
				arrivalOrder.push(method);

				if (method === "initialize") {
					setTimeout(() => {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify(
								{
									jsonrpc: "2.0",
									id: 1,
									result: {
										protocolVersion: "2025-03-26",
										serverInfo: { name: "rex-graph", version: "0.1.0" },
									},
								},
								null,
								2,
							),
						);
					}, 20);
					return;
				}
				if (method === "notifications/initialized") {
					res.writeHead(202);
					res.end();
					return;
				}
				if (method === "tools/list") {
					sendJson(res, 200, {
						jsonrpc: "2.0",
						id: 2,
						result: { tools: [{ name: "get_graph" }] },
					});
					return;
				}
			}
			sendJson(res, 404, { error: `Unhandled ${req.method} ${req.url}` });
		});

		const stdin = new PassThrough();
		const out: string[] = [];
		const err: string[] = [];

		stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
		);
		stdin.write("   \n");
		stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
		stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
		stdin.end();

		const code = await runCli(["mcp", "--session", "sess-mcp"], {
			env: { REX_GRAPH_URL: baseUrl },
			stdin,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});

		expect(err).toEqual([]);
		expect(code).toBe(0);
		expect(arrivalOrder).toEqual(["initialize", "notifications/initialized", "tools/list"]);
		expect(observedHeaders).toEqual([
			{ contentType: "application/json", accept: "application/json" },
			{ contentType: "application/json", accept: "application/json" },
			{ contentType: "application/json", accept: "application/json" },
		]);

		const mcpRequests = requests.filter((item) => item.url.startsWith("/mcp"));
		expect(mcpRequests).toEqual([
			{
				method: "POST",
				url: "/mcp?session=sess-mcp",
				body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
			},
			{
				method: "POST",
				url: "/mcp?session=sess-mcp",
				body: { jsonrpc: "2.0", method: "notifications/initialized" },
			},
			{
				method: "POST",
				url: "/mcp?session=sess-mcp",
				body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
			},
		]);

		expect(out).toHaveLength(2);
		for (const line of out) {
			expect(line).not.toContain("\n");
		}
		expect(JSON.parse(out[0] ?? "")).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: {
				protocolVersion: "2025-03-26",
				serverInfo: { name: "rex-graph", version: "0.1.0" },
			},
		});
		expect(JSON.parse(out[1] ?? "")).toEqual({
			jsonrpc: "2.0",
			id: 2,
			result: { tools: [{ name: "get_graph" }] },
		});
	});

	it("mcp falls back to session=default when REX_SESSION is unset and rex is unavailable", async () => {
		const binDir = createTempDir();
		const fakeRexPath = path.join(binDir, "rex");
		writeFileSync(fakeRexPath, `#!${process.execPath}\nprocess.exit(1);\n`, "utf8");
		chmodSync(fakeRexPath, 0o755);

		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "POST" && req.url === "/mcp?session=default") {
				sendJson(res, 200, {
					jsonrpc: "2.0",
					id: "ping-1",
					result: {},
				});
				return;
			}
			sendJson(res, 404, { error: `Unhandled ${req.method} ${req.url}` });
		});

		const stdin = new PassThrough();
		stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: "ping-1", method: "ping" })}\n`);

		const out: string[] = [];
		const err: string[] = [];
		const code = await runCli(["mcp"], {
			env: {
				REX_GRAPH_URL: baseUrl,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			},
			stdin,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});

		expect(err).toEqual([]);
		expect(code).toBe(0);
		expect(out).toEqual([JSON.stringify({ jsonrpc: "2.0", id: "ping-1", result: {} })]);
		expect(requests.filter((item) => item.url.startsWith("/mcp"))).toEqual([
			{
				method: "POST",
				url: "/mcp?session=default",
				body: { jsonrpc: "2.0", id: "ping-1", method: "ping" },
			},
		]);
	});

	it("mcp emits JSON-RPC -32603 on network failure for requests with an id and rejects extra positionals", async () => {
		const closedServer = createServer();
		await new Promise<void>((resolve, reject) => {
			closedServer.once("error", reject);
			closedServer.listen(0, "127.0.0.1", () => resolve());
		});
		const address = closedServer.address();
		if (!address || typeof address === "string") {
			throw new Error("Expected TCP server address");
		}
		const deadBaseUrl = `http://127.0.0.1:${address.port}`;
		await new Promise<void>((resolve) => {
			closedServer.close(() => resolve());
		});

		const stdin = new PassThrough();
		stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
		stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" })}\n`);
		stdin.end();

		const out: string[] = [];
		const err: string[] = [];
		const code = await runCli(["mcp", "--session", "sess-dead"], {
			env: { REX_GRAPH_URL: deadBaseUrl },
			ensureServer: async () => {},
			stdin,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});

		expect(err).toEqual([]);
		expect(code).toBe(0);
		expect(out).toHaveLength(1);
		expect(JSON.parse(out[0] ?? "")).toMatchObject({
			jsonrpc: "2.0",
			id: 0,
			error: {
				code: -32603,
			},
		});

		const usageErr: string[] = [];
		const usageCode = await runCli(["mcp", "unexpected"], {
			env: { REX_GRAPH_URL: deadBaseUrl },
			stdout: () => {},
			stderr: (line) => usageErr.push(line),
		});
		expect(usageCode).toBe(1);
		expect(usageErr).toEqual(["Usage: rex-graph mcp [--session <id>]"]);
	});

	it("starts both backend and Vite dev server on rex-graph dev and opens the dev URL", async () => {
		const { baseUrl, requests } = await startTestServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/graph?session=s-dev") {
				sendJson(res, 200, { graph: makeGraph({ sessionId: "s-dev" }) });
				return;
			}
			if (req.method === "POST" && req.url === "/api/register-view?session=s-dev") {
				sendJson(res, 200, { ok: true });
				return;
			}
			sendJson(res, 404, { error: "Not found" });
		});

		const started: string[] = [];
		let openedBaseUrl = "";
		const out: string[] = [];
		const code = await runCli(["dev", "--split"], {
			env: {
				REX_GRAPH_URL: baseUrl,
				REX_GRAPH_DEV_URL: "http://127.0.0.1:5179",
				REX_SESSION: "s-dev",
			},
			ensureServer: async (url) => {
				started.push(`api:${url}`);
			},
			ensureDevServer: async (url) => {
				started.push(`dev:${url}`);
			},
			openRexGraphTab: async (opts) => {
				openedBaseUrl = opts.baseUrl;
				return { windowId: "w-dev", graphBlockId: "b-dev" };
			},
			stdout: (line) => out.push(line),
			stderr: () => {},
		});

		expect(code).toBe(0);
		expect(started).toEqual([`api:${baseUrl}`, "dev:http://127.0.0.1:5179"]);
		expect(openedBaseUrl).toBe("http://127.0.0.1:5179");
		expect(out).toEqual(["Graph ready in pane b-dev (http://127.0.0.1:5179)"]);
		expect(requests.some((item) => item.url === "/api/register-view?session=s-dev")).toBe(true);
	});
});
