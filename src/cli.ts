#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
	AGENT_KINDS,
	type CreateNodeInput,
	DEFAULT_PORT,
	type DockInput,
	type GraphState,
	type MarkDoneInput,
	type NodePosition,
	type RegisterViewInput,
	THREAD_MODES,
	type ThreadNode,
	deriveGraphViews,
	isAgentKind,
	isNodeStatus,
	isThreadMode,
} from "./types.js";

const execFileAsync = promisify(execFile);

const EXTRA_PATH_DIRS = [
	"/Users/anthony/.local/bin",
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/Users/anthony/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
] as const;

function prependExtraPath(currentPath: string | undefined): string {
	const existing = currentPath ? currentPath.split(path.delimiter).filter(Boolean) : [];
	const extras: readonly string[] = EXTRA_PATH_DIRS;
	const merged = [...extras, ...existing.filter((dir) => !extras.includes(dir))];
	return merged.join(path.delimiter);
}

function appendMissingExtraPath(currentPath: string | undefined): string {
	const existing = currentPath ? currentPath.split(path.delimiter).filter(Boolean) : [];
	const merged = [...existing];
	for (const dir of EXTRA_PATH_DIRS) {
		if (!merged.includes(dir)) {
			merged.push(dir);
		}
	}
	return merged.join(path.delimiter);
}

process.env.PATH = prependExtraPath(process.env.PATH);

export interface OpenRexGraphTabOptions {
	readonly sessionId: string;
	readonly baseUrl: string;
	readonly currentGraph: GraphState;
}

export interface OpenRexGraphTabResult {
	readonly windowId: string;
	readonly graphBlockId: string;
}

export interface CliDeps {
	readonly env?: NodeJS.ProcessEnv;
	readonly stdin?: NodeJS.ReadableStream;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
	readonly ensureServer?: (baseUrl: string) => Promise<void>;
	readonly ensureDevServer?: (devUrl: string) => Promise<void>;
	readonly openRexGraphTab?: (opts: OpenRexGraphTabOptions) => Promise<OpenRexGraphTabResult>;
	readonly isTTY?: boolean;
	readonly runInPlace?: (pageUrl: string) => Promise<number>;
}

const DEFAULT_DEV_PORT = 5173;

const USAGE_TEXT = [
	"Usage: rex-graph [command] [options]",
	"",
	"Commands:",
	"  open [--split | --tab] [--session <id>] [--block <id>]   (default when no command is given)",
	"  dev  [--split | --tab] [--session <id>] [--block <id>]   (open with Vite HMR on port 5173)",
	"  ls [--session <id>] [--json]",
	"  delegate <title> [--agent claude|codex|agy|pi|opencode] [--mode build|discuss|orchestrate] [--from <parentId>] [--prompt <text>] [--prompt-file <path>] [--cwd <dir>] [--worktree] [--session <id>] [--json]",
	"  add <title> [--agent claude|codex|agy|pi|opencode] [--mode orchestrate|discuss|build] [--after id1,id2] [--start] [--prompt <text>] [--prompt-file <path>] [--cwd <dir>] [--worktree] [--draft] [--session <id>] [--json]",
	"  send <nodeId> <message...> [--session <id>]",
	"  report <message...> [--node <id>] [--session <id>]",
	"  read <nodeId> [--lines <n>] [--session <id>]",
	"  done [<nodeId>] [--note <text>] [--session <id>]",
	"  reopen <nodeId> [--session <id>]",
	"  start <nodeId> [--force] [--session <id>]",
	"  dock <nodeId> [--focus] [--session <id>]",
	"  undock [--session <id>]",
	"  rm <nodeId> [--session <id>]",
	"  mcp [--session <id>]",
	"  help",
].join("\n");

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNullableString(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function parseNodePosition(value: unknown): NodePosition | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value) || typeof value.x !== "number" || typeof value.y !== "number") {
		throw new Error("Invalid node position in server response.");
	}
	return { x: value.x, y: value.y };
}

function parseThreadNode(value: unknown): ThreadNode {
	if (!isRecord(value)) {
		throw new Error("Invalid thread node in server response.");
	}
	const {
		id,
		title,
		agent,
		mode,
		prompt,
		cwd,
		worktree,
		worktreeBranch,
		autoStart,
		dependsOn,
		status,
		blockId,
		note,
		createdAt,
		updatedAt,
		position,
	} = value;
	if (
		typeof id !== "string" ||
		typeof title !== "string" ||
		!isAgentKind(agent) ||
		!isThreadMode(mode) ||
		typeof prompt !== "string" ||
		typeof cwd !== "string" ||
		typeof worktree !== "boolean" ||
		!isNullableString(worktreeBranch) ||
		typeof autoStart !== "boolean" ||
		!isStringArray(dependsOn) ||
		!isNodeStatus(status) ||
		!isNullableString(blockId) ||
		typeof note !== "string" ||
		typeof createdAt !== "number" ||
		typeof updatedAt !== "number"
	) {
		throw new Error("Malformed thread node in server response.");
	}
	const parsedPosition = parseNodePosition(position);
	return {
		id,
		title,
		agent,
		mode,
		prompt,
		cwd,
		worktree,
		worktreeBranch,
		autoStart,
		dependsOn,
		status,
		blockId,
		note,
		createdAt,
		updatedAt,
		...(parsedPosition ? { position: parsedPosition } : {}),
	};
}

