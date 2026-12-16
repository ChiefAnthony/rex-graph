import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRexEnv } from "./rex.js";
import {
	AGENT_KINDS,
	APP_COMMAND_ACTIONS,
	type AppCommandAction,
	type AppCommandRequest,
	type AppCommandResult,
	type CreateNodeInput,
	type DerivedNodeView,
	type DevChatImage,
	type DevChatMessage,
	type DevChatResponse,
	type DevChatStreamEvent,
	type DevChatToolTrace,
	type DevModelsResponse,
	type DockInput,
	type GraphState,
	type NodePosition,
	type ReadThreadOutputResponse,
	type SendMessageInput,
	type SendMessageResponse,
	THREAD_MODES,
	type ThreadNode,
	type UiClientState,
	type UpdateNodeInput,
	isAgentKind,
	isAppCommandAction,
	isThreadMode,
} from "./types.js";

export interface AppStateSnapshot {
	readonly graph: GraphState;
	readonly views: Record<string, DerivedNodeView>;
	readonly uiState: UiClientState | null;
}

export interface McpBackend {
	listSessions(): string[];
	getAppState(sessionId: string): AppStateSnapshot;
	addThread(
		sessionId: string,
		input: CreateNodeInput,
	): Promise<{ node: ThreadNode; graph: GraphState }>;
	updateThread(
		sessionId: string,
		nodeId: string,
		input: UpdateNodeInput,
	): Promise<{ node: ThreadNode; graph: GraphState }>;
	startThread(
		sessionId: string,
		nodeId: string,
		force: boolean,
	): Promise<{ node: ThreadNode; graph: GraphState }>;
	completeThread(
		sessionId: string,
		nodeId: string,
		note?: string,
	): Promise<{ node: ThreadNode; startedIds: readonly string[]; graph: GraphState }>;
	reopenThread(
		sessionId: string,
		nodeId: string,
	): Promise<{ node: ThreadNode; graph: GraphState }>;
	deleteThread(sessionId: string, nodeId: string): Promise<{ graph: GraphState }>;
	dockThread(sessionId: string, input: DockInput): Promise<{ graph: GraphState }>;
	sendToThread(
		sessionId: string,
		nodeId: string,
		input: SendMessageInput,
	): Promise<SendMessageResponse>;
	reportToParent(
		sessionId: string,
		childId: string,
		message: string,
	): Promise<SendMessageResponse>;
	readThreadOutput(
		sessionId: string,
		nodeId: string,
		lines?: number,
	): Promise<ReadThreadOutputResponse>;
	dispatchAppCommand(
		sessionId: string,
		cmd: Omit<AppCommandRequest, "requestId">,
	): Promise<AppCommandResult>;
}

export interface McpToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
	readonly uri: string;
	readonly name: string;
	readonly description: string;
	readonly mimeType: string;
}

export interface McpToolExecutionResult {
	readonly data: unknown;
	readonly isError: boolean;
}

export interface McpTraceRegistry {
	register(traceId: string): void;
	record(traceId: string, entry: DevChatToolTrace): void;
	consume(traceId: string): DevChatToolTrace[];
	remove(traceId: string): void;
}

export interface DevChatProviderContext {
	readonly sessionId: string;
	readonly systemPrompt: string;
	readonly messages: readonly DevChatMessage[];
	readonly appState: AppStateSnapshot;
	readonly serverUrl: string;
	readonly tools: readonly McpToolDefinition[];
	readonly callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolExecutionResult>;
}

export interface DevChatProviderResult {
	readonly reply: string;
	readonly provider?: string;
	readonly toolCalls?: readonly DevChatToolTrace[];
}

export type DevChatProvider = (context: DevChatProviderContext) => Promise<DevChatProviderResult>;

export interface McpRequestContext {
	readonly backend: McpBackend;
	readonly defaultSessionId: string;
	readonly isDevRequest: boolean;
	readonly traceId?: string;
	readonly traceRegistry?: McpTraceRegistry;
}

export type McpHttpResult =
	| { readonly kind: "accepted" }
	| { readonly kind: "json"; readonly statusCode: number; readonly body: Record<string, unknown> };

export interface SavedDevChatImage {
	readonly filePath: string;
	readonly fileName: string;
	readonly name: string;
	readonly mimeType: string;
}

export interface RunDevChatOptions {
	readonly backend: McpBackend;
	readonly sessionId: string;
	readonly messages: readonly DevChatMessage[];
	readonly model?: string;
	readonly opencodeSessionId?: string;
	readonly images?: readonly DevChatImage[];
	readonly savedImagePaths?: readonly string[];
	readonly stateDir?: string;
	readonly projectRoot?: string;
	readonly serverUrl: string;
	readonly traceRegistry: McpTraceRegistry;
	readonly opencodeBin?: string;
	readonly claudeBin?: string;
	readonly devChatProvider?: DevChatProvider;
	readonly onEvent?: (event: DevChatStreamEvent) => void;
	readonly signal?: AbortSignal;
}

interface JsonRpcErrorObject {
	readonly code: number;
	readonly message: string;
}

type JsonRpcId = string | number | null;

const MAX_TOOL_ROUNDS = 6;
const CLAUDE_TIMEOUT_MS = 90_000;
const OPENCODE_TIMEOUT_MS = 180_000;
const MODELS_CACHE_TTL_MS = 60_000;
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-20250514";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
const PREFERRED_OPENCODE_MODELS = [
	"claude-agent/sonnet",
	"google-ai-plan/gemini-4-neon",
	"openai/gpt-6.3-astra",
	"claude-agent/opus",
] as const;

let cachedModels: { readonly fetchedAt: number; readonly bin: string; readonly value: DevModelsResponse } | null = null;

