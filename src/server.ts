import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type DevChatProvider,
	type McpBackend,
	createMcpTraceRegistry,
	getMcpServerMetadata,
	handleMcpJsonRpc,
	listOpenCodeModels,
	makeMcpParseErrorResponse,
	persistDevChatImages,
	runDevChat,
} from "./mcp.js";
import {
	type RexAdapter,
	type RexEventSubscription,
	type RexSessionEvent,
	createLiveRexAdapter,
} from "./rex.js";
import {
	type AgentKind,
	type AppCommandRequest,
	type AppCommandResult,
	type CreateNodeInput,
	DEFAULT_PORT,
	type DerivedNodeView,
	type DevChatAttachment,
	type DevChatEntry,
	type DevChatImage,
	type DevChatMessage,
	type DevChatRequest,
	type DevChatRunState,
	type DevChatState,
	type DevChatStreamEvent,
	type DevChatToolTrace,
	type DockInput,
	type GraphResponse,
	type GraphState,
	type GraphViewBinding,
	type HealthResponse,
	type MarkDoneInput,
	type MarkDoneResponse,
	type NodeMutationResponse,
	type NodePosition,
	type NodeStatus,
	type ReadThreadOutputResponse,
	type RegisterViewInput,
	type SendMessageInput,
	type SendMessageResponse,
	type ThreadMode,
	type ThreadNode,
	type UiBundleVersion,
	type UiClientState,
	type UiPanelSummary,
	type UiStatusFilter,
	type UpdateNodeInput,
	deriveGraphViews,
	findReadyAutoStartIds,
	isAgentKind,
	isNodeStatus,
	isThreadMode,
	wouldCreateCycle,
} from "./types.js";

export interface GraphServerOptions {
	readonly port?: number;
	readonly stateDir?: string;
	readonly uiDistDir?: string;
	readonly projectRoot?: string;
	readonly rex?: RexAdapter;
	readonly devMode?: boolean;
	readonly hotReload?: boolean;
	readonly watchUiDist?: boolean;
	readonly opencodeBin?: string;
	readonly claudeBin?: string;
	readonly devChatProvider?: DevChatProvider;
}

export interface GraphServerHandle {
	readonly server: http.Server;
	start(): Promise<number>;
	close(): Promise<void>;
}

type ParseResult<T> =
	| { readonly kind: "ok"; readonly value: T }
	| { readonly kind: "error"; readonly message: string };

interface PendingAppCommand {
	readonly resolve: (result: AppCommandResult) => void;
	readonly timer: NodeJS.Timeout;
}

interface SessionContext {
	graph: GraphState;
	uiState: UiClientState | null;
	readonly sseClients: Set<http.ServerResponse>;
	readonly pendingCommands: Map<string, PendingAppCommand>;
	readonly seenWorking: Set<string>;
	readonly dismissedBlockIds: Set<string>;
	agentsScanned: boolean;
	subscription: RexEventSubscription | null;
	queue: Promise<void>;
}

class ActionError extends Error {
	readonly statusCode: number;

	constructor(statusCode: number, message: string) {
		super(message);
		this.statusCode = statusCode;
	}
}

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
	"Access-Control-Allow-Headers":
		"Content-Type, Accept, Mcp-Session-Id, x-rex-graph-dev, x-rex-graph-trace-id",
};

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_DEV_CHAT_BODY_BYTES = 20 * 1024 * 1024;
const MAX_DEV_CHAT_IMAGES = 6;
const IMAGE_DATA_URL_PREFIX = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/;
const APP_COMMAND_TIMEOUT_MS = 5000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodePosition(value: unknown): value is NodePosition {
	return (
		isRecord(value) &&
		typeof value.x === "number" &&
		Number.isFinite(value.x) &&
		typeof value.y === "number" &&
		Number.isFinite(value.y)
	);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function toSafeSessionFileStem(sessionId: string): string {
	const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
	return cleaned.length > 0 ? cleaned : "default";
}

function parsePersistedNode(raw: unknown): ThreadNode | null {
	if (!isRecord(raw)) {
		return null;
	}
	if (
		typeof raw.id !== "string" ||
		typeof raw.title !== "string" ||
		!isAgentKind(raw.agent) ||
		!isThreadMode(raw.mode) ||
		typeof raw.prompt !== "string" ||
		typeof raw.cwd !== "string" ||
		typeof raw.worktree !== "boolean" ||
		(raw.worktreeBranch !== null && typeof raw.worktreeBranch !== "string") ||
		typeof raw.autoStart !== "boolean" ||
		!isStringArray(raw.dependsOn) ||
		!isNodeStatus(raw.status) ||
		(raw.blockId !== null && typeof raw.blockId !== "string") ||
		typeof raw.note !== "string" ||
		typeof raw.createdAt !== "number" ||
		typeof raw.updatedAt !== "number"
	) {
		return null;
	}
	const base: ThreadNode = {
		id: raw.id,
		title: raw.title,
		agent: raw.agent,
		mode: raw.mode,
		prompt: raw.prompt,
		cwd: raw.cwd,
		worktree: raw.worktree,
		worktreeBranch: raw.worktreeBranch,
		autoStart: raw.autoStart,
		dependsOn: raw.dependsOn,
		status: raw.status,
		blockId: raw.blockId,
		...(raw.external === true ? { external: true } : {}),
		note: raw.note,
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt,
	};
	if (isNodePosition(raw.position)) {
		return { ...base, position: { x: raw.position.x, y: raw.position.y } };
	}
	return base;
}

function parsePersistedGraphState(raw: unknown, fallbackSessionId: string): GraphState | null {
	if (!isRecord(raw) || !Array.isArray(raw.nodes)) {
		return null;
	}
	const nodes: ThreadNode[] = [];
	for (const item of raw.nodes) {
		const parsedNode = parsePersistedNode(item);
		if (!parsedNode) {
			return null;
		}
		nodes.push(parsedNode);
	}
	const rawView = isRecord(raw.view) ? raw.view : null;
	const view: GraphViewBinding = {
		windowId: rawView && typeof rawView.windowId === "string" ? rawView.windowId : null,
		graphBlockId: rawView && typeof rawView.graphBlockId === "string" ? rawView.graphBlockId : null,
		dockedNodeId: rawView && typeof rawView.dockedNodeId === "string" ? rawView.dockedNodeId : null,
	};
	return {
		sessionId: typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : fallbackSessionId,
		defaultCwd:
			typeof raw.defaultCwd === "string" && raw.defaultCwd ? raw.defaultCwd : process.cwd(),
		nodes,
		view,
	};
}

function parseRegisterViewInput(raw: unknown): ParseResult<RegisterViewInput> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (typeof raw.graphBlockId !== "string" || raw.graphBlockId.trim().length === 0) {
		return { kind: "error", message: "graphBlockId must be a non-empty string" };
	}
	if (raw.windowId !== undefined && raw.windowId !== null && typeof raw.windowId !== "string") {
		return { kind: "error", message: "windowId must be a string" };
	}
	return {
		kind: "ok",
		value: {
			windowId: typeof raw.windowId === "string" ? raw.windowId : "",
			graphBlockId: raw.graphBlockId.trim(),
		},
	};
}

function parseCreateNodeInput(raw: unknown): ParseResult<CreateNodeInput> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
		return { kind: "error", message: "title must be a non-empty string" };
	}
	let agent: AgentKind | undefined;
	if (raw.agent !== undefined) {
		if (!isAgentKind(raw.agent)) {
			return { kind: "error", message: "Invalid agent kind" };
		}
		agent = raw.agent;
	}
	let mode: ThreadMode | undefined;
	if (raw.mode !== undefined) {
		if (!isThreadMode(raw.mode)) {
			return { kind: "error", message: "Invalid thread mode" };
		}
		mode = raw.mode;
	}
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
		return { kind: "error", message: "prompt must be a string" };
	}
	if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || raw.cwd.trim().length === 0)) {
		return { kind: "error", message: "cwd must be a non-empty string" };
	}
	if (raw.worktree !== undefined && typeof raw.worktree !== "boolean") {
		return { kind: "error", message: "worktree must be a boolean" };
	}
	if (raw.autoStart !== undefined && typeof raw.autoStart !== "boolean") {
		return { kind: "error", message: "autoStart must be a boolean" };
	}
	if (raw.startNow !== undefined && typeof raw.startNow !== "boolean") {
		return { kind: "error", message: "startNow must be a boolean" };
	}
	if (raw.dependsOn !== undefined && !isStringArray(raw.dependsOn)) {
		return { kind: "error", message: "dependsOn must be an array of node IDs" };
	}
	let position: NodePosition | undefined;
	if (raw.position !== undefined) {
		if (!isNodePosition(raw.position)) {
			return { kind: "error", message: "position must contain finite x and y numbers" };
		}
		position = { x: raw.position.x, y: raw.position.y };
	}
	return {
		kind: "ok",
		value: {
			title: raw.title.trim(),
			...(agent !== undefined ? { agent } : {}),
			...(mode !== undefined ? { mode } : {}),
			...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
			...(raw.cwd !== undefined ? { cwd: raw.cwd.trim() } : {}),
			...(raw.worktree !== undefined ? { worktree: raw.worktree } : {}),
			...(raw.autoStart !== undefined ? { autoStart: raw.autoStart } : {}),
			...(raw.startNow !== undefined ? { startNow: raw.startNow } : {}),
			...(raw.dependsOn !== undefined ? { dependsOn: [...new Set(raw.dependsOn)] } : {}),
			...(position !== undefined ? { position } : {}),
		},
	};
}

function parseSendMessageInput(raw: unknown): ParseResult<SendMessageInput> {
	if (!isRecord(raw) || typeof raw.message !== "string" || raw.message.trim().length === 0) {
		return { kind: "error", message: "message must be a non-empty string" };
	}
	if (raw.fromNodeId !== undefined && typeof raw.fromNodeId !== "string") {
		return { kind: "error", message: "fromNodeId must be a string" };
	}
	return {
		kind: "ok",
		value: {
			message: raw.message.trim(),
			...(typeof raw.fromNodeId === "string" && raw.fromNodeId.trim().length > 0
				? { fromNodeId: raw.fromNodeId.trim() }
				: {}),
		},
	};
}