function parseGraphStateObject(value: unknown): GraphState | null {
	if (!isRecord(value)) {
		return null;
	}
	const { sessionId, defaultCwd, nodes, view } = value;
	if (
		typeof sessionId !== "string" ||
		typeof defaultCwd !== "string" ||
		!Array.isArray(nodes) ||
		!isRecord(view) ||
		!isNullableString(view.windowId) ||
		!isNullableString(view.graphBlockId) ||
		!isNullableString(view.dockedNodeId)
	) {
		return null;
	}
	return {
		sessionId,
		defaultCwd,
		nodes: nodes.map((item) => parseThreadNode(item)),
		view: {
			windowId: view.windowId,
			graphBlockId: view.graphBlockId,
			dockedNodeId: view.dockedNodeId,
		},
	};
}

function parseGraphResponse(payload: unknown): GraphState {
	if (isRecord(payload) && "graph" in payload) {
		const nested = parseGraphStateObject(payload.graph);
		if (nested) {
			return nested;
		}
	}
	const direct = parseGraphStateObject(payload);
	if (direct) {
		return direct;
	}
	throw new Error("Invalid graph state response from server.");
}

async function isServerHealthy(baseUrl: string): Promise<boolean> {
	try {
		const response = await fetch(`${baseUrl}/api/health`, {
			signal: AbortSignal.timeout(500),
		});
		if (!response.ok) {
			return false;
		}
		const payload: unknown = await response.json();
		return isRecord(payload) && payload.ok === true;
	} catch {
		return false;
	}
}

async function defaultEnsureServer(
	baseUrl: string,
	callerEnv: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (await isServerHealthy(baseUrl)) {
		return;
	}
	const serverScript = path.resolve(import.meta.dirname, "server.js");
	const child = spawn(process.execPath, [serverScript], {
		detached: true,
		stdio: "ignore",
		env: {
			...process.env,
			...callerEnv,
			PATH: prependExtraPath(callerEnv.PATH ?? process.env.PATH),
		},
	});
	child.unref();

	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		await delay(120);
		if (await isServerHealthy(baseUrl)) {
			return;
		}
	}
	throw new Error(`Timed out waiting for rex-graph server at ${baseUrl}`);
}

async function execRexJson(args: readonly string[], env: NodeJS.ProcessEnv): Promise<unknown> {
	const mergedEnv: NodeJS.ProcessEnv = {
		...env,
		PATH: env.PATH ? appendMissingExtraPath(env.PATH) : prependExtraPath(process.env.PATH),
	};
	const { stdout } = await execFileAsync("rex", [...args], { env: mergedEnv });
	const trimmed = stdout.trim();
	if (trimmed.length === 0) {
		return null;
	}
	const parsed: unknown = JSON.parse(trimmed);
	return isRecord(parsed) && "result" in parsed && isRecord(parsed.result)
		? parsed.result
		: parsed;
}

export async function resolveSessionId(
	flagSession: string | undefined,
	env: NodeJS.ProcessEnv,
): Promise<string> {
	const fromFlag = flagSession?.trim();
	if (fromFlag) {
		return fromFlag;
	}
	const fromGraphEnv = env.REX_GRAPH_SESSION?.trim();
	if (fromGraphEnv) {
		return fromGraphEnv;
	}
	const fromRexEnv = env.REX_SESSION?.trim();
	if (fromRexEnv) {
		return fromRexEnv;
	}
	try {
		const whoami = await execRexJson(["whoami", "--json"], env);
		if (isRecord(whoami) && typeof whoami.session_id === "string" && whoami.session_id.trim()) {
			return whoami.session_id.trim();
		}
	} catch {}
	try {
		const listed = await execRexJson(["ls", "--json"], env);
		if (isRecord(listed) && Array.isArray(listed.sessions)) {
			const first = listed.sessions[0];
			if (isRecord(first) && typeof first.session_id === "string" && first.session_id.trim()) {
				return first.session_id.trim();
			}
		} else if (Array.isArray(listed)) {
			const first = listed[0];
			if (isRecord(first) && typeof first.session_id === "string" && first.session_id.trim()) {
				return first.session_id.trim();
			}
		}
	} catch {}
	throw new Error(
		"Could not resolve a Rex session. Pass --session <id>, set REX_SESSION, or run inside a live Rex session.",
	);
}

async function resolveOptionalSessionId(
	flagSession: string | undefined,
	env: NodeJS.ProcessEnv,
): Promise<string> {
	try {
		return await resolveSessionId(flagSession, env);
	} catch {
		return "default";
	}
}

type ExtractedJsonRpcId =
	| { readonly hasId: true; readonly id: string | number | null }
	| { readonly hasId: false };