export const MCP_TOOLS: readonly McpToolDefinition[] = [
	{
		name: "get_app_state",
		description:
			"Inspect the live Rex Graph session state, including all thread nodes, derived views, docked node, and connected UI client state.",
		inputSchema: {
			type: "object",
			properties: {
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: "add_thread",
		description: "Create a new thread node in the Rex Graph DAG.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string", description: "Short title for the thread node." },
				agent: {
					type: "string",
					enum: [...AGENT_KINDS],
					description: "Coding agent to run in this thread.",
				},
				mode: {
					type: "string",
					enum: [...THREAD_MODES],
					description: "Thread execution mode (discuss or build).",
				},
				prompt: { type: "string", description: "Initial task prompt for the thread." },
				cwd: { type: "string", description: "Working directory for the thread." },
				worktree: {
					type: "boolean",
					description: "Create an isolated git worktree when starting.",
				},
				autoStart: {
					type: "boolean",
					description: "Automatically start the thread once all dependencies are done.",
				},
				startNow: {
					type: "boolean",
					description: "Launch this child agent pane immediately even while parent nodes are still running (for live delegation).",
				},
				dependsOn: {
					type: "array",
					items: { type: "string" },
					description: "Upstream node IDs that must complete before this thread starts.",
				},
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["title"],
			additionalProperties: false,
		},
	},
	{
		name: "update_thread",
		description: "Update metadata, dependencies, note, or canvas position of an existing thread node.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "ID of the thread node to update." },
				title: { type: "string", description: "Updated title." },
				agent: {
					type: "string",
					enum: [...AGENT_KINDS],
					description: "Updated agent kind.",
				},
				mode: {
					type: "string",
					enum: [...THREAD_MODES],
					description: "Updated thread mode.",
				},
				prompt: { type: "string", description: "Updated prompt text." },
				cwd: { type: "string", description: "Updated working directory." },
				worktree: { type: "boolean", description: "Updated worktree flag." },
				autoStart: { type: "boolean", description: "Updated autoStart flag." },
				dependsOn: {
					type: "array",
					items: { type: "string" },
					description: "Replacement list of upstream dependency node IDs.",
				},
				note: { type: "string", description: "Updated completion or status note." },
				position: {
					oneOf: [
						{
							type: "object",
							properties: {
								x: { type: "number" },
								y: { type: "number" },
							},
							required: ["x", "y"],
							additionalProperties: false,
						},
						{ type: "null" },
					],
					description: "Manual canvas position or null to clear manual placement.",
				},
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "start_thread",
		description: "Start a draft thread node in Rex, optionally bypassing unfinished dependencies with force.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "ID of the draft thread node to start." },
				force: {
					type: "boolean",
					description: "Start even if upstream dependencies are not yet done.",
				},
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "complete_thread",
		description:
			"Mark a thread node as done with an optional summary note, automatically starting ready downstream autoStart threads.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "ID of the thread node to mark done." },
				note: { type: "string", description: "Optional completion summary note." },
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "reopen_thread",
		description:
			"Undo the done flag on a thread node, returning it to needs_you without restarting its agent.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "ID of the done thread node to reopen." },
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "delete_thread",
		description: "Delete a thread node from the graph and close its Rex block if active.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "ID of the thread node to delete." },
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "dock_thread",
		description: "Dock an active thread terminal beside the graph view, or pass null to undock.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: {
					type: ["string", "null"],
					description: "Active thread node ID to dock, or null to undock.",
				},
				focus: {
					type: "boolean",
					description: "Whether to focus the docked terminal block.",
				},
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "send_to_thread",
		description: "Send a message or follow-up instruction directly into a running thread's Rex terminal pane.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Target thread node ID." },
				message: { type: "string", description: "Message or instruction text to send." },
				fromNodeId: { type: "string", description: "Optional sender thread node ID." },
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId", "message"],
			additionalProperties: false,
		},
	},
	{
		name: "report_to_parent",
		description: "Send a progress update or question from a child thread up to its active parent thread(s).",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Child thread node ID sending the report." },
				message: { type: "string", description: "Progress update or question for the parent agent." },
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId", "message"],
			additionalProperties: false,
		},
	},
	{
		name: "read_thread_output",
		description: "Capture recent terminal screen/scrollback text from a live thread's Rex pane.",
		inputSchema: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Thread node ID to capture output from." },
				lines: { type: "number", description: "Number of trailing lines to return (default 80)." },
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
	},
	{
		name: "run_app_action",
		description:
			"Dispatch a live UI action to the connected Rex Graph browser app (filters, selection, layout, viewport, or eval_js in dev mode).",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [...APP_COMMAND_ACTIONS],
					description: "App action to execute in the connected UI.",
				},
				payload: {
					type: "object",
					description: "Optional action-specific JSON payload.",
				},
				code: {
					type: "string",
					description: "JavaScript snippet to evaluate when action is eval_js (dev mode only).",
				},
				sessionId: {
					type: "string",
					description: "Optional session ID. Defaults to the current session.",
				},
			},
			required: ["action"],
			additionalProperties: false,
		},
	},
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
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

function isJsonRpcId(value: unknown): value is JsonRpcId {
	return value === null || typeof value === "string" || typeof value === "number";
}

function resolveSessionId(args: Record<string, unknown>, fallback: string): string {
	if (typeof args.sessionId === "string" && args.sessionId.trim().length > 0) {
		return args.sessionId.trim();
	}
	return fallback;
}

export function createMcpTraceRegistry(): McpTraceRegistry {
	const traces = new Map<string, DevChatToolTrace[]>();
	return {
		register(traceId: string): void {
			traces.set(traceId, []);
		},
		record(traceId: string, entry: DevChatToolTrace): void {
			const list = traces.get(traceId);
			if (list) {
				list.push(entry);
			}
		},
		consume(traceId: string): DevChatToolTrace[] {
			const list = traces.get(traceId);
			traces.delete(traceId);
			return list ? [...list] : [];
		},
		remove(traceId: string): void {
			traces.delete(traceId);
		},
	};
}

export function getMcpServerMetadata(): Record<string, unknown> {
	return {
		name: "rex-graph",
		protocol: "mcp-streamable-http",
		endpoint: "/mcp",
		tools: MCP_TOOLS.map((tool) => tool.name),
	};
}

export function listMcpResources(
	backend: McpBackend,
	defaultSessionId: string,
): McpResourceDefinition[] {
	const known = backend.listSessions();
	const sessionIds = known.length > 0 ? known : [defaultSessionId];
	return [
		{
			uri: "rex-graph://sessions",
			name: "Rex Graph Sessions",
			description: "Known Rex Graph session IDs",
			mimeType: "application/json",
		},
		...sessionIds.map((sessionId) => ({
			uri: `rex-graph://session/${encodeURIComponent(sessionId)}/state`,
			name: `Rex Graph Session State (${sessionId})`,
			description: `Live graph state, derived node views, and UI client state for session ${sessionId}`,
			mimeType: "application/json",
		})),
	];
}