function parseUpdateNodeInput(raw: unknown): ParseResult<UpdateNodeInput> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (raw.title !== undefined && (typeof raw.title !== "string" || raw.title.trim().length === 0)) {
		return { kind: "error", message: "title must be a non-empty string" };
	}
	let agent: AgentKind | undefined;
	if (raw.agent !== undefined) {
		if (!isAgentKind(raw.agent)) {
			return { kind: "error", message: "Invalid agent kind" };
		}
		agent = raw.agent;
	}
	let mode: ThreadMode | undefined;
	if (raw.mode !== undefined) {
		if (!isThreadMode(raw.mode)) {
			return { kind: "error", message: "Invalid thread mode" };
		}
		mode = raw.mode;
	}
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
		return { kind: "error", message: "prompt must be a string" };
	}
	if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || raw.cwd.trim().length === 0)) {
		return { kind: "error", message: "cwd must be a non-empty string" };
	}
	if (raw.worktree !== undefined && typeof raw.worktree !== "boolean") {
		return { kind: "error", message: "worktree must be a boolean" };
	}
	if (raw.autoStart !== undefined && typeof raw.autoStart !== "boolean") {
		return { kind: "error", message: "autoStart must be a boolean" };
	}
	if (raw.dependsOn !== undefined && !isStringArray(raw.dependsOn)) {
		return { kind: "error", message: "dependsOn must be an array of node IDs" };
	}
	if (raw.note !== undefined && typeof raw.note !== "string") {
		return { kind: "error", message: "note must be a string" };
	}
	let position: NodePosition | null | undefined;
	if (raw.position !== undefined) {
		if (raw.position === null) {
			position = null;
		} else if (isNodePosition(raw.position)) {
			position = { x: raw.position.x, y: raw.position.y };
		} else {
			return { kind: "error", message: "position must be null or contain finite x and y numbers" };
		}
	}
	return {
		kind: "ok",
		value: {
			...(raw.title !== undefined ? { title: raw.title.trim() } : {}),
			...(agent !== undefined ? { agent } : {}),
			...(mode !== undefined ? { mode } : {}),
			...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
			...(raw.cwd !== undefined ? { cwd: raw.cwd.trim() } : {}),
			...(raw.worktree !== undefined ? { worktree: raw.worktree } : {}),
			...(raw.autoStart !== undefined ? { autoStart: raw.autoStart } : {}),
			...(raw.dependsOn !== undefined ? { dependsOn: [...new Set(raw.dependsOn)] } : {}),
			...(position !== undefined ? { position } : {}),
			...(raw.note !== undefined ? { note: raw.note } : {}),
		},
	};
}

function parseMarkDoneInput(raw: unknown): ParseResult<MarkDoneInput> {
	if (raw === undefined || raw === null) {
		return { kind: "ok", value: {} };
	}
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (raw.note !== undefined && typeof raw.note !== "string") {
		return { kind: "error", message: "note must be a string" };
	}
	return {
		kind: "ok",
		value: raw.note !== undefined ? { note: raw.note } : {},
	};
}

function parseDockInput(raw: unknown): ParseResult<DockInput> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (raw.nodeId !== null && typeof raw.nodeId !== "string") {
		return { kind: "error", message: "nodeId must be a string or null" };
	}
	if (raw.focus !== undefined && typeof raw.focus !== "boolean") {
		return { kind: "error", message: "focus must be a boolean" };
	}
	if (raw.windowId !== undefined && typeof raw.windowId !== "string") {
		return { kind: "error", message: "windowId must be a string" };
	}
	if (raw.graphBlockId !== undefined && typeof raw.graphBlockId !== "string") {
		return { kind: "error", message: "graphBlockId must be a string" };
	}
	return {
		kind: "ok",
		value: {
			nodeId: raw.nodeId,
			...(raw.focus !== undefined ? { focus: raw.focus } : {}),
			...(raw.windowId !== undefined ? { windowId: raw.windowId } : {}),
			...(raw.graphBlockId !== undefined ? { graphBlockId: raw.graphBlockId } : {}),
		},
	};
}

function isUiStatusFilter(value: unknown): value is UiStatusFilter {
	return (
		value === "all" ||
		value === "needs_you" ||
		value === "active" ||
		value === "waiting" ||
		value === "done"
	);
}

function parseUiPanelSummary(raw: unknown): UiPanelSummary | null {
	if (!isRecord(raw) || typeof raw.kind !== "string") {
		return null;
	}
	switch (raw.kind) {
		case "closed":
			return { kind: "closed" };
		case "inspect":
			if (typeof raw.nodeId !== "string") {
				return null;
			}
			return { kind: "inspect", nodeId: raw.nodeId };
		case "compose":
			if (!isStringArray(raw.dependsOn)) {
				return null;
			}
			return { kind: "compose", dependsOn: [...raw.dependsOn] };
		default:
			return null;
	}
}

function parseUiClientState(raw: unknown): ParseResult<UiClientState> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "uiState must be a JSON object" };
	}
	if (typeof raw.rootFilter !== "string") {
		return { kind: "error", message: "rootFilter must be a string" };
	}
	if (!isUiStatusFilter(raw.statusFilter)) {
		return { kind: "error", message: "Invalid statusFilter" };
	}
	const panel = parseUiPanelSummary(raw.panel);
	if (!panel) {
		return { kind: "error", message: "Invalid panel summary" };
	}
	if (!isStringArray(raw.selectedEdgeIds)) {
		return { kind: "error", message: "selectedEdgeIds must be an array of strings" };
	}
	if (typeof raw.devMode !== "boolean") {
		return { kind: "error", message: "devMode must be a boolean" };
	}
	let updatedAt = Date.now();
	if (raw.updatedAt !== undefined) {
		if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
			return { kind: "error", message: "updatedAt must be a finite number" };
		}
		updatedAt = raw.updatedAt;
	}
	return {
		kind: "ok",
		value: {
			rootFilter: raw.rootFilter,
			statusFilter: raw.statusFilter,
			panel,
			selectedEdgeIds: [...raw.selectedEdgeIds],
			devMode: raw.devMode,
			updatedAt,
		},
	};
}

function parseAppCommandResult(raw: unknown): ParseResult<AppCommandResult> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (typeof raw.requestId !== "string" || raw.requestId.trim().length === 0) {
		return { kind: "error", message: "requestId must be a non-empty string" };
	}
	if (typeof raw.ok !== "boolean") {
		return { kind: "error", message: "ok must be a boolean" };
	}
	if (raw.error !== undefined && typeof raw.error !== "string") {
		return { kind: "error", message: "error must be a string" };
	}
	return {
		kind: "ok",
		value: {
			requestId: raw.requestId.trim(),
			ok: raw.ok,
			...("result" in raw ? { result: raw.result } : {}),
			...(raw.error !== undefined ? { error: raw.error } : {}),
		},
	};
}

function parseDevChatRequest(raw: unknown): ParseResult<DevChatRequest> {
	if (!isRecord(raw)) {
		return { kind: "error", message: "Request body must be a JSON object" };
	}
	if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
		return { kind: "error", message: "messages must be a non-empty array" };
	}
	const messages: DevChatMessage[] = [];
	for (const entry of raw.messages) {
		if (!isRecord(entry)) {
			return { kind: "error", message: "Each message must be an object" };
		}
		if (entry.role !== "user" && entry.role !== "assistant") {
			return { kind: "error", message: "Each message role must be user or assistant" };
		}
		if (typeof entry.content !== "string") {
			return { kind: "error", message: "Each message content must be a string" };
		}
		messages.push({ role: entry.role, content: entry.content });
	}
	let model: string | undefined;
	if (raw.model !== undefined) {
		if (typeof raw.model !== "string") {
			return { kind: "error", message: "model must be a string" };
		}
		if (raw.model.trim().length > 0) {
			model = raw.model.trim();
		}
	}
	let opencodeSessionId: string | undefined;
	if (raw.opencodeSessionId !== undefined) {
		if (typeof raw.opencodeSessionId !== "string") {
			return { kind: "error", message: "opencodeSessionId must be a string" };
		}
		if (raw.opencodeSessionId.trim().length > 0) {
			opencodeSessionId = raw.opencodeSessionId.trim();
		}
	}
	let images: DevChatImage[] | undefined;
	if (raw.images !== undefined) {
		if (!Array.isArray(raw.images)) {
			return { kind: "error", message: "images must be an array" };
		}
		if (raw.images.length > MAX_DEV_CHAT_IMAGES) {
			return { kind: "error", message: `At most ${MAX_DEV_CHAT_IMAGES} images can be attached` };
		}
		const parsedImages: DevChatImage[] = [];
		for (const item of raw.images) {
			if (!isRecord(item)) {
				return { kind: "error", message: "Each image must be an object" };
			}
			if (typeof item.name !== "string" || item.name.trim().length === 0) {
				return { kind: "error", message: "Each image must have a non-empty name" };
			}
			if (typeof item.mimeType !== "string" || !item.mimeType.startsWith("image/")) {
				return { kind: "error", message: "Each image mimeType must start with image/" };
			}
			if (typeof item.dataUrl !== "string" || !IMAGE_DATA_URL_PREFIX.test(item.dataUrl)) {
				return { kind: "error", message: "Each image dataUrl must be a base64 image data URL" };
			}
			parsedImages.push({
				name: item.name.trim(),
				mimeType: item.mimeType.trim(),
				dataUrl: item.dataUrl,
			});
		}
		if (parsedImages.length > 0) {
			images = parsedImages;
		}
	}
	if (raw.uiState !== undefined) {
		const parsedUiState = parseUiClientState(raw.uiState);
		if (parsedUiState.kind === "error") {
			return parsedUiState;
		}
		return {
			kind: "ok",
			value: {
				messages,
				uiState: parsedUiState.value,
				...(model !== undefined ? { model } : {}),
				...(opencodeSessionId !== undefined ? { opencodeSessionId } : {}),
				...(images !== undefined ? { images } : {}),
			},
		};
	}
	return {
		kind: "ok",
		value: {
			messages,
			...(model !== undefined ? { model } : {}),
			...(opencodeSessionId !== undefined ? { opencodeSessionId } : {}),
			...(images !== undefined ? { images } : {}),
		},
	};
}

function getHeaderValue(req: http.IncomingMessage, name: string): string | undefined {
	const value = req.headers[name.toLowerCase()];
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value[0];
	}
	return undefined;
}

function readRequestBody(
	req: http.IncomingMessage,
	maxBytes = MAX_BODY_BYTES,
): Promise<ParseResult<unknown>> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let tooLarge = false;

		req.on("data", (chunk: Buffer) => {
			totalBytes += chunk.length;
			if (totalBytes > maxBytes) {
				tooLarge = true;
				return;
			}
			chunks.push(chunk);
		});

		req.on("error", (err) => {
			resolve({ kind: "error", message: err.message });
		});

		req.on("end", () => {
			if (tooLarge) {
				resolve({ kind: "error", message: "Request body too large" });
				return;
			}
			const text = Buffer.concat(chunks).toString("utf8").trim();
			if (text.length === 0) {
				resolve({ kind: "ok", value: undefined });
				return;
			}
			try {
				const parsed: unknown = JSON.parse(text);
				resolve({ kind: "ok", value: parsed });
			} catch {
				resolve({ kind: "error", message: "Invalid JSON body" });
			}
		});
	});
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(statusCode, {
		...CORS_HEADERS,
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
	});
	res.end(body);
}

function runGitCommand(args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", [...args], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				const detail = stderr.trim() || stdout.trim() || error.message;
				reject(new Error(`git ${args.join(" ")} failed: ${detail}`));
				return;
			}
			resolve(stdout);
		});
	});
}

async function prepareNodeWorktree(
	node: ThreadNode,
): Promise<{ readonly cwd: string; readonly worktreeBranch: string | null }> {
	if (!node.worktree) {
		return { cwd: node.cwd, worktreeBranch: node.worktreeBranch };
	}
	const repoRootOutput = await runGitCommand(["-C", node.cwd, "rev-parse", "--show-toplevel"]);
	const repoRoot = repoRootOutput.trim();
	if (!repoRoot) {
		throw new Error(`Unable to determine git top-level directory for ${node.cwd}`);
	}
	const branchName = `rex/${node.id}`;
	const worktreesRoot = path.join(repoRoot, ".worktrees");
	const worktreePath = path.join(worktreesRoot, node.id);
	fs.mkdirSync(worktreesRoot, { recursive: true });
	if (!fs.existsSync(worktreePath)) {
		await runGitCommand([
			"-C",
			repoRoot,
			"worktree",
			"add",
			"-B",
			branchName,
			worktreePath,
			"HEAD",
		]);
	}
	return {
		cwd: worktreePath,
		worktreeBranch: branchName,
	};
}