function extractJsonRpcId(rawLine: string): ExtractedJsonRpcId {
	try {
		const parsed: unknown = JSON.parse(rawLine);
		if (!isRecord(parsed) || !("id" in parsed)) {
			return { hasId: false };
		}
		const { id } = parsed;
		if (typeof id === "string" || typeof id === "number" || id === null) {
			return { hasId: true, id };
		}
		return { hasId: false };
	} catch {
		return { hasId: false };
	}
}

function formatMcpResponseLine(rawBody: string): string {
	const trimmed = rawBody.trim();
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return JSON.stringify(parsed);
	} catch {
		return trimmed.replace(/\r?\n/g, " ");
	}
}

async function forwardMcpLine(
	endpoint: string,
	line: string,
	stdout: (line: string) => void,
): Promise<void> {
	try {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: line,
		});
		if (response.status === 202 || response.status === 204) {
			return;
		}
		const body = await response.text();
		if (body.trim().length === 0) {
			return;
		}
		stdout(formatMcpResponseLine(body));
	} catch (error: unknown) {
		const extracted = extractJsonRpcId(line);
		if (!extracted.hasId) {
			return;
		}
		const message = error instanceof Error ? error.message : String(error);
		stdout(
			JSON.stringify({
				jsonrpc: "2.0",
				id: extracted.id,
				error: {
					code: -32603,
					message,
				},
			}),
		);
	}
}

async function runMcpStdioBridge(opts: {
	readonly endpoint: string;
	readonly stdin: NodeJS.ReadableStream;
	readonly stdout: (line: string) => void;
}): Promise<void> {
	const rl = createInterface({
		input: opts.stdin,
		crlfDelay: Infinity,
		terminal: false,
	});
	try {
		for await (const rawLine of rl) {
			const line = rawLine.trim();
			if (line.length === 0) {
				continue;
			}
			await forwardMcpLine(opts.endpoint, line, opts.stdout);
		}
	} finally {
		rl.close();
	}
}

function layoutContainsBlock(layout: unknown, targetBlockId: string): boolean {
	if (Array.isArray(layout)) {
		return layout.some((entry) => layoutContainsBlock(entry, targetBlockId));
	}
	if (!isRecord(layout)) {
		return false;
	}
	if (layout.block_id === targetBlockId) {
		return true;
	}
	if (
		isRecord(layout.block) &&
		(layout.block.block_id === targetBlockId || layout.block.id === targetBlockId)
	) {
		return true;
	}
	if (isRecord(layout.split)) {
		if (
			layoutContainsBlock(layout.split.before, targetBlockId) ||
			layoutContainsBlock(layout.split.after, targetBlockId)
		) {
			return true;
		}
	}
	if (
		layoutContainsBlock(layout.before, targetBlockId) ||
		layoutContainsBlock(layout.after, targetBlockId)
	) {
		return true;
	}
	if (Array.isArray(layout.children) && layoutContainsBlock(layout.children, targetBlockId)) {
		return true;
	}
	return false;
}

function findWindowForBlock(viewPayload: unknown, targetBlockId: string): string | null {
	if (!isRecord(viewPayload)) {
		return null;
	}
	const windows = Array.isArray(viewPayload.windows)
		? viewPayload.windows
		: isRecord(viewPayload.view) && Array.isArray(viewPayload.view.windows)
			? viewPayload.view.windows
			: [];

	for (const win of windows) {
		if (!isRecord(win)) {
			continue;
		}
		const windowId =
			typeof win.window_id === "string"
				? win.window_id
				: typeof win.id === "string"
					? win.id
					: null;
		if (!windowId) {
			continue;
		}
		if ("layout" in win && layoutContainsBlock(win.layout, targetBlockId)) {
			return windowId;
		}
		if ("tiled" in win) {
			if (
				isRecord(win.tiled) &&
				layoutContainsBlock(win.tiled.layout ?? win.tiled, targetBlockId)
			) {
				return windowId;
			}
			if (
				Array.isArray(win.tiled) &&
				win.tiled.some((layer) =>
					isRecord(layer) ? layoutContainsBlock(layer.layout ?? layer, targetBlockId) : false,
				)
			) {
				return windowId;
			}
		}
		if (Array.isArray(win.layers)) {
			for (const layer of win.layers) {
				if (!isRecord(layer)) {
					continue;
				}
				if (typeof layer.kind === "string" && layer.kind !== "tiled") {
					continue;
				}
				if (layoutContainsBlock(layer.layout, targetBlockId)) {
					return windowId;
				}
				if (
					isRecord(layer.tiled) &&
					layoutContainsBlock(layer.tiled.layout ?? layer.tiled, targetBlockId)
				) {
					return windowId;
				}
			}
		}
	}
	return null;
}

function buildGraphPageUrl(
	baseUrl: string,
	sessionId: string,
	windowId: string,
	graphBlockId: string,
): string {
	return `${baseUrl}/?session=${encodeURIComponent(sessionId)}&window=${encodeURIComponent(windowId)}&block=${encodeURIComponent(graphBlockId)}`;
}