export function readMcpResource(
	backend: McpBackend,
	defaultSessionId: string,
	uri: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
	if (uri === "rex-graph://sessions") {
		const known = backend.listSessions();
		const sessionIds = known.length > 0 ? known : [defaultSessionId];
		return {
			ok: true,
			text: JSON.stringify({ sessions: sessionIds }, null, 2),
		};
	}

	const match = /^rex-graph:\/\/session\/([^/]+)\/state$/.exec(uri);
	if (match && match[1]) {
		let decodedSessionId: string;
		try {
			decodedSessionId = decodeURIComponent(match[1]);
		} catch {
			return { ok: false, message: `Malformed session ID in resource URI: ${uri}` };
		}
		const state = backend.getAppState(decodedSessionId);
		return {
			ok: true,
			text: JSON.stringify(state, null, 2),
		};
	}

	return { ok: false, message: `Unknown resource URI: ${uri}` };
}

function parseAddThreadArgs(
	args: Record<string, unknown>,
): { readonly ok: true; readonly input: CreateNodeInput } | { readonly ok: false; readonly error: string } {
	if (typeof args.title !== "string" || args.title.trim().length === 0) {
		return { ok: false, error: "title must be a non-empty string" };
	}
	if (args.agent !== undefined && !isAgentKind(args.agent)) {
		return { ok: false, error: "Invalid agent kind" };
	}
	if (args.mode !== undefined && !isThreadMode(args.mode)) {
		return { ok: false, error: "Invalid thread mode" };
	}
	if (args.prompt !== undefined && typeof args.prompt !== "string") {
		return { ok: false, error: "prompt must be a string" };
	}
	if (args.cwd !== undefined && (typeof args.cwd !== "string" || args.cwd.trim().length === 0)) {
		return { ok: false, error: "cwd must be a non-empty string" };
	}
	if (args.worktree !== undefined && typeof args.worktree !== "boolean") {
		return { ok: false, error: "worktree must be a boolean" };
	}
	if (args.autoStart !== undefined && typeof args.autoStart !== "boolean") {
		return { ok: false, error: "autoStart must be a boolean" };
	}
	if (args.startNow !== undefined && typeof args.startNow !== "boolean") {
		return { ok: false, error: "startNow must be a boolean" };
	}
	if (args.dependsOn !== undefined && !isStringArray(args.dependsOn)) {
		return { ok: false, error: "dependsOn must be an array of node IDs" };
	}
	return {
		ok: true,
		input: {
			title: args.title.trim(),
			...(args.agent !== undefined ? { agent: args.agent } : {}),
			...(args.mode !== undefined ? { mode: args.mode } : {}),
			...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
			...(args.cwd !== undefined ? { cwd: args.cwd.trim() } : {}),
			...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
			...(args.autoStart !== undefined ? { autoStart: args.autoStart } : {}),
			...(args.startNow !== undefined ? { startNow: args.startNow } : {}),
			...(args.dependsOn !== undefined ? { dependsOn: [...new Set(args.dependsOn)] } : {}),
		},
	};
}

function parseUpdateThreadArgs(
	args: Record<string, unknown>,
):
	| { readonly ok: true; readonly nodeId: string; readonly input: UpdateNodeInput }
	| { readonly ok: false; readonly error: string } {
	if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
		return { ok: false, error: "nodeId must be a non-empty string" };
	}
	if (args.title !== undefined && (typeof args.title !== "string" || args.title.trim().length === 0)) {
		return { ok: false, error: "title must be a non-empty string" };
	}
	if (args.agent !== undefined && !isAgentKind(args.agent)) {
		return { ok: false, error: "Invalid agent kind" };
	}
	if (args.mode !== undefined && !isThreadMode(args.mode)) {
		return { ok: false, error: "Invalid thread mode" };
	}
	if (args.prompt !== undefined && typeof args.prompt !== "string") {
		return { ok: false, error: "prompt must be a string" };
	}
	if (args.cwd !== undefined && (typeof args.cwd !== "string" || args.cwd.trim().length === 0)) {
		return { ok: false, error: "cwd must be a non-empty string" };
	}
	if (args.worktree !== undefined && typeof args.worktree !== "boolean") {
		return { ok: false, error: "worktree must be a boolean" };
	}
	if (args.autoStart !== undefined && typeof args.autoStart !== "boolean") {
		return { ok: false, error: "autoStart must be a boolean" };
	}
	if (args.dependsOn !== undefined && !isStringArray(args.dependsOn)) {
		return { ok: false, error: "dependsOn must be an array of node IDs" };
	}
	if (args.note !== undefined && typeof args.note !== "string") {
		return { ok: false, error: "note must be a string" };
	}
	let position: NodePosition | null | undefined;
	if (args.position !== undefined) {
		if (args.position === null) {
			position = null;
		} else if (isNodePosition(args.position)) {
			position = { x: args.position.x, y: args.position.y };
		} else {
			return { ok: false, error: "position must be null or contain finite x and y numbers" };
		}
	}
	return {
		ok: true,
		nodeId: args.nodeId.trim(),
		input: {
			...(args.title !== undefined ? { title: args.title.trim() } : {}),
			...(args.agent !== undefined ? { agent: args.agent } : {}),
			...(args.mode !== undefined ? { mode: args.mode } : {}),
			...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
			...(args.cwd !== undefined ? { cwd: args.cwd.trim() } : {}),
			...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
			...(args.autoStart !== undefined ? { autoStart: args.autoStart } : {}),
			...(args.dependsOn !== undefined ? { dependsOn: [...new Set(args.dependsOn)] } : {}),
			...(args.note !== undefined ? { note: args.note } : {}),
			...(position !== undefined ? { position } : {}),
		},
	};
}