function writeNodeBrief(
	stateDir: string,
	node: ThreadNode,
	allNodes: readonly ThreadNode[],
): string {
	const briefsDir = path.join(stateDir, "briefs");
	fs.mkdirSync(briefsDir, { recursive: true });
	const briefPath = path.join(briefsDir, `${node.id}.md`);

	const byId = new Map(allNodes.map((entry) => [entry.id, entry]));
	const lines: string[] = [
		`# ${node.title}`,
		"",
		`- Node ID: ${node.id}`,
		`- Mode: ${node.mode}`,
		`- Agent: ${node.agent}`,
		`- Working Directory: ${node.cwd}`,
	];

	if (node.worktreeBranch) {
		lines.push(`- Branch: ${node.worktreeBranch}`);
	}

	if (node.dependsOn.length > 0) {
		lines.push("", "## Parent / Upstream Context");
		for (const depId of node.dependsOn) {
			const parent = byId.get(depId);
			if (!parent) {
				continue;
			}
			lines.push("", `### ${parent.title} (${parent.id}, ${parent.agent}, ${parent.status})`);
			lines.push(
				parent.note.trim().length > 0
					? parent.note.trim()
					: parent.status === "done"
						? "(completed)"
						: "(active parent orchestrator)",
			);
		}
	}

	lines.push("", "## Task Prompt", "", node.prompt.trim().length > 0 ? node.prompt.trim() : node.title);

	const orchestratorParents = node.dependsOn
		.map((depId) => byId.get(depId))
		.filter((parent): parent is ThreadNode => parent !== undefined && parent.mode === "orchestrate");

	lines.push("", "## Mode & Reporting", "");
	if (node.mode === "orchestrate") {
		lines.push(
			"- Mode is **orchestrate**. Break work into specialized child threads and delegate immediately using:",
			'  `rex-graph delegate "<title>" --agent claude|codex|opencode|agy|pi --prompt "<detailed instructions>"`',
			"- Inspect child status with `rex-graph ls`, read live pane output with `rex-graph read <nodeId>`, and steer running children with `rex-graph send <nodeId> \"<message>\"`.",
			"- Delegated children will automatically deliver their completion summary back into this terminal when they finish.",
		);
		if (orchestratorParents.length > 0) {
			lines.push(
				'- When your entire delegated sub-tree is complete, run: `rex-graph done --note "<summary>"` to report back to your parent orchestrator.',
			);
		}
	} else if (orchestratorParents.length > 0) {
		lines.push(
			'- You were delegated work by an orchestrator. When your work is finished, run: `rex-graph done --note "<concise summary of files created/changed and results>"` (your summary is automatically delivered back to your parent orchestrator).',
			'- To send a progress update or ask your orchestrator a question mid-task without finishing, run: `rex-graph report "<message>"`.',
			'- To delegate further sub-tasks, run: `rex-graph delegate "<title>" --agent claude|codex|opencode|agy|pi --prompt "<instructions>"`.',
		);
	} else if (node.mode === "build") {
		lines.push(
			'- When your changes and tests are complete, run: `rex-graph done --note "<short summary>"` (this hands off your summary to any downstream waiting threads).',
		);
	} else {
		lines.push(
			"- Mode is discuss (thread mode). Present your analysis or proposal clearly in this terminal and wait for user input.",
		);
	}
	lines.push("");

	const tmpPath = `${briefPath}.${randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmpPath, lines.join("\n"), "utf8");
	fs.renameSync(tmpPath, briefPath);
	return briefPath;
}

function saveSessionGraph(stateDir: string, graph: GraphState): void {
	const sessionsDir = path.join(stateDir, "sessions");
	fs.mkdirSync(sessionsDir, { recursive: true });
	const filePath = path.join(sessionsDir, `${toSafeSessionFileStem(graph.sessionId)}.json`);
	const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(graph, null, "\t")}\n`, "utf8");
	fs.renameSync(tmpPath, filePath);
}

function loadPersistedSessionGraph(
	stateDir: string,
	sessionId: string,
): { readonly graph: GraphState; readonly loadedFromDisk: boolean } {
	const filePath = path.join(stateDir, "sessions", `${toSafeSessionFileStem(sessionId)}.json`);
	if (fs.existsSync(filePath)) {
		try {
			const rawText = fs.readFileSync(filePath, "utf8");
			const rawJson: unknown = JSON.parse(rawText);
			const parsed = parsePersistedGraphState(rawJson, sessionId);
			if (parsed) {
				return { graph: parsed, loadedFromDisk: true };
			}
		} catch {
			void 0;
		}
	}
	return {
		loadedFromDisk: false,
		graph: {
			sessionId,
			defaultCwd: process.cwd(),
			nodes: [],
			view: {
				windowId: null,
				graphBlockId: null,
				dockedNodeId: null,
			},
		},
	};
}

function generateNodeId(existingIds: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 16; attempt += 1) {
		const candidate = `n-${randomBytes(3).toString("hex")}`;
		if (!existingIds.has(candidate)) {
			return candidate;
		}
	}
	return `n-${randomBytes(6).toString("hex")}`;
}

const IDLE_DEV_CHAT_RUN: DevChatRunState = {
	running: false,
	phase: "starting",
	label: "",
	startedAt: null,
	streamingText: "",
	streamingTools: [],
};

function parsePersistedDevChatAttachment(raw: unknown): DevChatAttachment | null {
	if (
		!isRecord(raw) ||
		typeof raw.name !== "string" ||
		typeof raw.mimeType !== "string" ||
		typeof raw.url !== "string"
	) {
		return null;
	}
	return { name: raw.name, mimeType: raw.mimeType, url: raw.url };
}

function parsePersistedDevChatToolTrace(raw: unknown): DevChatToolTrace | null {
	if (!isRecord(raw) || typeof raw.name !== "string") {
		return null;
	}
	return {
		name: raw.name,
		args: isRecord(raw.args) ? raw.args : {},
		result: raw.result,
		...(typeof raw.isError === "boolean" ? { isError: raw.isError } : {}),
	};
}

function parsePersistedDevChatEntry(raw: unknown): DevChatEntry | null {
	if (
		!isRecord(raw) ||
		typeof raw.id !== "number" ||
		typeof raw.content !== "string" ||
		typeof raw.createdAt !== "number"
	) {
		return null;
	}
	if (raw.role === "user") {
		const images: DevChatAttachment[] = [];
		if (Array.isArray(raw.images)) {
			for (const item of raw.images) {
				const parsed = parsePersistedDevChatAttachment(item);
				if (parsed) {
					images.push(parsed);
				}
			}
		}
		return {
			id: raw.id,
			role: "user",
			content: raw.content,
			images,
			createdAt: raw.createdAt,
		};
	}
	if (raw.role === "assistant") {
		const toolCalls: DevChatToolTrace[] = [];
		if (Array.isArray(raw.toolCalls)) {
			for (const item of raw.toolCalls) {
				const parsed = parsePersistedDevChatToolTrace(item);
				if (parsed) {
					toolCalls.push(parsed);
				}
			}
		}
		return {
			id: raw.id,
			role: "assistant",
			content: raw.content,
			toolCalls,
			createdAt: raw.createdAt,
		};
	}
	return null;
}

function loadPersistedDevChatState(stateDir: string): DevChatState {
	const filePath = path.join(stateDir, "dev-chat.json");
	if (fs.existsSync(filePath)) {
		try {
			const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
			if (isRecord(raw)) {
				const entries: DevChatEntry[] = [];
				if (Array.isArray(raw.entries)) {
					for (const item of raw.entries) {
						const parsed = parsePersistedDevChatEntry(item);
						if (parsed) {
							entries.push(parsed);
						}
					}
				}
				return {
					entries,
					opencodeSessionId:
						typeof raw.opencodeSessionId === "string" && raw.opencodeSessionId.length > 0
							? raw.opencodeSessionId
							: null,
					model: typeof raw.model === "string" && raw.model.length > 0 ? raw.model : null,
					provider:
						typeof raw.provider === "string" && raw.provider.length > 0 ? raw.provider : "opencode",
					error: null,
					run: IDLE_DEV_CHAT_RUN,
				};
			}
		} catch {
			void 0;
		}
	}
	return {
		entries: [],
		opencodeSessionId: null,
		model: null,
		provider: "opencode",
		error: null,
		run: IDLE_DEV_CHAT_RUN,
	};
}

function saveDevChatState(stateDir: string, state: DevChatState): void {
	fs.mkdirSync(stateDir, { recursive: true });
	const filePath = path.join(stateDir, "dev-chat.json");
	const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
	const persisted = {
		entries: state.entries,
		opencodeSessionId: state.opencodeSessionId,
		model: state.model,
		provider: state.provider,
	};
	fs.writeFileSync(tmpPath, `${JSON.stringify(persisted, null, "\t")}\n`, "utf8");
	fs.renameSync(tmpPath, filePath);
}

function readUiBundleVersion(uiDistDir: string): UiBundleVersion {
	const indexPath = path.join(uiDistDir, "index.html");
	if (!fs.existsSync(indexPath)) {
		return { jsSrc: null, cssHref: null };
	}
	try {
		const html = fs.readFileSync(indexPath, "utf8");
		const jsMatch = /<script\b[^>]*\bsrc="([^"]+)"/i.exec(html);
		const cssMatch =
			/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/i.exec(html) ??
			/<link\b[^>]*\bhref="([^"]+)"[^>]*\brel="stylesheet"/i.exec(html);
		return {
			jsSrc: jsMatch?.[1] ?? null,
			cssHref: cssMatch?.[1] ?? null,
		};
	} catch {
		return { jsSrc: null, cssHref: null };
	}
}

function contentTypeForExtension(ext: string): string {
	switch (ext) {
		case ".html":
			return "text/html; charset=utf-8";
		case ".js":
		case ".mjs":
			return "text/javascript; charset=utf-8";
		case ".css":
			return "text/css; charset=utf-8";
		case ".svg":
			return "image/svg+xml";
		case ".json":
		case ".map":
			return "application/json; charset=utf-8";
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		case ".ico":
			return "image/x-icon";
		default:
			return "application/octet-stream";
	}
}

function tryServeStaticFile(
	uiDistDir: string,
	pathname: string,
	res: http.ServerResponse,
): boolean {
	let decodedPath: string;
	try {
		decodedPath = decodeURIComponent(pathname);
	} catch {
		return false;
	}
	const relativeTarget = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
	const resolvedRoot = path.resolve(uiDistDir);
	const resolvedFile = path.resolve(resolvedRoot, relativeTarget);
	if (resolvedFile !== resolvedRoot && !resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
		return false;
	}
	let candidateFile = resolvedFile;
	if (!fs.existsSync(candidateFile) || !fs.statSync(candidateFile).isFile()) {
		if (path.extname(decodedPath) === "") {
			const fallbackIndex = path.join(resolvedRoot, "index.html");
			if (fs.existsSync(fallbackIndex) && fs.statSync(fallbackIndex).isFile()) {
				candidateFile = fallbackIndex;
			} else {
				return false;
			}
		} else {
			return false;
		}
	}
	const content = fs.readFileSync(candidateFile);
	const ext = path.extname(candidateFile).toLowerCase();
	res.writeHead(200, {
		...CORS_HEADERS,
		"Content-Type": contentTypeForExtension(ext),
		"Content-Length": content.byteLength,
		...(ext === ".html" ? { "Cache-Control": "no-cache" } : {}),
	});
	res.end(content);
	return true;
}