async function launchTerminalBrowserInBlock(
	sessionId: string,
	graphBlockId: string,
	pageUrl: string,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const mergedEnv: NodeJS.ProcessEnv = {
		...env,
		PATH: env.PATH ? appendMissingExtraPath(env.PATH) : prependExtraPath(process.env.PATH),
	};
	const writePayload = JSON.stringify({
		data: `exec terminal-browser open ${JSON.stringify(pageUrl)}\r`,
	});
	await execFileAsync(
		"rex",
		["block", "call", "-s", sessionId, "-b", graphBlockId, "write", writePayload],
		{ env: mergedEnv },
	);
}

async function runTerminalBrowserInPlace(
	pageUrl: string,
	env: NodeJS.ProcessEnv,
): Promise<number> {
	const mergedEnv: NodeJS.ProcessEnv = {
		...env,
		PATH: env.PATH ? appendMissingExtraPath(env.PATH) : prependExtraPath(process.env.PATH),
	};
	return new Promise((resolve, reject) => {
		const child = spawn("terminal-browser", ["open", pageUrl], {
			stdio: "inherit",
			env: mergedEnv,
		});
		child.on("error", reject);
		child.on("close", (code) => {
			resolve(code ?? 0);
		});
	});
}

async function resolveCurrentPane(
	sessionId: string,
	requestedBlockId: string | undefined,
	env: NodeJS.ProcessEnv,
): Promise<{ windowId: string; blockId: string } | null> {
	let blockId = requestedBlockId?.trim() || env.REX_BLOCK?.trim() || "";
	let windowId = "";
	if (!blockId) {
		try {
			const whoami = await execRexJson(["whoami", "--json"], env);
			if (isRecord(whoami)) {
				if (typeof whoami.block_id === "string" && whoami.block_id.trim()) {
					blockId = whoami.block_id.trim();
				}
				if (typeof whoami.window_id === "string" && whoami.window_id.trim()) {
					windowId = whoami.window_id.trim();
				}
			}
		} catch {}
	}
	if (!blockId) {
		return null;
	}
	if (!windowId) {
		try {
			const viewPayload = await execRexJson(
				["api", "call", "-s", sessionId, "session.view", "{}"],
				env,
			);
			windowId = findWindowForBlock(viewPayload, blockId) ?? "";
		} catch {}
	}
	return { windowId, blockId };
}

async function createDefaultOpenRexGraphTab(
	opts: OpenRexGraphTabOptions,
	env: NodeJS.ProcessEnv,
	placement: "split" | "tab",
	anchorBlockId?: string,
): Promise<OpenRexGraphTabResult> {
	const { sessionId, baseUrl, currentGraph } = opts;
	const viewPayload = await execRexJson(
		["api", "call", "-s", sessionId, "session.view", "{}"],
		env,
	);

	const existingGraphBlockId = currentGraph.view.graphBlockId;
	if (existingGraphBlockId) {
		const foundWindowId = findWindowForBlock(viewPayload, existingGraphBlockId);
		if (foundWindowId) {
			await execRexJson(
				[
					"api",
					"call",
					"-s",
					sessionId,
					"session.focus_block",
					JSON.stringify({ block_id: existingGraphBlockId }),
				],
				env,
			);
			return { windowId: foundWindowId, graphBlockId: existingGraphBlockId };
		}
	}

	if (placement === "split") {
		const resolvedAnchor = anchorBlockId?.trim() || env.REX_BLOCK?.trim() || undefined;
		const anchorWindowId = resolvedAnchor
			? findWindowForBlock(viewPayload, resolvedAnchor)
			: null;
		const splitSpec: Record<string, unknown> = {
			direction: "horizontal",
			side: "after",
			ratio: 0.45,
			focus: true,
			layout: {
				block: {
					flavor: "com.superlogical.terminal.shell",
					label: "graph",
				},
			},
		};
		if (resolvedAnchor && anchorWindowId) {
			splitSpec.anchor_id = resolvedAnchor;
		}
		const created = await execRexJson(
			["api", "call", "-s", sessionId, "session.new_split", JSON.stringify(splitSpec)],
			env,
		);
		if (!isRecord(created) || !Array.isArray(created.block_ids)) {
			throw new Error("Unexpected response from rex session.new_split.");
		}
		const graphBlockId = created.block_ids[0];
		if (typeof graphBlockId !== "string" || graphBlockId.length === 0) {
			throw new Error("rex session.new_split did not return a graph block ID.");
		}
		let windowId = anchorWindowId;
		if (!windowId) {
			const updatedView = await execRexJson(
				["api", "call", "-s", sessionId, "session.view", "{}"],
				env,
			);
			windowId = findWindowForBlock(updatedView, graphBlockId) ?? "";
		}
		const pageUrl = buildGraphPageUrl(baseUrl, sessionId, windowId, graphBlockId);
		await launchTerminalBrowserInBlock(sessionId, graphBlockId, pageUrl, env);
		return { windowId, graphBlockId };
	}

	const newWindowSpec = JSON.stringify({
		window_label: "Graph",
		focus: true,
		layout: {
			block: {
				flavor: "com.superlogical.terminal.shell",
				label: "graph",
			},
		},
	});
	const created = await execRexJson(
		["api", "call", "-s", sessionId, "session.new_window", newWindowSpec],
		env,
	);
	if (!isRecord(created) || typeof created.window_id !== "string" || !Array.isArray(created.block_ids)) {
		throw new Error("Unexpected response from rex session.new_window.");
	}
	const graphBlockId = created.block_ids[0];
	if (typeof graphBlockId !== "string" || graphBlockId.length === 0) {
		throw new Error("rex session.new_window did not return a graph block ID.");
	}
	const windowId = created.window_id;
	const pageUrl = buildGraphPageUrl(baseUrl, sessionId, windowId, graphBlockId);
	await launchTerminalBrowserInBlock(sessionId, graphBlockId, pageUrl, env);
	return { windowId, graphBlockId };
}