export async function executeMcpTool(
	name: string,
	args: Record<string, unknown>,
	ctx: McpRequestContext,
): Promise<McpToolExecutionResult> {
	const sessionId = resolveSessionId(args, ctx.defaultSessionId);
	try {
		switch (name) {
			case "get_app_state": {
				const state = ctx.backend.getAppState(sessionId);
				return { data: state, isError: false };
			}
			case "add_thread": {
				const parsed = parseAddThreadArgs(args);
				if (!parsed.ok) {
					return { data: { error: parsed.error }, isError: true };
				}
				const result = await ctx.backend.addThread(sessionId, parsed.input);
				return { data: result, isError: false };
			}
			case "update_thread": {
				const parsed = parseUpdateThreadArgs(args);
				if (!parsed.ok) {
					return { data: { error: parsed.error }, isError: true };
				}
				const result = await ctx.backend.updateThread(sessionId, parsed.nodeId, parsed.input);
				return { data: result, isError: false };
			}
			case "start_thread": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				if (args.force !== undefined && typeof args.force !== "boolean") {
					return { data: { error: "force must be a boolean" }, isError: true };
				}
				const result = await ctx.backend.startThread(
					sessionId,
					args.nodeId.trim(),
					args.force ?? false,
				);
				return { data: result, isError: false };
			}
			case "complete_thread": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				if (args.note !== undefined && typeof args.note !== "string") {
					return { data: { error: "note must be a string" }, isError: true };
				}
				const result = await ctx.backend.completeThread(sessionId, args.nodeId.trim(), args.note);
				return { data: result, isError: false };
			}
			case "reopen_thread": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				const result = await ctx.backend.reopenThread(sessionId, args.nodeId.trim());
				return { data: result, isError: false };
			}
			case "delete_thread": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				const result = await ctx.backend.deleteThread(sessionId, args.nodeId.trim());
				return { data: result, isError: false };
			}
			case "dock_thread": {
				if (args.nodeId !== null && typeof args.nodeId !== "string") {
					return { data: { error: "nodeId must be a string or null" }, isError: true };
				}
				if (args.focus !== undefined && typeof args.focus !== "boolean") {
					return { data: { error: "focus must be a boolean" }, isError: true };
				}
				const dockInput: DockInput = {
					nodeId: args.nodeId,
					...(args.focus !== undefined ? { focus: args.focus } : {}),
				};
				const result = await ctx.backend.dockThread(sessionId, dockInput);
				return { data: result, isError: false };
			}
			case "send_to_thread": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				if (typeof args.message !== "string" || args.message.trim().length === 0) {
					return { data: { error: "message must be a non-empty string" }, isError: true };
				}
				if (args.fromNodeId !== undefined && typeof args.fromNodeId !== "string") {
					return { data: { error: "fromNodeId must be a string" }, isError: true };
				}
				const result = await ctx.backend.sendToThread(sessionId, args.nodeId.trim(), {
					message: args.message.trim(),
					...(typeof args.fromNodeId === "string" && args.fromNodeId.trim().length > 0
						? { fromNodeId: args.fromNodeId.trim() }
						: {}),
				});
				return { data: result, isError: false };
			}
			case "report_to_parent": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				if (typeof args.message !== "string" || args.message.trim().length === 0) {
					return { data: { error: "message must be a non-empty string" }, isError: true };
				}
				const result = await ctx.backend.reportToParent(
					sessionId,
					args.nodeId.trim(),
					args.message.trim(),
				);
				return { data: result, isError: false };
			}
			case "read_thread_output": {
				if (typeof args.nodeId !== "string" || args.nodeId.trim().length === 0) {
					return { data: { error: "nodeId must be a non-empty string" }, isError: true };
				}
				const lines =
					typeof args.lines === "number" && Number.isFinite(args.lines) && args.lines > 0
						? args.lines
						: 80;
				const result = await ctx.backend.readThreadOutput(sessionId, args.nodeId.trim(), lines);
				return { data: result, isError: false };
			}
			case "run_app_action": {
				if (!isAppCommandAction(args.action)) {
					return { data: { error: "Invalid app command action" }, isError: true };
				}
				const action: AppCommandAction = args.action;
				if (action === "eval_js" && !ctx.isDevRequest) {
					return {
						data: { error: "eval_js is only allowed in development mode" },
						isError: true,
					};
				}
				if (args.payload !== undefined && !isRecord(args.payload)) {
					return { data: { error: "payload must be an object" }, isError: true };
				}
				if (args.code !== undefined && typeof args.code !== "string") {
					return { data: { error: "code must be a string" }, isError: true };
				}
				if (action === "eval_js" && (args.code === undefined || args.code.trim().length === 0)) {
					return { data: { error: "code must be a non-empty string for eval_js" }, isError: true };
				}
				const cmd: Omit<AppCommandRequest, "requestId"> = {
					action,
					...(args.payload !== undefined ? { payload: args.payload } : {}),
					...(args.code !== undefined ? { code: args.code } : {}),
				};
				const result = await ctx.backend.dispatchAppCommand(sessionId, cmd);
				return { data: result, isError: !result.ok };
			}
			default:
				return { data: { error: `Unknown tool: ${name}` }, isError: true };
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { data: { error: message }, isError: true };
	}
}

function makeJsonRpcSuccess(id: JsonRpcId, result: unknown): McpHttpResult {
	return {
		kind: "json",
		statusCode: 200,
		body: {
			jsonrpc: "2.0",
			id,
			result,
		},
	};
}

function makeJsonRpcError(
	id: JsonRpcId,
	error: JsonRpcErrorObject,
	statusCode = 200,
): McpHttpResult {
	return {
		kind: "json",
		statusCode,
		body: {
			jsonrpc: "2.0",
			id,
			error,
		},
	};
}

export async function handleMcpJsonRpc(
	rawBody: unknown,
	ctx: McpRequestContext,
): Promise<McpHttpResult> {
	if (!isRecord(rawBody)) {
		return makeJsonRpcError(null, { code: -32600, message: "Invalid JSON-RPC request" }, 400);
	}

	const hasId = "id" in rawBody && rawBody.id !== undefined;
	const id: JsonRpcId = hasId && isJsonRpcId(rawBody.id) ? rawBody.id : null;

	if (typeof rawBody.method !== "string" || rawBody.method.length === 0) {
		return makeJsonRpcError(id, { code: -32600, message: "Missing JSON-RPC method" }, 400);
	}

	const method = rawBody.method;
	const params = rawBody.params;

	if (method === "notifications/initialized" && !hasId) {
		return { kind: "accepted" };
	}

	if (!hasId && method.startsWith("notifications/")) {
		return { kind: "accepted" };
	}

	switch (method) {
		case "initialize":
			return makeJsonRpcSuccess(id, {
				protocolVersion: "2025-03-26",
				capabilities: {
					tools: {},
					resources: {},
				},
				serverInfo: {
					name: "rex-graph",
					version: "0.1.0",
				},
			});
		case "ping":
			return makeJsonRpcSuccess(id, {});
		case "tools/list":
			return makeJsonRpcSuccess(id, { tools: MCP_TOOLS });
		case "tools/call": {
			if (!isRecord(params) || typeof params.name !== "string" || params.name.length === 0) {
				return makeJsonRpcError(id, { code: -32602, message: "tools/call requires params.name" });
			}
			let toolArgs: Record<string, unknown> = {};
			if (params.arguments !== undefined) {
				if (!isRecord(params.arguments)) {
					return makeJsonRpcError(id, {
						code: -32602,
						message: "tools/call params.arguments must be an object",
					});
				}
				toolArgs = params.arguments;
			}
			const execution = await executeMcpTool(params.name, toolArgs, ctx);
			if (ctx.traceId && ctx.traceRegistry) {
				ctx.traceRegistry.record(ctx.traceId, {
					name: params.name,
					args: toolArgs,
					result: execution.data,
					...(execution.isError ? { isError: true } : {}),
				});
			}
			return makeJsonRpcSuccess(id, {
				content: [
					{
						type: "text",
						text: JSON.stringify(execution.data, null, 2),
					},
				],
				isError: execution.isError,
			});
		}
		case "resources/list":
			return makeJsonRpcSuccess(id, {
				resources: listMcpResources(ctx.backend, ctx.defaultSessionId),
			});
		case "resources/read": {
			if (!isRecord(params) || typeof params.uri !== "string" || params.uri.length === 0) {
				return makeJsonRpcError(id, { code: -32602, message: "resources/read requires params.uri" });
			}
			const readResult = readMcpResource(ctx.backend, ctx.defaultSessionId, params.uri);
			if (!readResult.ok) {
				return makeJsonRpcError(id, { code: -32602, message: readResult.message });
			}
			return makeJsonRpcSuccess(id, {
				contents: [
					{
						uri: params.uri,
						mimeType: "application/json",
						text: readResult.text,
					},
				],
			});
		}
		default:
			return makeJsonRpcError(id, { code: -32601, message: `Method not found: ${method}` });
	}
}