function applyNodeUpdates(existing: ThreadNode, input: UpdateNodeInput, now: number): ThreadNode {
	const base: Omit<ThreadNode, "position"> = {
		id: existing.id,
		title: input.title ?? existing.title,
		agent: input.agent ?? existing.agent,
		mode: input.mode ?? existing.mode,
		prompt: input.prompt ?? existing.prompt,
		cwd: input.cwd ?? existing.cwd,
		worktree: input.worktree ?? existing.worktree,
		worktreeBranch: existing.worktreeBranch,
		autoStart: input.autoStart ?? existing.autoStart,
		dependsOn: input.dependsOn ?? existing.dependsOn,
		status: existing.status,
		blockId: existing.blockId,
		...(existing.external ? { external: true } : {}),
		note: input.note ?? existing.note,
		createdAt: existing.createdAt,
		updatedAt: now,
	};

	if (input.position === null) {
		return base;
	}
	const nextPosition = input.position !== undefined ? input.position : existing.position;
	if (nextPosition !== undefined) {
		return { ...base, position: nextPosition };
	}
	return base;
}

function runExclusive<T>(session: SessionContext, task: () => Promise<T>): Promise<T> {
	const result = session.queue.then(task, task);
	session.queue = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

export function createGraphServer(options?: GraphServerOptions): GraphServerHandle {
	const configuredPort =
		options?.port !== undefined
			? options.port
			: Number(process.env.REX_GRAPH_PORT) || DEFAULT_PORT;
	const stateDir =
		options?.stateDir ?? path.join(os.homedir(), ".local", "state", "rex-graph");
	const uiDistDir = options?.uiDistDir ?? path.resolve(import.meta.dirname, "../ui");
	const rex = options?.rex ?? createLiveRexAdapter();

	const sessions = new Map<string, SessionContext>();
	const traceRegistry = createMcpTraceRegistry();
	const projectRoot = options?.projectRoot ?? path.resolve(import.meta.dirname, "../..");
	let devChatState: DevChatState = loadPersistedDevChatState(stateDir);
	let nextDevChatEntryId =
		devChatState.entries.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
	let activeDevChatAbort: AbortController | null = null;
	let currentUiVersion: UiBundleVersion = readUiBundleVersion(uiDistDir);
	let pendingBackendRestart = false;
	let restarting = false;
	let closed = false;

	const watchers: fs.FSWatcher[] = [];
	const reloadTimers = new Set<NodeJS.Timeout>();

	const isDevModeRequest = (req: http.IncomingMessage): boolean =>
		options?.devMode !== false ||
		process.env.REX_GRAPH_DEV === "1" ||
		getHeaderValue(req, "x-rex-graph-dev") === "1";

	const broadcastGlobalEvent = (eventName: string, payload: unknown): void => {
		const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
		for (const session of sessions.values()) {
			for (const client of session.sseClients) {
				if (client.writableEnded || client.destroyed) {
					session.sseClients.delete(client);
					continue;
				}
				client.write(frame);
			}
		}
	};

	const broadcastDevChat = (): void => {
		broadcastGlobalEvent("dev_chat", devChatState);
	};

	const persistAndBroadcastDevChat = (): void => {
		saveDevChatState(stateDir, devChatState);
		broadcastDevChat();
	};

	const checkUiVersionAndBroadcast = (): void => {
		if (closed) {
			return;
		}
		const next = readUiBundleVersion(uiDistDir);
		if (
			next.jsSrc === currentUiVersion.jsSrc &&
			next.cssHref === currentUiVersion.cssHref
		) {
			return;
		}
		currentUiVersion = next;
		broadcastGlobalEvent("ui_version", currentUiVersion);
	};

	const broadcast = (session: SessionContext): void => {
		const frame = `data: ${JSON.stringify(session.graph)}\n\n`;
		for (const client of session.sseClients) {
			if (client.writableEnded || client.destroyed) {
				session.sseClients.delete(client);
				continue;
			}
			client.write(frame);
		}
	};

	const persistAndBroadcast = (session: SessionContext): void => {
		saveSessionGraph(stateDir, session.graph);
		broadcast(session);
	};

	const handleRexEvent = (session: SessionContext, ev: RexSessionEvent): void => {
		if (closed) {
			return;
		}
		switch (ev.kind) {
			case "program_status": {
				if (ev.state === "working") {
					const wasSeen = session.seenWorking.has(ev.blockId);
					session.seenWorking.add(ev.blockId);
					const target = session.graph.nodes.find((n) => n.blockId === ev.blockId);
					if (!target || target.status === "done") {
						return;
					}
					if (!wasSeen || target.status !== "running") {
						const now = Date.now();
						session.graph = {
							...session.graph,
							nodes: session.graph.nodes.map((n) =>
								n.id === target.id ? { ...n, status: "running", updatedAt: now } : n,
							),
						};
						persistAndBroadcast(session);
					}
					return;
				}
				if (ev.state === "blocked") {
					const target = session.graph.nodes.find((n) => n.blockId === ev.blockId);
					if (!target || target.status === "done" || target.status === "needs_you") {
						return;
					}
					const now = Date.now();
					session.graph = {
						...session.graph,
						nodes: session.graph.nodes.map((n) =>
							n.id === target.id ? { ...n, status: "needs_you", updatedAt: now } : n,
						),
					};
					persistAndBroadcast(session);
					return;
				}
				if (ev.state === "done" || ev.state === "idle" || ev.state === "error") {
					if (!session.seenWorking.has(ev.blockId)) {
						return;
					}
					const target = session.graph.nodes.find((n) => n.blockId === ev.blockId);
					if (!target || target.status !== "running") {
						return;
					}
					const now = Date.now();
					session.graph = {
						...session.graph,
						nodes: session.graph.nodes.map((n) =>
							n.id === target.id ? { ...n, status: "needs_you", updatedAt: now } : n,
						),
					};
					persistAndBroadcast(session);
				}
				return;
			}
			case "block_closed": {
				session.seenWorking.delete(ev.blockId);
				const target = session.graph.nodes.find((n) => n.blockId === ev.blockId);
				if (!target) {
					return;
				}
				const nextStatus: NodeStatus = target.status !== "done" ? "needs_you" : "done";
				const now = Date.now();
				const nextDockedNodeId =
					session.graph.view.dockedNodeId === target.id
						? null
						: session.graph.view.dockedNodeId;
				session.graph = {
					...session.graph,
					nodes: session.graph.nodes.map((n) =>
						n.id === target.id
							? { ...n, blockId: null, status: nextStatus, updatedAt: now }
							: n,
					),
					view: {
						...session.graph.view,
						dockedNodeId: nextDockedNodeId,
					},
				};
				persistAndBroadcast(session);
				return;
			}
			default: {
				const _exhaustive: never = ev;
				return _exhaustive;
			}
		}
	};

	const getSession = (sessionId: string): SessionContext => {
		const existing = sessions.get(sessionId);
		if (existing) {
			return existing;
		}
		const loaded = loadPersistedSessionGraph(stateDir, sessionId);
		const context: SessionContext = {
			graph: loaded.graph,
			uiState: null,
			sseClients: new Set(),
			pendingCommands: new Map(),
			seenWorking: new Set(),
			dismissedBlockIds: new Set(),
			agentsScanned: loaded.graph.nodes.length > 0,
			subscription: null,
			queue: Promise.resolve(),
		};
		sessions.set(sessionId, context);
		context.subscription = rex.subscribeSessionEvents(sessionId, (ev) => {
			handleRexEvent(context, ev);
		});

		if (loaded.loadedFromDisk && loaded.graph.nodes.some((node) => node.blockId !== null)) {
			const snapshotBlockIds = new Map<string, string>();
			for (const node of loaded.graph.nodes) {
				if (node.blockId !== null) {
					snapshotBlockIds.set(node.id, node.blockId);
				}
			}
			void rex
				.listSessionBlockIds(sessionId)
				.then((liveBlocks) => {
					if (closed) {
						return;
					}
					let changed = false;
					const now = Date.now();
					let nextDocked = context.graph.view.dockedNodeId;
					const nextNodes = context.graph.nodes.map((node) => {
						const expectedBlock = snapshotBlockIds.get(node.id);
						if (!expectedBlock || node.blockId !== expectedBlock || liveBlocks.has(expectedBlock)) {
							return node;
						}
						changed = true;
						if (nextDocked === node.id) {
							nextDocked = null;
						}
						const nextStatus: NodeStatus = node.status !== "done" ? "needs_you" : "done";
						return {
							...node,
							blockId: null,
							status: nextStatus,
							updatedAt: now,
						};
					});
					if (changed) {
						context.graph = {
							...context.graph,
							nodes: nextNodes,
							view: {
								...context.graph.view,
								dockedNodeId: nextDocked,
							},
						};
						persistAndBroadcast(context);
					}
				})
				.catch(() => undefined);
		}

		return context;
	};

	const server = http.createServer((req, res) => {
		void handleRequest(req, res);
	});

	const resolveServerUrl = (): string => {
		const address = server.address();
		if (address && typeof address === "object") {
			return `http://127.0.0.1:${address.port}`;
		}
		return `http://127.0.0.1:${configuredPort}`;
	};

	const adoptExistingSessionAgents = async (session: SessionContext): Promise<boolean> => {
		if (!rex.listSessionAgents || closed) {
			session.agentsScanned = true;
			return false;
		}
		const excludeBlockIds = new Set<string>(session.dismissedBlockIds);
		if (session.graph.view.graphBlockId) {
			excludeBlockIds.add(session.graph.view.graphBlockId);
		}
		for (const node of session.graph.nodes) {
			if (node.blockId !== null) {
				excludeBlockIds.add(node.blockId);
			}
		}
		const discovered = await rex.listSessionAgents(session.graph.sessionId, excludeBlockIds);
		session.agentsScanned = true;
		if (closed) {
			return false;
		}
		const trackedNow = new Set<string>(excludeBlockIds);
		for (const node of session.graph.nodes) {
			if (node.blockId !== null) {
				trackedNow.add(node.blockId);
			}
		}
		const eligible = discovered.filter(
			(item) => !trackedNow.has(item.blockId) && !session.dismissedBlockIds.has(item.blockId),
		);
		if (eligible.length === 0) {
			return false;
		}
		const graphWindowId = session.graph.view.windowId;
		const ordered = [...eligible].sort((a, b) => {
			const aInGraphWin = graphWindowId !== null && a.windowId === graphWindowId ? 1 : 0;
			const bInGraphWin = graphWindowId !== null && b.windowId === graphWindowId ? 1 : 0;
			return bInGraphWin - aInGraphWin;
		});

		const now = Date.now();
		const existingIds = new Set(session.graph.nodes.map((node) => node.id));
		const adoptedNodes: ThreadNode[] = ordered.map((item, idx) => {
			const id = generateNodeId(existingIds);
			existingIds.add(id);
			return {
				id,
				title: item.title,
				agent: item.agent,
				mode: "discuss",
				prompt: "",
				cwd: item.cwd,
				worktree: false,
				worktreeBranch: null,
				autoStart: true,
				dependsOn: [],
				status: "running",
				blockId: item.blockId,
				external: true,
				note: "",
				createdAt: now + idx,
				updatedAt: now + idx,
			};
		});

		session.graph = {
			...session.graph,
			defaultCwd:
				session.graph.nodes.length === 0 && ordered[0]?.cwd
					? ordered[0].cwd
					: session.graph.defaultCwd,
			nodes: [...session.graph.nodes, ...adoptedNodes],
		};
		return true;
	};

	const startNodeInSession = async (
		session: SessionContext,
		nodeId: string,
	): Promise<ThreadNode> => {
		const target = session.graph.nodes.find((n) => n.id === nodeId);
		if (!target) {
			throw new Error(`Node ${nodeId} not found`);
		}
		const worktreeInfo = await prepareNodeWorktree(target);
		const preparedNode: ThreadNode = {
			...target,
			cwd: worktreeInfo.cwd,
			worktreeBranch: worktreeInfo.worktreeBranch,
		};
		const briefPath = writeNodeBrief(stateDir, preparedNode, session.graph.nodes);
		const byId = new Map(session.graph.nodes.map((n) => [n.id, n]));
		const hasUpstreamNote = preparedNode.dependsOn.some(
			(depId) => (byId.get(depId)?.note.trim().length ?? 0) > 0,
		);
		const skipKickstart =
			preparedNode.prompt.trim().length === 0 &&
			!hasUpstreamNote &&
			preparedNode.mode === "discuss";
		const { blockId } = await rex.spawnDetachedAgent({
			sessionId: session.graph.sessionId,
			nodeId: preparedNode.id,
			label: preparedNode.title,
			cwd: preparedNode.cwd,
			agent: preparedNode.agent,
			briefPath,
			serverUrl: resolveServerUrl(),
			...(skipKickstart ? { skipKickstart: true } : {}),
		});
		const startedNode: ThreadNode = {
			...preparedNode,
			status: "running",
			blockId,
			updatedAt: Date.now(),
		};
		session.graph = {
			...session.graph,
			nodes: session.graph.nodes.map((n) => (n.id === startedNode.id ? startedNode : n)),
		};
		return startedNode;
	};

	const getAppStateOp = (
		sessionId: string,
	): {
		readonly graph: GraphState;
		readonly views: Record<string, DerivedNodeView>;
		readonly uiState: UiClientState | null;
	} => {
		const session = getSession(sessionId);
		const viewMap = deriveGraphViews(session.graph.nodes);
		const views: Record<string, DerivedNodeView> = Object.fromEntries(viewMap);
		return {
			graph: session.graph,
			views,
			uiState: session.uiState,
		};
	};

	const addThreadOp = async (
		sessionId: string,
		input: CreateNodeInput,
	): Promise<NodeMutationResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const existingById = new Map(session.graph.nodes.map((n) => [n.id, n]));
			const dependsOn = input.dependsOn ?? [];
			for (const depId of dependsOn) {
				if (!existingById.has(depId)) {
					throw new ActionError(400, `Unknown dependency node: ${depId}`);
				}
			}

			const now = Date.now();
			const id = generateNodeId(new Set(existingById.keys()));
			const newNode: ThreadNode = {
				id,
				title: input.title,
				agent: input.agent ?? "claude",
				mode: input.mode ?? "discuss",
				prompt: input.prompt ?? "",
				cwd: input.cwd ?? session.graph.defaultCwd,
				worktree: input.worktree ?? false,
				worktreeBranch: null,
				autoStart: input.autoStart ?? true,
				dependsOn,
				status: "draft",
				blockId: null,
				note: "",
				createdAt: now,
				updatedAt: now,
				...(input.position !== undefined ? { position: input.position } : {}),
			};

			const previousGraph = session.graph;
			session.graph = {
				...session.graph,
				nodes: [...session.graph.nodes, newNode],
			};

			let finalNode = newNode;
			const allDepsDone = dependsOn.every(
				(depId) => existingById.get(depId)?.status === "done",
			);
			if (input.startNow === true || (newNode.autoStart && allDepsDone)) {
				try {
					finalNode = await startNodeInSession(session, newNode.id);
				} catch (err) {
					session.graph = previousGraph;
					const message = err instanceof Error ? err.message : String(err);
					throw new ActionError(500, message);
				}
			}

			persistAndBroadcast(session);
			const latestNode = session.graph.nodes.find((n) => n.id === finalNode.id) ?? finalNode;
			return {
				node: latestNode,
				graph: session.graph,
			};
		});
	};

	const updateThreadOp = async (
		sessionId: string,
		targetId: string,
		input: UpdateNodeInput,
	): Promise<NodeMutationResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const existing = session.graph.nodes.find((n) => n.id === targetId);
			if (!existing) {
				throw new ActionError(404, `Node ${targetId} not found`);
			}

			if (input.dependsOn !== undefined) {
				const byId = new Map(session.graph.nodes.map((n) => [n.id, n]));
				for (const depId of input.dependsOn) {
					if (!byId.has(depId)) {
						throw new ActionError(400, `Unknown dependency node: ${depId}`);
					}
				}
				const acceptedDeps: string[] = [];
				let workingNodes = session.graph.nodes.map((n) =>
					n.id === existing.id ? { ...n, dependsOn: [] } : n,
				);
				for (const depId of input.dependsOn) {
					if (wouldCreateCycle(workingNodes, depId, existing.id)) {
						throw new ActionError(
							400,
							`Adding dependency ${depId} to ${existing.id} would create a cycle`,
						);
					}
					acceptedDeps.push(depId);
					workingNodes = workingNodes.map((n) =>
						n.id === existing.id ? { ...n, dependsOn: [...acceptedDeps] } : n,
					);
				}
			}

			const updatedNode = applyNodeUpdates(existing, input, Date.now());
			session.graph = {
				...session.graph,
				nodes: session.graph.nodes.map((n) => (n.id === existing.id ? updatedNode : n)),
			};

			let resultNode = updatedNode;
			if (findReadyAutoStartIds(session.graph.nodes).includes(updatedNode.id)) {
				resultNode = await startNodeInSession(session, updatedNode.id);
			}

			persistAndBroadcast(session);
			const latestNode = session.graph.nodes.find((n) => n.id === resultNode.id) ?? resultNode;
			return {
				node: latestNode,
				graph: session.graph,
			};
		});
	};

	const deleteThreadOp = async (sessionId: string, targetId: string): Promise<GraphResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const existing = session.graph.nodes.find((n) => n.id === targetId);
			if (!existing) {
				throw new ActionError(404, `Node ${targetId} not found`);
			}
			const blockIdToClose = existing.blockId;
			const now = Date.now();
			const remainingNodes = session.graph.nodes
				.filter((n) => n.id !== targetId)
				.map((n) =>
					n.dependsOn.includes(targetId)
						? {
								...n,
								dependsOn: n.dependsOn.filter((depId) => depId !== targetId),
								updatedAt: now,
							}
						: n,
				);
			session.graph = {
				...session.graph,
				nodes: remainingNodes,
				view: {
					...session.graph.view,
					dockedNodeId:
						session.graph.view.dockedNodeId === targetId
							? null
							: session.graph.view.dockedNodeId,
				},
			};
			if (blockIdToClose) {
				session.seenWorking.delete(blockIdToClose);
				session.dismissedBlockIds.add(blockIdToClose);
				if (!existing.external) {
					await rex.closeBlock(sessionId, blockIdToClose);
				} else if (session.graph.view.graphBlockId) {
					try {
						await rex.dockBlockBesideGraph({
							sessionId,
							windowId: session.graph.view.windowId,
							graphBlockId: session.graph.view.graphBlockId,
							targetBlockId: blockIdToClose,
							focus: false,
							managedBlockIds: new Set(),
						});
					} catch {
						void 0;
					}
				}
			}
			persistAndBroadcast(session);
			return { graph: session.graph };
		});
	};

	const startThreadOp = async (
		sessionId: string,
		targetId: string,
		force: boolean,
	): Promise<NodeMutationResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const existing = session.graph.nodes.find((n) => n.id === targetId);
			if (!existing) {
				throw new ActionError(404, `Node ${targetId} not found`);
			}
			if (existing.blockId !== null) {
				throw new ActionError(400, `Node ${targetId} already has an active terminal block`);
			}
			if (existing.status !== "draft" && !force) {
				throw new ActionError(400, `Node ${targetId} is not in draft status`);
			}
			if (!force) {
				const byId = new Map(session.graph.nodes.map((n) => [n.id, n]));
				const depsDone = existing.dependsOn.every((depId) => byId.get(depId)?.status === "done");
				if (!depsDone) {
					throw new ActionError(400, `Node ${targetId} has unfinished dependencies`);
				}
			}
			const startedNode = await startNodeInSession(session, targetId);
			persistAndBroadcast(session);
			const latestNode = session.graph.nodes.find((n) => n.id === startedNode.id) ?? startedNode;
			return {
				node: latestNode,
				graph: session.graph,
			};
		});
	};

	const completeThreadOp = async (
		sessionId: string,
		targetId: string,
		note?: string,
	): Promise<MarkDoneResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const existing = session.graph.nodes.find((n) => n.id === targetId);
			if (!existing) {
				throw new ActionError(404, `Node ${targetId} not found`);
			}
			const doneNode: ThreadNode = {
				...existing,
				status: "done",
				note: note !== undefined ? note : existing.note,
				updatedAt: Date.now(),
			};
			session.graph = {
				...session.graph,
				nodes: session.graph.nodes.map((n) => (n.id === targetId ? doneNode : n)),
			};

			const readyIds = findReadyAutoStartIds(session.graph.nodes);
			const startedIds: string[] = [];
			for (const readyId of readyIds) {
				await startNodeInSession(session, readyId);
				startedIds.push(readyId);
			}

			const notifiedParentIds: string[] = [];
			if (rex.sendTextToBlock && doneNode.dependsOn.length > 0) {
				const summary = doneNode.note.trim() || "(no summary note provided)";
				for (const parentId of doneNode.dependsOn) {
					const parent = session.graph.nodes.find((n) => n.id === parentId);
					if (
						!parent ||
						parent.mode !== "orchestrate" ||
						parent.blockId === null ||
						parent.status === "done"
					) {
						continue;
					}
					const siblings = session.graph.nodes.filter((n) => n.dependsOn.includes(parent.id));
					const doneSiblings = siblings.filter((n) => n.status === "done").length;
					const callbackText = `[rex-graph] Child "${doneNode.title}" (${doneNode.id}, ${doneNode.agent}) finished (${doneSiblings}/${siblings.length} children done). Summary: ${summary}`;
					try {
						await rex.sendTextToBlock(sessionId, parent.blockId, callbackText);
						notifiedParentIds.push(parent.id);
					} catch {
						void 0;
					}
				}
			}

			persistAndBroadcast(session);
			const latestDoneNode = session.graph.nodes.find((n) => n.id === targetId) ?? doneNode;
			return {
				node: latestDoneNode,
				startedIds,
				...(notifiedParentIds.length > 0 ? { notifiedParentIds } : {}),
				graph: session.graph,
			};
		});
	};

	const sendToThreadOp = async (
		sessionId: string,
		targetId: string,
		input: SendMessageInput,
	): Promise<SendMessageResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const target = session.graph.nodes.find((n) => n.id === targetId);
			if (!target) {
				throw new ActionError(404, `Node ${targetId} not found`);
			}
			if (!target.blockId) {
				throw new ActionError(400, `Node ${target.id} has no active terminal block`);
			}
			if (!rex.sendTextToBlock) {
				throw new ActionError(501, "Rex adapter does not support sending messages to panes");
			}
			const sender = input.fromNodeId
				? session.graph.nodes.find((n) => n.id === input.fromNodeId)
				: undefined;
			const formatted = sender
				? `[rex-graph] Message from "${sender.title}" (${sender.id}, ${sender.agent}): ${input.message}`
				: input.message;
			await rex.sendTextToBlock(sessionId, target.blockId, formatted);
			return {
				delivered: true,
				targetNodeIds: [target.id],
				graph: session.graph,
			};
		});
	};

	const reportToParentOp = async (
		sessionId: string,
		childId: string,
		message: string,
	): Promise<SendMessageResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const child = session.graph.nodes.find((n) => n.id === childId);
			if (!child) {
				throw new ActionError(404, `Node ${childId} not found`);
			}
			if (!rex.sendTextToBlock) {
				throw new ActionError(501, "Rex adapter does not support sending messages to panes");
			}
			const updatedChild: ThreadNode = {
				...child,
				note: message,
				updatedAt: Date.now(),
			};
			session.graph = {
				...session.graph,
				nodes: session.graph.nodes.map((n) => (n.id === childId ? updatedChild : n)),
			};

			const targetNodeIds: string[] = [];
			for (const parentId of child.dependsOn) {
				const parent = session.graph.nodes.find((n) => n.id === parentId);
				if (!parent || parent.blockId === null || parent.status === "done") {
					continue;
				}
				const updateText = `[rex-graph] Update from child "${child.title}" (${child.id}, ${child.agent}): ${message}`;
				try {
					await rex.sendTextToBlock(sessionId, parent.blockId, updateText);
					targetNodeIds.push(parent.id);
				} catch {
					void 0;
				}
			}
			persistAndBroadcast(session);
			return {
				delivered: targetNodeIds.length > 0,
				targetNodeIds,
				graph: session.graph,
			};
		});
	};

	const readThreadOutputOp = async (
		sessionId: string,
		targetId: string,
		lines = 80,
	): Promise<ReadThreadOutputResponse> => {
		const session = getSession(sessionId);
		const target = session.graph.nodes.find((n) => n.id === targetId);
		if (!target) {
			throw new ActionError(404, `Node ${targetId} not found`);
		}
		if (!target.blockId) {
			throw new ActionError(400, `Node ${target.id} has no active terminal block`);
		}
		if (!rex.captureBlockOutput) {
			throw new ActionError(501, "Rex adapter does not support capturing pane output");
		}
		const output = await rex.captureBlockOutput(sessionId, target.blockId, lines);
		return {
			nodeId: target.id,
			blockId: target.blockId,
			output,
		};
	};

	const reopenThreadOp = async (
		sessionId: string,
		targetId: string,
	): Promise<NodeMutationResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const existing = session.graph.nodes.find((n) => n.id === targetId);
			if (!existing) {
				throw new ActionError(404, `Node ${targetId} not found`);
			}
			if (existing.status !== "done") {
				throw new ActionError(400, `Node ${targetId} is not done`);
			}
			const reopenedNode: ThreadNode = {
				...existing,
				status: "needs_you",
				updatedAt: Date.now(),
			};
			session.graph = {
				...session.graph,
				nodes: session.graph.nodes.map((n) => (n.id === targetId ? reopenedNode : n)),
			};
			persistAndBroadcast(session);
			return {
				node: reopenedNode,
				graph: session.graph,
			};
		});
	};

	const dockThreadOp = async (sessionId: string, input: DockInput): Promise<GraphResponse> => {
		const session = getSession(sessionId);
		return runExclusive(session, async () => {
			const nextWindowId =
				input.windowId !== undefined && input.windowId.length > 0
					? input.windowId
					: session.graph.view.windowId;
			const nextGraphBlockId =
				input.graphBlockId !== undefined && input.graphBlockId.length > 0
					? input.graphBlockId
					: session.graph.view.graphBlockId;

			if (!nextGraphBlockId) {
				throw new ActionError(400, "graphBlockId is required before docking");
			}

			const managedBlockIds = new Set<string>();
			for (const node of session.graph.nodes) {
				if (node.blockId !== null) {
					managedBlockIds.add(node.blockId);
				}
			}

			if (input.nodeId === null) {
				await rex.undockGraphWindow({
					sessionId,
					windowId: nextWindowId,
					graphBlockId: nextGraphBlockId,
					managedBlockIds,
				});
				session.graph = {
					...session.graph,
					view: {
						windowId: nextWindowId,
						graphBlockId: nextGraphBlockId,
						dockedNodeId: null,
					},
				};
				persistAndBroadcast(session);
				return { graph: session.graph };
			}

			const target = session.graph.nodes.find((n) => n.id === input.nodeId);
			if (!target) {
				throw new ActionError(404, `Node ${input.nodeId} not found`);
			}
			if (!target.blockId) {
				throw new ActionError(400, `Node ${target.id} has no active block`);
			}

			await rex.dockBlockBesideGraph({
				sessionId,
				windowId: nextWindowId,
				graphBlockId: nextGraphBlockId,
				targetBlockId: target.blockId,
				focus: input.focus ?? false,
				managedBlockIds,
			});

			session.graph = {
				...session.graph,
				view: {
					windowId: nextWindowId,
					graphBlockId: nextGraphBlockId,
					dockedNodeId: target.id,
				},
			};
			persistAndBroadcast(session);
			return { graph: session.graph };
		});
	};

	const dispatchAppCommandOp = (
		sessionId: string,
		cmd: Omit<AppCommandRequest, "requestId">,
	): Promise<AppCommandResult> => {
		const session = getSession(sessionId);
		for (const client of session.sseClients) {
			if (client.writableEnded || client.destroyed) {
				session.sseClients.delete(client);
			}
		}

		const requestId = `cmd-${randomBytes(4).toString("hex")}`;
		if (session.sseClients.size === 0) {
			return Promise.resolve({
				requestId,
				ok: false,
				error: "No browser UI client connected for this session",
			});
		}

		const fullRequest: AppCommandRequest = {
			requestId,
			action: cmd.action,
			...(cmd.payload !== undefined ? { payload: cmd.payload } : {}),
			...(cmd.code !== undefined ? { code: cmd.code } : {}),
		};

		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				session.pendingCommands.delete(requestId);
				resolve({
					requestId,
					ok: false,
					error: "Timed out waiting for app UI client response",
				});
			}, APP_COMMAND_TIMEOUT_MS);

			session.pendingCommands.set(requestId, { resolve, timer });

			const frame = `event: app_command\ndata: ${JSON.stringify(fullRequest)}\n\n`;
			for (const client of session.sseClients) {
				if (client.writableEnded || client.destroyed) {
					session.sseClients.delete(client);
					continue;
				}
				client.write(frame);
			}
		});
	};

	const mcpBackend: McpBackend = {
		listSessions: () => [...sessions.keys()],
		getAppState: getAppStateOp,
		addThread: addThreadOp,
		updateThread: updateThreadOp,
		startThread: startThreadOp,
		completeThread: completeThreadOp,
		reopenThread: reopenThreadOp,
		deleteThread: deleteThreadOp,
		dockThread: dockThreadOp,
		sendToThread: sendToThreadOp,
		reportToParent: reportToParentOp,
		readThreadOutput: readThreadOutputOp,
		dispatchAppCommand: dispatchAppCommandOp,
	};

	const handleRequest = async (
		req: http.IncomingMessage,
		res: http.ServerResponse,
	): Promise<void> => {
		try {
			const method = req.method ?? "GET";
			if (method === "OPTIONS") {
				res.writeHead(204, CORS_HEADERS);
				res.end();
				return;
			}

			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const pathname = url.pathname;
			const sessionId = (url.searchParams.get("session") ?? "").trim() || "default";

			if (method === "GET" && pathname === "/mcp") {
				sendJson(res, 200, getMcpServerMetadata());
				return;
			}

			if (method === "POST" && pathname === "/mcp") {
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error" || bodyResult.value === undefined) {
					const parseErr = makeMcpParseErrorResponse();
					if (parseErr.kind === "json") {
						sendJson(res, parseErr.statusCode, parseErr.body);
					}
					return;
				}
				const traceId = getHeaderValue(req, "x-rex-graph-trace-id");
				const mcpResult = await handleMcpJsonRpc(bodyResult.value, {
					backend: mcpBackend,
					defaultSessionId: sessionId,
					isDevRequest: isDevModeRequest(req),
					...(traceId !== undefined ? { traceId } : {}),
					traceRegistry,
				});
				if (mcpResult.kind === "accepted") {
					res.writeHead(202, CORS_HEADERS);
					res.end();
					return;
				}
				sendJson(res, mcpResult.statusCode, mcpResult.body);
				return;
			}

			if (method === "GET" && pathname === "/api/health") {
				const payload: HealthResponse = { ok: true, pid: process.pid };
				sendJson(res, 200, payload);
				return;
			}

			if (method === "GET" && pathname === "/api/graph") {
				const session = getSession(sessionId);
				if (!session.agentsScanned && session.graph.nodes.length === 0) {
					await runExclusive(session, async () => {
						if (await adoptExistingSessionAgents(session)) {
							persistAndBroadcast(session);
						}
					});
				}
				sendJson(res, 200, session.graph);
				return;
			}

			if (method === "GET" && pathname === "/api/events") {
				const session = getSession(sessionId);
				res.writeHead(200, {
					...CORS_HEADERS,
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
				});
				res.flushHeaders();
				res.write(`data: ${JSON.stringify(session.graph)}\n\n`);
				res.write(`event: dev_chat\ndata: ${JSON.stringify(devChatState)}\n\n`);
				res.write(`event: ui_version\ndata: ${JSON.stringify(currentUiVersion)}\n\n`);
				session.sseClients.add(res);
				const cleanup = (): void => {
					session.sseClients.delete(res);
				};
				req.on("close", cleanup);
				res.on("close", cleanup);
				if (!session.agentsScanned && session.graph.nodes.length === 0) {
					void runExclusive(session, async () => {
						if (await adoptExistingSessionAgents(session)) {
							persistAndBroadcast(session);
						}
					});
				}
				return;
			}

			if (method === "POST" && pathname === "/api/ui-state") {
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				const parsed = parseUiClientState(bodyResult.value);
				if (parsed.kind === "error") {
					sendJson(res, 400, { error: parsed.message });
					return;
				}
				const session = getSession(sessionId);
				session.uiState = parsed.value;
				sendJson(res, 200, { ok: true });
				return;
			}

			if (method === "POST" && pathname === "/api/app-command-result") {
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				const parsed = parseAppCommandResult(bodyResult.value);
				if (parsed.kind === "error") {
					sendJson(res, 400, { error: parsed.message });
					return;
				}
				const session = getSession(sessionId);
				const pending = session.pendingCommands.get(parsed.value.requestId);
				if (pending) {
					clearTimeout(pending.timer);
					session.pendingCommands.delete(parsed.value.requestId);
					pending.resolve(parsed.value);
				}
				sendJson(res, 200, { ok: true });
				return;
			}

			if (method === "GET" && pathname === "/api/dev/models") {
				if (!isDevModeRequest(req)) {
					sendJson(res, 403, { error: "Dev AI chat is only enabled in development mode" });
					return;
				}
				const models = await listOpenCodeModels(options?.opencodeBin);
				sendJson(res, 200, models);
				return;
			}

			const attachmentMatch = /^\/api\/dev\/attachments\/([^/]+)$/.exec(pathname);
			if (method === "GET" && attachmentMatch && attachmentMatch[1]) {
				let fileName: string;
				try {
					fileName = decodeURIComponent(attachmentMatch[1]);
				} catch {
					sendJson(res, 400, { error: "Malformed attachment name" });
					return;
				}
				if (path.basename(fileName) !== fileName || fileName.startsWith(".")) {
					sendJson(res, 400, { error: "Invalid attachment name" });
					return;
				}
				const filePath = path.join(stateDir, "dev-attachments", fileName);
				if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
					sendJson(res, 404, { error: "Attachment not found" });
					return;
				}
				const content = fs.readFileSync(filePath);
				res.writeHead(200, {
					...CORS_HEADERS,
					"Content-Type": contentTypeForExtension(path.extname(fileName).toLowerCase()),
					"Content-Length": content.byteLength,
					"Cache-Control": "public, max-age=31536000, immutable",
				});
				res.end(content);
				return;
			}

			if (method === "GET" && pathname === "/api/dev/chat") {
				if (!isDevModeRequest(req)) {
					sendJson(res, 403, { error: "Dev AI chat is only enabled in development mode" });
					return;
				}
				sendJson(res, 200, devChatState);
				return;
			}

			if (method === "PATCH" && pathname === "/api/dev/chat") {
				if (!isDevModeRequest(req)) {
					sendJson(res, 403, { error: "Dev AI chat is only enabled in development mode" });
					return;
				}
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				if (isRecord(bodyResult.value) && typeof bodyResult.value.model === "string") {
					const trimmedModel = bodyResult.value.model.trim();
					devChatState = {
						...devChatState,
						model: trimmedModel.length > 0 ? trimmedModel : null,
					};
					persistAndBroadcastDevChat();
				}
				sendJson(res, 200, devChatState);
				return;
			}

			if (method === "DELETE" && pathname === "/api/dev/chat") {
				if (!isDevModeRequest(req)) {
					sendJson(res, 403, { error: "Dev AI chat is only enabled in development mode" });
					return;
				}
				activeDevChatAbort?.abort();
				activeDevChatAbort = null;
				devChatState = {
					...devChatState,
					entries: [],
					opencodeSessionId: null,
					error: null,
					run: IDLE_DEV_CHAT_RUN,
				};
				persistAndBroadcastDevChat();
				sendJson(res, 200, devChatState);
				return;
			}

			if (method === "POST" && pathname === "/api/dev/chat/stop") {
				if (!isDevModeRequest(req)) {
					sendJson(res, 403, { error: "Dev AI chat is only enabled in development mode" });
					return;
				}
				activeDevChatAbort?.abort();
				activeDevChatAbort = null;
				if (devChatState.run.running) {
					devChatState = {
						...devChatState,
						run: IDLE_DEV_CHAT_RUN,
					};
					broadcastDevChat();
				}
				sendJson(res, 200, devChatState);
				return;
			}

			if (method === "POST" && pathname === "/api/dev/chat") {
				if (!isDevModeRequest(req)) {
					sendJson(res, 403, { error: "Dev AI chat is only enabled in development mode" });
					return;
				}
				const bodyResult = await readRequestBody(req, MAX_DEV_CHAT_BODY_BYTES);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				const parsed = parseDevChatRequest(bodyResult.value);
				if (parsed.kind === "error") {
					sendJson(res, 400, { error: parsed.message });
					return;
				}
				if (devChatState.run.running) {
					sendJson(res, 409, { error: "Dev AI is already processing a request" });
					return;
				}
				const session = getSession(sessionId);
				if (parsed.value.uiState !== undefined) {
					session.uiState = parsed.value.uiState;
				}
				const wantsStream =
					url.searchParams.get("stream") === "1" ||
					(getHeaderValue(req, "accept") ?? "").includes("text/event-stream");

				const savedImages = persistDevChatImages(parsed.value.images, stateDir);
				const attachments: DevChatAttachment[] = savedImages.map((item) => ({
					name: item.name,
					mimeType: item.mimeType,
					url: `/api/dev/attachments/${encodeURIComponent(item.fileName)}`,
				}));
				const latestMessage = parsed.value.messages[parsed.value.messages.length - 1];
				const userContent = latestMessage?.content ?? "";
				const effectiveOpencodeSessionId =
					parsed.value.opencodeSessionId ?? devChatState.opencodeSessionId ?? undefined;
				const effectiveModel = parsed.value.model ?? devChatState.model ?? undefined;

				const userEntry: DevChatEntry = {
					id: nextDevChatEntryId,
					role: "user",
					content: userContent,
					images: attachments,
					createdAt: Date.now(),
				};
				nextDevChatEntryId += 1;

				devChatState = {
					...devChatState,
					entries: [...devChatState.entries, userEntry],
					model: effectiveModel ?? devChatState.model,
					error: null,
					run: {
						running: true,
						phase: "starting",
						label: "Starting opencode…",
						startedAt: Date.now(),
						streamingText: "",
						streamingTools: [],
					},
				};
				persistAndBroadcastDevChat();

				const abortController = new AbortController();
				activeDevChatAbort = abortController;

				if (wantsStream) {
					res.writeHead(200, {
						...CORS_HEADERS,
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache, no-transform",
						Connection: "keep-alive",
					});
					res.flushHeaders();
				}

				const sendStreamEvent = (event: DevChatStreamEvent): void => {
					if (wantsStream && !res.writableEnded && !res.destroyed) {
						res.write(`data: ${JSON.stringify(event)}\n\n`);
					}
				};

				const handleDevEvent = (event: DevChatStreamEvent): void => {
					sendStreamEvent(event);
					if (event.kind === "status") {
						devChatState = {
							...devChatState,
							run: {
								...devChatState.run,
								phase: event.phase,
								label: event.label,
							},
						};
						broadcastDevChat();
					} else if (event.kind === "tool") {
						devChatState = {
							...devChatState,
							run: {
								...devChatState.run,
								streamingTools: [...devChatState.run.streamingTools, event.trace],
							},
						};
						broadcastDevChat();
					} else if (event.kind === "text") {
						devChatState = {
							...devChatState,
							run: {
								...devChatState.run,
								streamingText: `${devChatState.run.streamingText}${event.delta}`,
							},
						};
						broadcastDevChat();
					}
				};

				try {
					const response = await runDevChat({
						backend: mcpBackend,
						sessionId,
						messages: parsed.value.messages,
						...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
						...(effectiveOpencodeSessionId !== undefined
							? { opencodeSessionId: effectiveOpencodeSessionId }
							: {}),
						savedImagePaths: savedImages.map((item) => item.filePath),
						stateDir,
						projectRoot,
						serverUrl: resolveServerUrl(),
						traceRegistry,
						...(options?.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
						...(options?.claudeBin !== undefined ? { claudeBin: options.claudeBin } : {}),
						...(options?.devChatProvider !== undefined
							? { devChatProvider: options.devChatProvider }
							: {}),
						onEvent: handleDevEvent,
						signal: abortController.signal,
					});

					const assistantEntry: DevChatEntry = {
						id: nextDevChatEntryId,
						role: "assistant",
						content: response.reply,
						toolCalls: response.toolCalls,
						createdAt: Date.now(),
					};
					nextDevChatEntryId += 1;

					devChatState = {
						...devChatState,
						entries: [...devChatState.entries, assistantEntry],
						provider: response.provider,
						model: response.model ?? devChatState.model,
						opencodeSessionId: response.opencodeSessionId ?? devChatState.opencodeSessionId,
						error: null,
						run: IDLE_DEV_CHAT_RUN,
					};
					persistAndBroadcastDevChat();

					if (wantsStream) {
						sendStreamEvent({ kind: "done", response });
					} else {
						sendJson(res, 200, response);
					}
				} catch (err) {
					const isAbort = err instanceof Error && err.name === "AbortError";
					const message = err instanceof Error ? err.message : String(err);
					devChatState = {
						...devChatState,
						error: isAbort ? null : message,
						run: IDLE_DEV_CHAT_RUN,
					};
					broadcastDevChat();
					if (wantsStream) {
						if (!isAbort) {
							sendStreamEvent({ kind: "error", message });
						}
					} else if (!res.headersSent) {
						sendJson(res, isAbort ? 499 : 500, { error: isAbort ? "Stopped" : message });
					}
				} finally {
					if (activeDevChatAbort === abortController) {
						activeDevChatAbort = null;
					}
					if (wantsStream && !res.writableEnded && !res.destroyed) {
						res.end();
					}
					if (pendingBackendRestart && !devChatState.run.running) {
						pendingBackendRestart = false;
						void triggerBackendRestart();
					}
				}
				return;
			}

			if (method === "POST" && pathname === "/api/register-view") {
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				const parsed = parseRegisterViewInput(bodyResult.value);
				if (parsed.kind === "error") {
					sendJson(res, 400, { error: parsed.message });
					return;
				}
				const session = getSession(sessionId);
				await runExclusive(session, async () => {
					session.graph = {
						...session.graph,
						view: {
							...session.graph.view,
							windowId: parsed.value.windowId.length > 0 ? parsed.value.windowId : null,
							graphBlockId: parsed.value.graphBlockId,
						},
					};
					await adoptExistingSessionAgents(session);
					persistAndBroadcast(session);
					const response: GraphResponse = { graph: session.graph };
					sendJson(res, 200, response);
				});
				return;
			}

			if (method === "POST" && pathname === "/api/nodes") {
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				const parsed = parseCreateNodeInput(bodyResult.value);
				if (parsed.kind === "error") {
					sendJson(res, 400, { error: parsed.message });
					return;
				}
				const response = await addThreadOp(sessionId, parsed.value);
				sendJson(res, 201, response);
				return;
			}

			if (method === "POST" && pathname === "/api/dock") {
				const bodyResult = await readRequestBody(req);
				if (bodyResult.kind === "error") {
					sendJson(res, 400, { error: bodyResult.message });
					return;
				}
				const parsed = parseDockInput(bodyResult.value);
				if (parsed.kind === "error") {
					sendJson(res, 400, { error: parsed.message });
					return;
				}
				const response = await dockThreadOp(sessionId, parsed.value);
				sendJson(res, 200, response);
				return;
			}

			const nodeActionMatch =
				/^\/api\/nodes\/([^/]+)(?:\/(start|done|reopen|send|report|output))?$/.exec(pathname);
			if (nodeActionMatch && nodeActionMatch[1]) {
				let targetId: string;
				try {
					targetId = decodeURIComponent(nodeActionMatch[1]);
				} catch {
					sendJson(res, 400, { error: "Malformed node ID" });
					return;
				}
				const subAction = nodeActionMatch[2];

				if (!subAction && method === "PATCH") {
					const bodyResult = await readRequestBody(req);
					if (bodyResult.kind === "error") {
						sendJson(res, 400, { error: bodyResult.message });
						return;
					}
					const parsed = parseUpdateNodeInput(bodyResult.value);
					if (parsed.kind === "error") {
						sendJson(res, 400, { error: parsed.message });
						return;
					}
					const response = await updateThreadOp(sessionId, targetId, parsed.value);
					sendJson(res, 200, response);
					return;
				}

				if (!subAction && method === "DELETE") {
					const response = await deleteThreadOp(sessionId, targetId);
					sendJson(res, 200, response);
					return;
				}

				if (subAction === "start" && method === "POST") {
					await readRequestBody(req);
					const force =
						url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
					const response = await startThreadOp(sessionId, targetId, force);
					sendJson(res, 200, response);
					return;
				}

				if (subAction === "done" && method === "POST") {
					const bodyResult = await readRequestBody(req);
					if (bodyResult.kind === "error") {
						sendJson(res, 400, { error: bodyResult.message });
						return;
					}
					const parsed = parseMarkDoneInput(bodyResult.value);
					if (parsed.kind === "error") {
						sendJson(res, 400, { error: parsed.message });
						return;
					}
					const response = await completeThreadOp(sessionId, targetId, parsed.value.note);
					sendJson(res, 200, response);
					return;
				}

				if (subAction === "reopen" && method === "POST") {
					await readRequestBody(req);
					const response = await reopenThreadOp(sessionId, targetId);
					sendJson(res, 200, response);
					return;
				}

				if (subAction === "send" && method === "POST") {
					const bodyResult = await readRequestBody(req);
					if (bodyResult.kind === "error") {
						sendJson(res, 400, { error: bodyResult.message });
						return;
					}
					const parsed = parseSendMessageInput(bodyResult.value);
					if (parsed.kind === "error") {
						sendJson(res, 400, { error: parsed.message });
						return;
					}
					const response = await sendToThreadOp(sessionId, targetId, parsed.value);
					sendJson(res, 200, response);
					return;
				}

				if (subAction === "report" && method === "POST") {
					const bodyResult = await readRequestBody(req);
					if (bodyResult.kind === "error") {
						sendJson(res, 400, { error: bodyResult.message });
						return;
					}
					const parsed = parseSendMessageInput(bodyResult.value);
					if (parsed.kind === "error") {
						sendJson(res, 400, { error: parsed.message });
						return;
					}
					const response = await reportToParentOp(sessionId, targetId, parsed.value.message);
					sendJson(res, 200, response);
					return;
				}

				if (subAction === "output" && method === "GET") {
					const rawLines = Number(url.searchParams.get("lines") ?? "80");
					const lines = Number.isFinite(rawLines) && rawLines > 0 ? rawLines : 80;
					const response = await readThreadOutputOp(sessionId, targetId, lines);
					sendJson(res, 200, response);
					return;
				}
			}

			if (method === "GET" && !pathname.startsWith("/api/") && pathname !== "/api") {
				if (tryServeStaticFile(uiDistDir, pathname, res)) {
					return;
				}
				sendJson(res, 404, { error: "Static file not found" });
				return;
			}

			sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
		} catch (error) {
			const statusCode = error instanceof ActionError ? error.statusCode : 500;
			const message = error instanceof Error ? error.message : String(error);
			if (!res.headersSent) {
				sendJson(res, statusCode, { error: message });
			} else if (!res.writableEnded) {
				res.end();
			}
		}
	};

	const runProjectBuild = (scriptPath: string, args: readonly string[]): Promise<boolean> =>
		new Promise((resolve) => {
			if (!fs.existsSync(scriptPath)) {
				resolve(false);
				return;
			}
			const child = spawn(process.execPath, [scriptPath, ...args], {
				cwd: projectRoot,
				stdio: "ignore",
				env: process.env,
			});
			child.on("error", () => resolve(false));
			child.on("close", (code) => resolve(code === 0));
		});

	const triggerBackendRestart = async (): Promise<void> => {
		if (restarting || closed) {
			return;
		}
		restarting = true;
		const serverEntry = path.resolve(projectRoot, "dist/node/server.js");
		try {
			await close();
			if (fs.existsSync(serverEntry)) {
				const child = spawn(process.execPath, [serverEntry], {
					cwd: projectRoot,
					detached: true,
					stdio: "ignore",
					env: {
						...process.env,
						REX_GRAPH_PORT: String(configuredPort),
					},
				});
				child.unref();
			}
		} finally {
			process.exit(0);
		}
	};

	const setupHotReloadWatchers = (): void => {
		const watchUiDist = options?.hotReload === true || options?.watchUiDist === true;
		if (watchUiDist && fs.existsSync(uiDistDir)) {
			let distTimer: NodeJS.Timeout | null = null;
			const distWatcher = fs.watch(uiDistDir, () => {
				if (closed) {
					return;
				}
				if (distTimer) {
					clearTimeout(distTimer);
					reloadTimers.delete(distTimer);
				}
				distTimer = setTimeout(() => {
					if (distTimer) {
						reloadTimers.delete(distTimer);
						distTimer = null;
					}
					checkUiVersionAndBroadcast();
				}, 80);
				reloadTimers.add(distTimer);
			});
			distWatcher.on("error", () => undefined);
			watchers.push(distWatcher);
		}

		if (options?.hotReload !== true) {
			return;
		}

		const viteBin = path.resolve(projectRoot, "node_modules/vite/bin/vite.js");
		const tscBin = path.resolve(projectRoot, "node_modules/typescript/bin/tsc");

		let uiBuildRunning = false;
		let uiBuildQueued = false;
		let uiDebounce: NodeJS.Timeout | null = null;

		const pruneStaleUiAssets = (): void => {
			const assetsDir = path.join(uiDistDir, "assets");
			if (!fs.existsSync(assetsDir)) {
				return;
			}
			const keep = new Set<string>();
			if (currentUiVersion.jsSrc) {
				keep.add(path.basename(currentUiVersion.jsSrc));
			}
			if (currentUiVersion.cssHref) {
				keep.add(path.basename(currentUiVersion.cssHref));
			}
			const cutoffMs = Date.now() - 60_000;
			try {
				for (const entry of fs.readdirSync(assetsDir)) {
					if (keep.has(entry)) {
						continue;
					}
					const fullPath = path.join(assetsDir, entry);
					const stat = fs.statSync(fullPath);
					if (stat.isFile() && stat.mtimeMs < cutoffMs) {
						fs.unlinkSync(fullPath);
					}
				}
			} catch {
				void 0;
			}
		};

		const runUiRebuild = async (): Promise<void> => {
			if (closed) {
				return;
			}
			if (uiBuildRunning) {
				uiBuildQueued = true;
				return;
			}
			uiBuildRunning = true;
			try {
				const ok = await runProjectBuild(viteBin, ["build"]);
				if (ok) {
					checkUiVersionAndBroadcast();
					pruneStaleUiAssets();
				}
			} finally {
				uiBuildRunning = false;
				if (uiBuildQueued && !closed) {
					uiBuildQueued = false;
					void runUiRebuild();
				}
			}
		};

		const scheduleUiRebuild = (): void => {
			if (closed) {
				return;
			}
			if (uiDebounce) {
				clearTimeout(uiDebounce);
				reloadTimers.delete(uiDebounce);
			}
			uiDebounce = setTimeout(() => {
				if (uiDebounce) {
					reloadTimers.delete(uiDebounce);
					uiDebounce = null;
				}
				void runUiRebuild();
			}, 400);
			reloadTimers.add(uiDebounce);
		};

		let nodeBuildRunning = false;
		let nodeBuildQueued = false;
		let nodeDebounce: NodeJS.Timeout | null = null;

		const runNodeRebuild = async (): Promise<void> => {
			if (closed) {
				return;
			}
			if (nodeBuildRunning) {
				nodeBuildQueued = true;
				return;
			}
			nodeBuildRunning = true;
			try {
				const ok = await runProjectBuild(tscBin, ["-p", "tsconfig.node.json"]);
				if (ok && !closed) {
					if (devChatState.run.running) {
						pendingBackendRestart = true;
					} else {
						void triggerBackendRestart();
					}
				}
			} finally {
				nodeBuildRunning = false;
				if (nodeBuildQueued && !closed) {
					nodeBuildQueued = false;
					void runNodeRebuild();
				}
			}
		};

		const scheduleNodeRebuild = (): void => {
			if (closed) {
				return;
			}
			if (nodeDebounce) {
				clearTimeout(nodeDebounce);
				reloadTimers.delete(nodeDebounce);
			}
			nodeDebounce = setTimeout(() => {
				if (nodeDebounce) {
					reloadTimers.delete(nodeDebounce);
					nodeDebounce = null;
				}
				void runNodeRebuild();
			}, 350);
			reloadTimers.add(nodeDebounce);
		};

		const srcUiDir = path.join(projectRoot, "src/ui");
		if (fs.existsSync(srcUiDir)) {
			const watcher = fs.watch(srcUiDir, (_eventType, filename) => {
				if (!filename || filename.endsWith(".tmp")) {
					return;
				}
				scheduleUiRebuild();
			});
			watcher.on("error", () => undefined);
			watchers.push(watcher);
		}

		const indexHtmlPath = path.join(projectRoot, "index.html");
		if (fs.existsSync(indexHtmlPath)) {
			const watcher = fs.watch(indexHtmlPath, () => {
				scheduleUiRebuild();
			});
			watcher.on("error", () => undefined);
			watchers.push(watcher);
		}

		const srcDir = path.join(projectRoot, "src");
		if (fs.existsSync(srcDir)) {
			const watcher = fs.watch(srcDir, (_eventType, filename) => {
				if (!filename || !filename.endsWith(".ts") || filename.endsWith(".test.ts")) {
					return;
				}
				if (filename === "types.ts") {
					scheduleUiRebuild();
				}
				scheduleNodeRebuild();
			});
			watcher.on("error", () => undefined);
			watchers.push(watcher);
		}
	};

	const start = (): Promise<number> => {
		if (server.listening) {
			const address = server.address();
			if (address && typeof address === "object") {
				return Promise.resolve(address.port);
			}
		}
		return new Promise((resolve, reject) => {
			const onError = (err: Error): void => {
				server.off("listening", onListening);
				reject(err);
			};
			const onListening = (): void => {
				server.off("error", onError);
				const address = server.address();
				if (!address || typeof address !== "object") {
					reject(new Error("Failed to resolve bound server port"));
					return;
				}
				setupHotReloadWatchers();
				resolve(address.port);
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(configuredPort, "127.0.0.1");
		});
	};

	const close = async (): Promise<void> => {
		closed = true;
		activeDevChatAbort?.abort();
		activeDevChatAbort = null;
		for (const timer of reloadTimers) {
			clearTimeout(timer);
		}
		reloadTimers.clear();
		for (const watcher of watchers) {
			watcher.close();
		}
		watchers.length = 0;
		for (const session of sessions.values()) {
			session.subscription?.close();
			session.subscription = null;
			for (const [requestId, pending] of session.pendingCommands.entries()) {
				clearTimeout(pending.timer);
				pending.resolve({
					requestId,
					ok: false,
					error: "Server closing",
				});
			}
			session.pendingCommands.clear();
			for (const client of session.sseClients) {
				if (!client.writableEnded) {
					client.end();
				}
			}
			session.sseClients.clear();
		}
		if (!server.listening) {
			return;
		}
		await new Promise<void>((resolve, reject) => {
			server.close((err) => {
				if (err) {
					reject(err);
					return;
				}
				resolve();
			});
		});
	};

	return {
		server,
		start,
		close,
	};
}

function isEntryScript(metaUrl: string, argv1: string | undefined): boolean {
	if (!argv1) {
		return false;
	}
	const resolvedArgv = path.resolve(argv1);
	if (pathToFileURL(resolvedArgv).href === metaUrl) {
		return true;
	}
	try {
		const realArgv = fs.realpathSync(resolvedArgv);
		const realMeta = fs.realpathSync(fileURLToPath(metaUrl));
		return realArgv === realMeta;
	} catch {
		return false;
	}
}

if (isEntryScript(import.meta.url, process.argv[1])) {
	const port = Number(process.env.REX_GRAPH_PORT) || DEFAULT_PORT;
	const instance = createGraphServer({ port, hotReload: true });
	void instance.start();
	const shutdown = (): void => {
		void instance.close().finally(() => {
			process.exit(0);
		});
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
}