async function requestJson(url: string, init?: RequestInit): Promise<unknown> {
	const headers = new Headers(init?.headers);
	if (init?.body !== undefined && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	const response = await fetch(url, { ...init, headers });
	const rawText = await response.text();
	let parsed: unknown = null;
	if (rawText.trim().length > 0) {
		try {
			parsed = JSON.parse(rawText);
		} catch {
			parsed = rawText;
		}
	}
	if (!response.ok) {
		if (isRecord(parsed)) {
			if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
				throw new Error(parsed.error);
			}
			if (typeof parsed.message === "string" && parsed.message.trim().length > 0) {
				throw new Error(parsed.message);
			}
		}
		if (typeof parsed === "string" && parsed.trim().length > 0) {
			throw new Error(parsed.trim());
		}
		throw new Error(`HTTP ${response.status} ${response.statusText}`);
	}
	return parsed;
}

function formatLsLines(graph: GraphState): string[] {
	if (graph.nodes.length === 0) {
		return ["(empty graph)"];
	}
	const views = deriveGraphViews(graph.nodes);
	const rows = graph.nodes.map((node) => {
		const view = views.get(node.id);
		return {
			id: node.id,
			headerKind: view?.headerKind ?? "DRAFT",
			pillLabel: view?.pillLabel ?? node.status,
			modeAgent: `${node.mode}:${node.agent}`,
			title: node.title,
			dependsOn: node.dependsOn,
		};
	});

	const idWidth = Math.max(...rows.map((row) => row.id.length));
	const headerWidth = Math.max(...rows.map((row) => row.headerKind.length));
	const pillWidth = Math.max(...rows.map((row) => row.pillLabel.length));
	const modeAgentWidth = Math.max(...rows.map((row) => row.modeAgent.length));

	return rows.map((row) => {
		const prefix = [
			row.id.padEnd(idWidth),
			row.headerKind.padEnd(headerWidth),
			row.pillLabel.padEnd(pillWidth),
			row.modeAgent.padEnd(modeAgentWidth),
			row.title,
		].join("  ");
		return row.dependsOn.length > 0 ? `${prefix}  deps=[${row.dependsOn.join(",")}]` : prefix;
	});
}

async function isViteHealthy(devUrl: string): Promise<boolean> {
	try {
		const response = await fetch(`${devUrl}/@vite/client`, {
			signal: AbortSignal.timeout(500),
		});
		return response.ok;
	} catch {
		return false;
	}
}

async function defaultEnsureDevServer(
	devUrl: string,
	callerEnv: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (await isViteHealthy(devUrl)) {
		return;
	}
	const parsedUrl = new URL(devUrl);
	const port = parsedUrl.port || String(DEFAULT_DEV_PORT);
	const projectRoot = path.resolve(import.meta.dirname, "../..");
	const viteBin = path.resolve(projectRoot, "node_modules/vite/bin/vite.js");
	const child = spawn(
		process.execPath,
		[viteBin, "--host", "127.0.0.1", "--port", port, "--strictPort"],
		{
			cwd: projectRoot,
			detached: true,
			stdio: "ignore",
			env: {
				...process.env,
				...callerEnv,
				PATH: prependExtraPath(callerEnv.PATH ?? process.env.PATH),
			},
		},
	);
	child.unref();

	const deadline = Date.now() + 6000;
	while (Date.now() < deadline) {
		await delay(150);
		if (await isViteHealthy(devUrl)) {
			return;
		}
	}
	throw new Error(`Timed out waiting for Vite dev server at ${devUrl}`);
}