export function makeMcpParseErrorResponse(): McpHttpResult {
	return makeJsonRpcError(null, { code: -32700, message: "Parse error: invalid JSON" }, 400);
}

function buildStateSummary(sessionId: string, appState: AppStateSnapshot): Record<string, unknown> {
	return {
		sessionId,
		uiState: appState.uiState,
		dockedNodeId: appState.graph.view.dockedNodeId,
		nodes: appState.graph.nodes.map((node) => {
			const view = appState.views[node.id];
			return {
				id: node.id,
				title: node.title,
				status: node.status,
				headerKind: view?.headerKind ?? null,
				pillLabel: view?.pillLabel ?? null,
				mode: node.mode,
				agent: node.agent,
				dependsOn: node.dependsOn,
				unblocksCount: view?.unblocksCount ?? 0,
				note: node.note,
				prompt: node.prompt,
			};
		}),
	};
}

export function buildDevChatSystemPrompt(
	sessionId: string,
	appState: AppStateSnapshot,
	projectRoot?: string,
): string {
	const root = projectRoot ?? path.resolve(import.meta.dirname, "../..");
	const stateSummary = buildStateSummary(sessionId, appState);

	return [
		`You are the in-app developer assistant for iterating on the rex-graph application itself at ${root}.`,
		"Your job is to inspect, debug, style, and edit the rex-graph app codebase directly based on the user's requests and the live UI state.",
		"Key source files: src/ui/App.tsx, src/ui/styles.css, src/ui/layout.ts, src/ui/DevChatPanel.tsx, src/server.ts, src/mcp.ts, src/rex.ts, src/cli.ts, src/types.ts.",
		"You can edit files in this repo directly and also use the connected rex-graph MCP server tools (get_app_state, run_app_action including eval_js, add_thread, update_thread, dock_thread) to inspect the live browser DOM/CSS/React state or test changes against sessionId.",
		"After editing src/ui/* or src/*.ts files, rex-graphd automatically rebuilds and hot reloads all open tabs (CSS updates swap live without reload). You can still run `./node_modules/.bin/tsc --noEmit -p tsconfig.ui.json` or `./node_modules/.bin/tsc --noEmit -p tsconfig.node.json` to verify types.",
		"Be concise and report the exact files edited, commands run, and live checks performed.",
		"",
		"Current application state snapshot:",
		JSON.stringify(stateSummary, null, 2),
	].join("\n");
}

function resolveAnthropicMessagesUrl(baseUrl: string | undefined): string {
	const trimmed = (baseUrl ?? "https://api.anthropic.com").trim().replace(/\/+$/, "");
	if (trimmed.endsWith("/v1/messages")) {
		return trimmed;
	}
	if (trimmed.endsWith("/v1")) {
		return `${trimmed}/messages`;
	}
	return `${trimmed}/v1/messages`;
}

function resolveOpenAiChatCompletionsUrl(baseUrl: string | undefined): string {
	const trimmed = (baseUrl ?? "https://api.openai.com/v1").trim().replace(/\/+$/, "");
	if (trimmed.endsWith("/chat/completions")) {
		return trimmed;
	}
	if (trimmed.endsWith("/v1")) {
		return `${trimmed}/chat/completions`;
	}
	return `${trimmed}/v1/chat/completions`;
}