export async function runCli(argv: string[], deps?: CliDeps): Promise<number> {
	process.env.PATH = prependExtraPath(process.env.PATH);
	const env = deps?.env ?? process.env;
	const stdin = deps?.stdin ?? process.stdin;
	const stdout = deps?.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
	const stderr = deps?.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
	const ensureServer = deps?.ensureServer ?? ((url: string) => defaultEnsureServer(url, env));
	const ensureDevServer =
		deps?.ensureDevServer ?? ((url: string) => defaultEnsureDevServer(url, env));

	const rawBaseUrl =
		env.REX_GRAPH_URL ?? `http://127.0.0.1:${env.REX_GRAPH_PORT ?? String(DEFAULT_PORT)}`;
	const baseUrl = rawBaseUrl.replace(/\/+$/, "");
	const rawDevUrl =
		env.REX_GRAPH_DEV_URL ?? `http://127.0.0.1:${env.REX_GRAPH_DEV_PORT ?? String(DEFAULT_DEV_PORT)}`;
	const devUrl = rawDevUrl.replace(/\/+$/, "");

	try {
		const parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: true,
			options: {
				help: { type: "boolean", short: "h" },
				session: { type: "string" },
				block: { type: "string" },
				split: { type: "boolean" },
				tab: { type: "boolean" },
				json: { type: "boolean" },
				agent: { type: "string" },
				mode: { type: "string" },
				after: { type: "string" },
				from: { type: "string" },
				node: { type: "string" },
				lines: { type: "string" },
				start: { type: "boolean" },
				prompt: { type: "string" },
				"prompt-file": { type: "string" },
				cwd: { type: "string" },
				worktree: { type: "boolean" },
				draft: { type: "boolean" },
				note: { type: "string" },
				force: { type: "boolean" },
				focus: { type: "boolean" },
			},
		});

		const { values: flags, positionals } = parsed;
		const command = positionals[0] ?? "open";

		const resolveCallerNodeId = async (
			explicitId: string | undefined,
			sessionId: string,
			fallbackToSoleHead: boolean,
		): Promise<string | undefined> => {
			if (explicitId && explicitId.trim().length > 0) {
				return explicitId.trim();
			}
			const envNodeId = env.REX_GRAPH_NODE_ID?.trim();
			if (envNodeId) {
				return envNodeId;
			}
			const envBlockId = env.REX_BLOCK?.trim();
			if (!envBlockId && !fallbackToSoleHead) {
				return undefined;
			}
			const graphPayload = await requestJson(
				`${baseUrl}/api/graph?session=${encodeURIComponent(sessionId)}`,
			);
			const graph = parseGraphResponse(graphPayload);
			if (envBlockId) {
				const matched = graph.nodes.find((node) => node.blockId === envBlockId);
				if (matched) {
					return matched.id;
				}
			}
			if (fallbackToSoleHead) {
				const roots = graph.nodes.filter((node) => node.dependsOn.length === 0);
				if (roots.length === 1 && roots[0]) {
					return roots[0].id;
				}
			}
			return undefined;
		};

		if (flags.help || command === "help") {
			stdout(USAGE_TEXT);
			return 0;
		}

		switch (command) {
			case "open":
			case "dev": {
				const isDev = command === "dev";
				if (positionals.length > 1) {
					throw new Error(
						`Usage: rex-graph ${command} [--split | --tab] [--session <id>] [--block <id>]`,
					);
				}
				if (flags.split && flags.tab) {
					throw new Error("Cannot pass both --split and --tab.");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				if (isDev) {
					await ensureDevServer(devUrl);
				}
				const uiUrl = isDev ? devUrl : baseUrl;
				const graphPayload = await requestJson(
					`${baseUrl}/api/graph?session=${encodeURIComponent(sessionId)}`,
				);
				const currentGraph = parseGraphResponse(graphPayload);
				const requestedBlockId = flags.block?.trim() || undefined;
				const interactive = deps?.isTTY ?? Boolean(process.stdout.isTTY);

				if (interactive && !flags.split && !flags.tab && !deps?.openRexGraphTab) {
					const pane = await resolveCurrentPane(sessionId, requestedBlockId, env);
					if (pane) {
						const registerInput: RegisterViewInput = {
							windowId: pane.windowId,
							graphBlockId: pane.blockId,
						};
						await requestJson(
							`${baseUrl}/api/register-view?session=${encodeURIComponent(sessionId)}`,
							{
								method: "POST",
								body: JSON.stringify(registerInput),
							},
						);
						const pageUrl = buildGraphPageUrl(uiUrl, sessionId, pane.windowId, pane.blockId);
						const runInPlace =
							deps?.runInPlace ?? ((url: string) => runTerminalBrowserInPlace(url, env));
						return await runInPlace(pageUrl);
					}
				}

				const placement: "split" | "tab" = flags.tab ? "tab" : "split";
				const tabResult = deps?.openRexGraphTab
					? await deps.openRexGraphTab({
							sessionId,
							baseUrl: uiUrl,
							currentGraph: requestedBlockId
								? {
										...currentGraph,
										view: { ...currentGraph.view, graphBlockId: requestedBlockId },
									}
								: currentGraph,
						})
					: await createDefaultOpenRexGraphTab(
							{ sessionId, baseUrl: uiUrl, currentGraph },
							env,
							placement,
							requestedBlockId,
						);

				const registerInput: RegisterViewInput = {
					windowId: tabResult.windowId,
					graphBlockId: tabResult.graphBlockId,
				};
				await requestJson(
					`${baseUrl}/api/register-view?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify(registerInput),
					},
				);
				stdout(`Graph ready in pane ${tabResult.graphBlockId} (${uiUrl})`);
				return 0;
			}

			case "ls": {
				if (positionals.length > 1) {
					throw new Error("Usage: rex-graph ls [--session <id>] [--json]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const graphPayload = await requestJson(
					`${baseUrl}/api/graph?session=${encodeURIComponent(sessionId)}`,
				);
				const graph = parseGraphResponse(graphPayload);
				if (flags.json) {
					stdout(JSON.stringify(graph, null, 2));
				} else {
					for (const line of formatLsLines(graph)) {
						stdout(line);
					}
				}
				return 0;
			}

			case "delegate":
			case "add": {
				const isDelegate = command === "delegate";
				const title = positionals[1]?.trim();
				if (!title || positionals.length > 2) {
					throw new Error(
						isDelegate
							? "Usage: rex-graph delegate <title> [--agent claude|codex|agy|pi|opencode] [--mode build|discuss] [--from <parentId>] [--prompt <text>] [options]"
							: "Usage: rex-graph add <title> [--agent claude|codex|agy|pi|opencode] [--mode discuss|build] [options]",
					);
				}
				let agent: CreateNodeInput["agent"];
				if (flags.agent !== undefined) {
					if (!isAgentKind(flags.agent)) {
						throw new Error(
							`Invalid --agent "${flags.agent}". Must be one of: ${AGENT_KINDS.join(", ")}.`,
						);
					}
					agent = flags.agent;
				}
				let mode: CreateNodeInput["mode"] = isDelegate ? "build" : undefined;
				if (flags.mode !== undefined) {
					if (!isThreadMode(flags.mode)) {
						throw new Error(
							`Invalid --mode "${flags.mode}". Must be one of: ${THREAD_MODES.join(", ")}.`,
						);
					}
					mode = flags.mode;
				}
				if (flags.prompt !== undefined && flags["prompt-file"] !== undefined) {
					throw new Error("Cannot pass both --prompt and --prompt-file.");
				}
				const promptText =
					flags["prompt-file"] !== undefined
						? readFileSync(flags["prompt-file"], "utf8")
						: flags.prompt;

				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);

				let dependsOn =
					flags.after !== undefined
						? flags.after
								.split(",")
								.map((part) => part.trim())
								.filter((part) => part.length > 0)
						: [];

				if (isDelegate && dependsOn.length === 0) {
					const parentId = await resolveCallerNodeId(flags.from, sessionId, true);
					if (parentId) {
						dependsOn = [parentId];
					}
				} else if (flags.from && dependsOn.length === 0) {
					dependsOn = [flags.from.trim()];
				}

				if (isDelegate && dependsOn.length > 0) {
					for (const parentId of dependsOn) {
						await requestJson(
							`${baseUrl}/api/nodes/${encodeURIComponent(parentId)}?session=${encodeURIComponent(sessionId)}`,
							{
								method: "PATCH",
								body: JSON.stringify({ mode: "orchestrate" }),
							},
						).catch(() => undefined);
					}
				}

				const startNow = isDelegate ? !flags.draft : Boolean(flags.start);
				const createInput: CreateNodeInput = {
					title,
					...(agent !== undefined ? { agent } : {}),
					...(mode !== undefined ? { mode } : {}),
					...(promptText !== undefined ? { prompt: promptText } : {}),
					cwd: flags.cwd ?? process.cwd(),
					worktree: Boolean(flags.worktree),
					autoStart: !flags.draft,
					...(startNow ? { startNow: true } : {}),
					dependsOn,
				};

				const res = await requestJson(
					`${baseUrl}/api/nodes?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify(createInput),
					},
				);
				if (flags.json) {
					stdout(JSON.stringify(res, null, 2));
					return 0;
				}
				if (!isRecord(res) || !isRecord(res.node) || typeof res.node.id !== "string") {
					throw new Error("Invalid create node response from server.");
				}
				stdout(res.node.id);
				return 0;
			}

			case "send": {
				const targetId = positionals[1]?.trim();
				const message = positionals.slice(2).join(" ").trim();
				if (!targetId || !message) {
					throw new Error("Usage: rex-graph send <nodeId> <message...> [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const fromNodeId = await resolveCallerNodeId(flags.from, sessionId, false);
				await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(targetId)}/send?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify({
							message,
							...(fromNodeId && fromNodeId !== targetId ? { fromNodeId } : {}),
						}),
					},
				);
				stdout(`Sent to ${targetId}`);
				return 0;
			}

			case "report": {
				const message = positionals.slice(1).join(" ").trim();
				if (!message) {
					throw new Error("Usage: rex-graph report <message...> [--node <id>] [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const childId = await resolveCallerNodeId(flags.node, sessionId, false);
				if (!childId) {
					throw new Error(
						"Missing child node ID for 'report'. Pass --node <id> or run inside a rex-graph pane.",
					);
				}
				const res = await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(childId)}/report?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify({ message }),
					},
				);
				const targets =
					isRecord(res) && isStringArray(res.targetNodeIds) ? res.targetNodeIds : [];
				if (targets.length > 0) {
					stdout(`Reported to ${targets.join(", ")}`);
				} else {
					stdout(`Recorded update on ${childId} (no active parent pane to notify)`);
				}
				return 0;
			}

			case "read": {
				const targetId = positionals[1]?.trim();
				if (!targetId || positionals.length > 2) {
					throw new Error("Usage: rex-graph read <nodeId> [--lines <n>] [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const rawLines = flags.lines !== undefined ? Number(flags.lines) : 80;
				const lines = Number.isFinite(rawLines) && rawLines > 0 ? Math.floor(rawLines) : 80;
				const res = await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(targetId)}/output?session=${encodeURIComponent(sessionId)}&lines=${lines}`,
				);
				if (isRecord(res) && typeof res.output === "string") {
					stdout(res.output);
				}
				return 0;
			}

			case "done": {
				if (positionals.length > 2) {
					throw new Error("Usage: rex-graph done [<nodeId>] [--note <text>] [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const nodeId = await resolveCallerNodeId(positionals[1], sessionId, false);
				if (!nodeId) {
					throw new Error(
						"Missing node ID for 'done'. Pass <nodeId> or set REX_GRAPH_NODE_ID.",
					);
				}
				const doneInput: MarkDoneInput =
					flags.note !== undefined ? { note: flags.note } : {};
				const res = await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/done?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify(doneInput),
					},
				);
				const completedId =
					isRecord(res) && isRecord(res.node) && typeof res.node.id === "string"
						? res.node.id
						: nodeId;
				const startedIds =
					isRecord(res) && isStringArray(res.startedIds) ? res.startedIds : [];
				const notifiedParentIds =
					isRecord(res) && isStringArray(res.notifiedParentIds) ? res.notifiedParentIds : [];
				const details: string[] = [];
				if (startedIds.length > 0) {
					details.push(`started: ${startedIds.join(", ")}`);
				}
				if (notifiedParentIds.length > 0) {
					details.push(`notified parent: ${notifiedParentIds.join(", ")}`);
				}
				if (details.length > 0) {
					stdout(`Completed ${completedId} (${details.join("; ")})`);
				} else {
					stdout(`Completed ${completedId}`);
				}
				return 0;
			}

			case "reopen": {
				const nodeId = positionals[1]?.trim();
				if (!nodeId || positionals.length > 2) {
					throw new Error("Usage: rex-graph reopen <nodeId> [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const res = await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/reopen?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: "{}",
					},
				);
				const reopenedId =
					isRecord(res) && isRecord(res.node) && typeof res.node.id === "string"
						? res.node.id
						: nodeId;
				stdout(`Reopened ${reopenedId}`);
				return 0;
			}

			case "start": {
				const nodeId = positionals[1]?.trim();
				if (!nodeId || positionals.length > 2) {
					throw new Error("Usage: rex-graph start <nodeId> [--force] [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const forceParam = flags.force ? "&force=1" : "";
				const res = await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/start?session=${encodeURIComponent(sessionId)}${forceParam}`,
					{
						method: "POST",
						body: "{}",
					},
				);
				const startedId =
					isRecord(res) && isRecord(res.node) && typeof res.node.id === "string"
						? res.node.id
						: nodeId;
				const blockId =
					isRecord(res) && isRecord(res.node) && typeof res.node.blockId === "string"
						? res.node.blockId
						: "none";
				stdout(`Started ${startedId} (block: ${blockId})`);
				return 0;
			}

			case "dock": {
				const nodeId = positionals[1]?.trim();
				if (!nodeId || positionals.length > 2) {
					throw new Error("Usage: rex-graph dock <nodeId> [--focus] [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const dockInput: DockInput = {
					nodeId,
					focus: Boolean(flags.focus),
				};
				await requestJson(
					`${baseUrl}/api/dock?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify(dockInput),
					},
				);
				stdout(`Docked ${nodeId}`);
				return 0;
			}

			case "undock": {
				if (positionals.length > 1) {
					throw new Error("Usage: rex-graph undock [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const undockInput: DockInput = { nodeId: null };
				await requestJson(
					`${baseUrl}/api/dock?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						body: JSON.stringify(undockInput),
					},
				);
				stdout("Undocked");
				return 0;
			}

			case "rm": {
				const nodeId = positionals[1]?.trim();
				if (!nodeId || positionals.length > 2) {
					throw new Error("Usage: rex-graph rm <nodeId> [--session <id>]");
				}
				const sessionId = await resolveSessionId(flags.session, env);
				await ensureServer(baseUrl);
				await requestJson(
					`${baseUrl}/api/nodes/${encodeURIComponent(nodeId)}?session=${encodeURIComponent(sessionId)}`,
					{
						method: "DELETE",
					},
				);
				stdout(`Removed ${nodeId}`);
				return 0;
			}

			case "mcp": {
				if (positionals.length > 1) {
					throw new Error("Usage: rex-graph mcp [--session <id>]");
				}
				const sessionId = await resolveOptionalSessionId(flags.session, env);
				await ensureServer(baseUrl);
				const endpoint = `${baseUrl}/mcp?session=${encodeURIComponent(sessionId)}`;
				await runMcpStdioBridge({ endpoint, stdin, stdout });
				return 0;
			}

			default:
				throw new Error(`Unknown command "${command}". Run "rex-graph help" for usage.`);
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		stderr(message);
		return 1;
	}
}

function isDirectExecution(): boolean {
	const entry = process.argv[1];
	if (!entry) {
		return false;
	}
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(entry) === fileURLToPath(import.meta.url);
	}
}

if (isDirectExecution()) {
	void runCli(process.argv.slice(2)).then((code) => {
		process.exitCode = code;
	});
}