async function runAnthropicDevChat(
	apiKey: string,
	systemPrompt: string,
	messages: readonly DevChatMessage[],
	sessionId: string,
	backend: McpBackend,
): Promise<DevChatResponse> {
	const url = resolveAnthropicMessagesUrl(process.env.REX_GRAPH_ANTHROPIC_BASE_URL);
	const model = (process.env.REX_GRAPH_ANTHROPIC_MODEL ?? "").trim() || DEFAULT_ANTHROPIC_MODEL;
	const tools = MCP_TOOLS.map((tool) => ({
		name: tool.name,
		description: tool.description,
		input_schema: tool.inputSchema,
	}));
	const conversation: Array<Record<string, unknown>> = messages.map((msg) => ({
		role: msg.role,
		content: msg.content,
	}));
	const toolCalls: DevChatToolTrace[] = [];
	let lastText = "";

	for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-api-key": apiKey,
				"anthropic-version": "2023-06-01",
			},
			body: JSON.stringify({
				model,
				max_tokens: 2048,
				system: systemPrompt,
				tools,
				messages: conversation,
			}),
		});
		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Anthropic API error (${response.status}): ${errorText.slice(0, 500)}`);
		}

		const raw: unknown = await response.json();
		if (!isRecord(raw) || !Array.isArray(raw.content)) {
			throw new Error("Unexpected Anthropic API response shape");
		}

		const textBlocks: string[] = [];
		const toolUseBlocks: Array<{
			readonly id: string;
			readonly name: string;
			readonly input: Record<string, unknown>;
		}> = [];

		for (const block of raw.content) {
			if (!isRecord(block) || typeof block.type !== "string") {
				continue;
			}
			if (block.type === "text" && typeof block.text === "string") {
				textBlocks.push(block.text);
			} else if (
				block.type === "tool_use" &&
				typeof block.id === "string" &&
				typeof block.name === "string"
			) {
				toolUseBlocks.push({
					id: block.id,
					name: block.name,
					input: isRecord(block.input) ? block.input : {},
				});
			}
		}

		if (textBlocks.length > 0) {
			lastText = textBlocks.join("\n").trim();
		}

		if (toolUseBlocks.length === 0) {
			return {
				reply: lastText,
				provider: "anthropic",
				toolCalls,
				graph: backend.getAppState(sessionId).graph,
			};
		}

		conversation.push({
			role: "assistant",
			content: raw.content,
		});

		const toolResults: Array<Record<string, unknown>> = [];
		for (const block of toolUseBlocks) {
			const execution = await executeMcpTool(block.name, block.input, {
				backend,
				defaultSessionId: sessionId,
				isDevRequest: true,
			});
			toolCalls.push({
				name: block.name,
				args: block.input,
				result: execution.data,
				...(execution.isError ? { isError: true } : {}),
			});
			toolResults.push({
				type: "tool_result",
				tool_use_id: block.id,
				content: JSON.stringify(execution.data),
				...(execution.isError ? { is_error: true } : {}),
			});
		}

		conversation.push({
			role: "user",
			content: toolResults,
		});
	}

	return {
		reply: lastText || "Completed tool execution.",
		provider: "anthropic",
		toolCalls,
		graph: backend.getAppState(sessionId).graph,
	};
}

function parseJsonArgsObject(rawArguments: string): Record<string, unknown> {
	const trimmed = rawArguments.trim();
	if (trimmed.length === 0) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

async function runOpenAiDevChat(
	apiKey: string,
	systemPrompt: string,
	messages: readonly DevChatMessage[],
	sessionId: string,
	backend: McpBackend,
): Promise<DevChatResponse> {
	const url = resolveOpenAiChatCompletionsUrl(process.env.REX_GRAPH_OPENAI_BASE_URL);
	const model = (process.env.REX_GRAPH_OPENAI_MODEL ?? "").trim() || DEFAULT_OPENAI_MODEL;
	const tools = MCP_TOOLS.map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.inputSchema,
		},
	}));
	const conversation: Array<Record<string, unknown>> = [
		{ role: "system", content: systemPrompt },
		...messages.map((msg) => ({
			role: msg.role,
			content: msg.content,
		})),
	];
	const toolCalls: DevChatToolTrace[] = [];
	let lastText = "";

	for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify({
				model,
				messages: conversation,
				tools,
			}),
		});
		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`OpenAI API error (${response.status}): ${errorText.slice(0, 500)}`);
		}

		const raw: unknown = await response.json();
		if (!isRecord(raw) || !Array.isArray(raw.choices) || raw.choices.length === 0) {
			throw new Error("Unexpected OpenAI API response shape");
		}
		const firstChoice = raw.choices[0];
		if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
			throw new Error("Missing message in OpenAI API response");
		}

		const message = firstChoice.message;
		const content = typeof message.content === "string" ? message.content : "";
		if (content.trim().length > 0) {
			lastText = content.trim();
		}

		const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
		const parsedCalls: Array<{
			readonly id: string;
			readonly name: string;
			readonly args: Record<string, unknown>;
		}> = [];

		for (const item of rawToolCalls) {
			if (!isRecord(item) || typeof item.id !== "string" || !isRecord(item.function)) {
				continue;
			}
			if (typeof item.function.name !== "string") {
				continue;
			}
			const rawArgs = typeof item.function.arguments === "string" ? item.function.arguments : "{}";
			parsedCalls.push({
				id: item.id,
				name: item.function.name,
				args: parseJsonArgsObject(rawArgs),
			});
		}

		if (parsedCalls.length === 0) {
			return {
				reply: lastText,
				provider: "openai",
				toolCalls,
				graph: backend.getAppState(sessionId).graph,
			};
		}

		conversation.push({
			role: "assistant",
			content: typeof message.content === "string" ? message.content : null,
			tool_calls: rawToolCalls,
		});

		for (const call of parsedCalls) {
			const execution = await executeMcpTool(call.name, call.args, {
				backend,
				defaultSessionId: sessionId,
				isDevRequest: true,
			});
			toolCalls.push({
				name: call.name,
				args: call.args,
				result: execution.data,
				...(execution.isError ? { isError: true } : {}),
			});
			conversation.push({
				role: "tool",
				tool_call_id: call.id,
				content: JSON.stringify(execution.data),
			});
		}
	}

	return {
		reply: lastText || "Completed tool execution.",
		provider: "openai",
		toolCalls,
		graph: backend.getAppState(sessionId).graph,
	};
}

function buildClaudeConversationPrompt(
	systemPrompt: string,
	messages: readonly DevChatMessage[],
): string {
	const transcript = messages
		.map((msg) => `${msg.role === "user" ? "User" : "Assistant"}: ${msg.content}`)
		.join("\n\n");
	return `${systemPrompt}\n\nConversation:\n${transcript}`;
}

function spawnCliProcess(
	bin: string,
	args: readonly string[],
	timeoutMs: number,
	cwd?: string,
	onStdoutLine?: (line: string) => void,
	signal?: AbortSignal,
): Promise<string> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			const abortErr = new Error("Aborted");
			abortErr.name = "AbortError";
			reject(abortErr);
			return;
		}
		const child = spawn(bin, [...args], {
			cwd,
			env: buildRexEnv(),
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let lineBuffer = "";
		let settled = false;

		const onAbort = (): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (!child.killed) {
				child.kill("SIGTERM");
				setTimeout(() => {
					if (!child.killed) {
						child.kill("SIGKILL");
					}
				}, 800).unref();
			}
			const abortErr = new Error("Aborted");
			abortErr.name = "AbortError";
			reject(abortErr);
		};

		signal?.addEventListener("abort", onAbort, { once: true });

		const cleanup = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};

		const timer = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			if (!child.killed) {
				child.kill("SIGKILL");
			}
			reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk);
			if (onStdoutLine) {
				lineBuffer += chunk.toString("utf8");
				let newlineIdx = lineBuffer.indexOf("\n");
				while (newlineIdx !== -1) {
					const line = lineBuffer.slice(0, newlineIdx).trim();
					lineBuffer = lineBuffer.slice(newlineIdx + 1);
					if (line.length > 0) {
						onStdoutLine(line);
					}
					newlineIdx = lineBuffer.indexOf("\n");
				}
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});
		child.on("error", (err) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			reject(new Error(`Failed to run ${bin}: ${err.message}`));
		});
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			if (onStdoutLine && lineBuffer.trim().length > 0) {
				onStdoutLine(lineBuffer.trim());
				lineBuffer = "";
			}
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			const stderr = Buffer.concat(stderrChunks).toString("utf8");
			if (code !== 0) {
				const detail = stderr.trim() || stdout.trim() || `exit code ${String(code)}`;
				reject(new Error(`${bin} failed: ${detail}`));
				return;
			}
			resolve(stdout);
		});
	});
}

export async function listOpenCodeModels(opencodeBin = "opencode"): Promise<DevModelsResponse> {
	const now = Date.now();
	if (
		cachedModels &&
		cachedModels.bin === opencodeBin &&
		now - cachedModels.fetchedAt < MODELS_CACHE_TTL_MS
	) {
		return cachedModels.value;
	}
	const stdout = await spawnCliProcess(opencodeBin, ["models"], 15_000);
	const models = stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && line.includes("/") && !line.startsWith("Error:"));
	const defaultModel =
		PREFERRED_OPENCODE_MODELS.find((candidate) => models.includes(candidate)) ?? models[0] ?? "";
	const value: DevModelsResponse = { models, defaultModel };
	cachedModels = { fetchedAt: now, bin: opencodeBin, value };
	return value;
}

function shortText(value: string, max = 44): string {
	const oneLine = value.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function describeToolActivity(toolName: string, args: Record<string, unknown>): string {
	const lower = toolName.toLowerCase();
	if (lower === "shell" || lower === "bash") {
		const cmd = typeof args.command === "string" ? args.command : "";
		return cmd ? `Running ${shortText(cmd, 42)}` : "Running command…";
	}
	const fileTarget =
		typeof args.filePath === "string"
			? args.filePath
			: typeof args.path === "string"
				? args.path
				: typeof args.file_path === "string"
					? args.file_path
					: "";
	const shortFile = fileTarget ? path.basename(fileTarget) : "";
	if (lower === "read") {
		return shortFile ? `Reading ${shortFile}` : "Reading file…";
	}
	if (lower === "edit" || lower === "patch" || lower === "apply_patch") {
		return shortFile ? `Editing ${shortFile}` : "Editing code…";
	}
	if (lower === "write") {
		return shortFile ? `Writing ${shortFile}` : "Writing file…";
	}
	if (lower === "grep" || lower === "glob" || lower === "search") {
		const pattern = typeof args.pattern === "string" ? args.pattern : "";
		return pattern ? `Searching ${shortText(pattern, 34)}` : "Searching codebase…";
	}
	return `Running ${shortText(toolName, 36)}`;
}

function parseOpenCodeEventLine(rawLine: string): {
	readonly sessionId?: string;
	readonly text?: string;
	readonly tool?: DevChatToolTrace;
	readonly status?: { readonly phase: "thinking" | "working" | "tool" | "generating"; readonly label: string };
} | null {
	const trimmed = rawLine.trim();
	if (!trimmed.startsWith("{")) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) {
		return null;
	}
	const sessionId =
		typeof parsed.sessionID === "string" && parsed.sessionID.length > 0
			? parsed.sessionID
			: undefined;
	const part = isRecord(parsed.part) ? parsed.part : null;

	if (parsed.type === "step_start" || parsed.type === "reasoning") {
		return {
			...(sessionId ? { sessionId } : {}),
			status: { phase: "thinking", label: "Thinking…" },
		};
	}
	if (parsed.type === "step_finish") {
		const reason = part && typeof part.reason === "string" ? part.reason : "";
		return {
			...(sessionId ? { sessionId } : {}),
			...(reason === "tool-calls"
				? { status: { phase: "working", label: "Working…" } }
				: {}),
		};
	}
	if (parsed.type === "text" && part && typeof part.text === "string") {
		return {
			...(sessionId ? { sessionId } : {}),
			text: part.text,
			status: { phase: "generating", label: "Generating text…" },
		};
	}
	if (parsed.type === "tool_use" && part) {
		const name = typeof part.tool === "string" ? part.tool : "tool";
		const state = isRecord(part.state) ? part.state : null;
		const args = state && isRecord(state.input) ? state.input : {};
		const isError = state?.status === "error";
		const result = isError
			? (state?.error ?? "Tool error")
			: (state?.output ?? state?.metadata ?? {});
		const tool: DevChatToolTrace = {
			name,
			args,
			result,
			...(isError ? { isError: true } : {}),
		};
		return {
			...(sessionId ? { sessionId } : {}),
			tool,
			status: { phase: "tool", label: describeToolActivity(name, args) },
		};
	}
	return sessionId ? { sessionId } : null;
}

function extensionForMime(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/png":
			return ".png";
		case "image/jpeg":
		case "image/jpg":
			return ".jpg";
		case "image/webp":
			return ".webp";
		case "image/gif":
			return ".gif";
		case "image/svg+xml":
			return ".svg";
		default:
			return ".png";
	}
}

export function persistDevChatImages(
	images: readonly DevChatImage[] | undefined,
	stateDir?: string,
): SavedDevChatImage[] {
	if (!images || images.length === 0) {
		return [];
	}
	const baseDir = stateDir ?? path.join(os.homedir(), ".local", "state", "rex-graph");
	const dir = path.join(baseDir, "dev-attachments");
	fs.mkdirSync(dir, { recursive: true });
	const saved: SavedDevChatImage[] = [];
	for (const image of images) {
		const commaIdx = image.dataUrl.indexOf(",");
		if (commaIdx === -1) {
			continue;
		}
		const base64 = image.dataUrl.slice(commaIdx + 1);
		const safeStem = image.name
			.replace(/\.[^.]+$/, "")
			.replace(/[^a-zA-Z0-9._-]/g, "_")
			.slice(0, 40) || "image";
		const ext = extensionForMime(image.mimeType);
		const fileName = `${Date.now()}-${randomBytes(4).toString("hex")}-${safeStem}${ext}`;
		const filePath = path.join(dir, fileName);
		fs.writeFileSync(filePath, Buffer.from(base64, "base64"));
		saved.push({
			filePath,
			fileName,
			name: image.name,
			mimeType: image.mimeType,
		});
	}
	return saved;
}

async function runOpenCodeDevChat(
	options: RunDevChatOptions,
	systemPrompt: string,
	appState: AppStateSnapshot,
): Promise<DevChatResponse> {
	const projectRoot = options.projectRoot ?? path.resolve(import.meta.dirname, "../..");
	const opencodeBin = options.opencodeBin ?? "opencode";
	const imagePaths =
		options.savedImagePaths !== undefined
			? [...options.savedImagePaths]
			: persistDevChatImages(options.images, options.stateDir).map((item) => item.filePath);
	const latestMessage = options.messages[options.messages.length - 1]?.content ?? "";
	const attachmentNote =
		imagePaths.length > 0
			? `\n\nAttached image files:\n${imagePaths.map((p) => `- ${p}`).join("\n")}`
			: "";
	const prompt = options.opencodeSessionId
		? [
				"Updated live application state snapshot:",
				JSON.stringify(buildStateSummary(options.sessionId, appState), null, 2),
				"",
				"User request:",
				latestMessage,
			].join("\n") + attachmentNote
		: buildClaudeConversationPrompt(systemPrompt, options.messages) + attachmentNote;

	const args = ["run", "--format", "json", "--thinking", "--archived", "--auto"];
	if (options.model && options.model.trim().length > 0) {
		args.push("--model", options.model.trim());
	}
	if (options.opencodeSessionId && options.opencodeSessionId.trim().length > 0) {
		args.push("--session", options.opencodeSessionId.trim());
	}
	for (const filePath of imagePaths) {
		args.push("--file", filePath);
	}
	args.push(prompt);

	options.onEvent?.({ kind: "status", phase: "starting", label: "Starting opencode…" });

	const textParts: string[] = [];
	const toolCalls: DevChatToolTrace[] = [];
	let sessionId: string | undefined = options.opencodeSessionId;

	const stdout = await spawnCliProcess(
		opencodeBin,
		args,
		OPENCODE_TIMEOUT_MS,
		projectRoot,
		(line) => {
			const parsed = parseOpenCodeEventLine(line);
			if (!parsed) {
				return;
			}
			if (parsed.sessionId) {
				sessionId = parsed.sessionId;
			}
			if (parsed.status) {
				options.onEvent?.({
					kind: "status",
					phase: parsed.status.phase,
					label: parsed.status.label,
				});
			}
			if (parsed.tool) {
				toolCalls.push(parsed.tool);
				options.onEvent?.({ kind: "tool", trace: parsed.tool });
			}
			if (parsed.text) {
				textParts.push(parsed.text);
				options.onEvent?.({ kind: "text", delta: parsed.text });
			}
		},
		options.signal,
	);

	const reply = textParts.join("").trim() || stdout.trim();
	return {
		reply,
		provider: "opencode",
		...(options.model ? { model: options.model } : {}),
		...(sessionId ? { opencodeSessionId: sessionId } : {}),
		toolCalls,
		graph: options.backend.getAppState(options.sessionId).graph,
	};
}

async function runClaudeCliDevChat(
	options: RunDevChatOptions,
	systemPrompt: string,
): Promise<DevChatResponse> {
	const traceId = `trace-${randomBytes(6).toString("hex")}`;
	options.traceRegistry.register(traceId);
	try {
		const mcpUrl = `${options.serverUrl.replace(/\/+$/, "")}/mcp?session=${encodeURIComponent(options.sessionId)}`;
		const mcpConfigJson = JSON.stringify({
			mcpServers: {
				"rex-graph": {
					type: "http",
					url: mcpUrl,
					headers: {
						"x-rex-graph-dev": "1",
						"x-rex-graph-trace-id": traceId,
					},
				},
			},
		});
		const conversationPrompt = buildClaudeConversationPrompt(systemPrompt, options.messages);
		const claudeBin = options.claudeBin ?? "claude";
		const stdout = await spawnCliProcess(
			claudeBin,
			[
				"-p",
				conversationPrompt,
				"--output-format",
				"json",
				"--mcp-config",
				mcpConfigJson,
				"--strict-mcp-config",
				"--permission-mode",
				"bypassPermissions",
				"--allowedTools",
				"mcp__rex-graph__*",
				"--disallowedTools",
				"Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch",
			],
			CLAUDE_TIMEOUT_MS,
		);

		let reply = stdout.trim();
		try {
			const parsed: unknown = JSON.parse(reply);
			if (isRecord(parsed) && typeof parsed.result === "string") {
				reply = parsed.result;
			}
		} catch {
			void 0;
		}

		const toolCalls = options.traceRegistry.consume(traceId);
		return {
			reply,
			provider: "claude-cli",
			toolCalls,
			graph: options.backend.getAppState(options.sessionId).graph,
		};
	} finally {
		options.traceRegistry.remove(traceId);
	}
}

export async function runDevChat(options: RunDevChatOptions): Promise<DevChatResponse> {
	const appState = options.backend.getAppState(options.sessionId);
	const systemPrompt = buildDevChatSystemPrompt(options.sessionId, appState, options.projectRoot);

	if (options.devChatProvider) {
		const recordedToolCalls: DevChatToolTrace[] = [];
		const result = await options.devChatProvider({
			sessionId: options.sessionId,
			systemPrompt,
			messages: options.messages,
			appState,
			serverUrl: options.serverUrl,
			tools: MCP_TOOLS,
			callTool: async (name: string, args: Record<string, unknown>) => {
				const execution = await executeMcpTool(name, args, {
					backend: options.backend,
					defaultSessionId: options.sessionId,
					isDevRequest: true,
				});
				recordedToolCalls.push({
					name,
					args,
					result: execution.data,
					...(execution.isError ? { isError: true } : {}),
				});
				return execution;
			},
		});
		return {
			reply: result.reply,
			provider: result.provider ?? "custom",
			toolCalls: result.toolCalls ?? recordedToolCalls,
			graph: options.backend.getAppState(options.sessionId).graph,
		};
	}

	if (options.claudeBin) {
		return runClaudeCliDevChat(options, systemPrompt);
	}

	const anthropicKey = (process.env.ANTHROPIC_API_KEY ?? "").trim();
	if (anthropicKey.length > 0 && !options.model?.includes("/")) {
		return runAnthropicDevChat(
			anthropicKey,
			systemPrompt,
			options.messages,
			options.sessionId,
			options.backend,
		);
	}

	const openAiKey = (process.env.OPENAI_API_KEY ?? "").trim();
	if (openAiKey.length > 0 && !options.model?.includes("/")) {
		return runOpenAiDevChat(
			openAiKey,
			systemPrompt,
			options.messages,
			options.sessionId,
			options.backend,
		);
	}

	return runOpenCodeDevChat(options, systemPrompt, appState);
}
