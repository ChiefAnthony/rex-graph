import { execFile, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { AgentKind } from "./types.js";

const REX_PATH_PREFIXES = [
	"/Users/anthony/.local/bin",
	"/Users/anthony/.opencode/bin",
	"/Users/anthony/.vite-plus/bin",
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/Users/anthony/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
] as const;

const KICKSTART_INITIAL_DELAY_MS = 1400;
const KICKSTART_ENTER_DELAY_MS = 350;
const DOCK_SPLIT_RATIO = 0.68;

export interface SpawnDetachedAgentOptions {
	readonly sessionId: string;
	readonly nodeId: string;
	readonly label: string;
	readonly cwd: string;
	readonly agent: AgentKind;
	readonly briefPath: string;
	readonly serverUrl: string;
	readonly skipKickstart?: boolean;
}

export interface DockBlockBesideGraphOptions {
	readonly sessionId: string;
	readonly windowId: string | null;
	readonly graphBlockId: string;
	readonly targetBlockId: string;
	readonly focus: boolean;
	readonly managedBlockIds?: ReadonlySet<string>;
}

export interface UndockGraphWindowOptions {
	readonly sessionId: string;
	readonly windowId: string | null;
	readonly graphBlockId: string;
	readonly managedBlockIds?: ReadonlySet<string>;
}

export type RexSessionEvent =
	| { readonly kind: "program_status"; readonly blockId: string; readonly state: string }
	| { readonly kind: "block_closed"; readonly blockId: string };

export interface RexEventSubscription {
	close(): void;
}

export interface DiscoveredRexAgent {
	readonly blockId: string;
	readonly windowId: string | null;
	readonly windowLabel: string;
	readonly blockLabel: string;
	readonly agent: AgentKind;
	readonly title: string;
	readonly cwd: string;
}

export interface RexAdapter {
	spawnDetachedAgent(opts: SpawnDetachedAgentOptions): Promise<{ blockId: string }>;
	dockBlockBesideGraph(opts: DockBlockBesideGraphOptions): Promise<void>;
	undockGraphWindow(opts: UndockGraphWindowOptions): Promise<void>;
	closeBlock(sessionId: string, blockId: string): Promise<void>;
	focusBlock?(sessionId: string, blockId: string): Promise<void>;
	sendTextToBlock?(sessionId: string, blockId: string, text: string): Promise<void>;
	captureBlockOutput?(sessionId: string, blockId: string, maxLines?: number): Promise<string>;
	listSessionBlockIds(sessionId: string): Promise<Set<string>>;
	listSessionAgents?(
		sessionId: string,
		excludeBlockIds?: ReadonlySet<string>,
	): Promise<readonly DiscoveredRexAgent[]>;
	subscribeSessionEvents(
		sessionId: string,
		onEvent: (ev: RexSessionEvent) => void,
	): RexEventSubscription;
}

export interface LiveRexAdapterOptions {
	readonly rexBin?: string;
	readonly kickstartInitialDelayMs?: number;
	readonly kickstartEnterDelayMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildRexEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const existingParts = (baseEnv.PATH ?? "").split(path.delimiter).filter(Boolean);
	const merged: string[] = [...REX_PATH_PREFIXES];
	for (const entry of existingParts) {
		if (!merged.includes(entry)) {
			merged.push(entry);
		}
	}
	return {
		...baseEnv,
		PATH: merged.join(path.delimiter),
	};
}

function runRexCommand(rexBin: string, args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			rexBin,
			[...args],
			{
				env: buildRexEnv(),
				maxBuffer: 8 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error) {
					const detail = stderr.trim() || stdout.trim() || error.message;
					reject(new Error(`rex ${args.join(" ")} failed: ${detail}`));
					return;
				}
				resolve(stdout);
			},
		);
	});
}

async function callRexApi(
	rexBin: string,
	sessionId: string,
	method: string,
	params: Record<string, unknown>,
): Promise<unknown> {
	const stdout = await runRexCommand(rexBin, [
		"api",
		"call",
		"-s",
		sessionId,
		method,
		JSON.stringify(params),
	]);
	const trimmed = stdout.trim();
	if (!trimmed) {
		return {};
	}
	const parsed: unknown = JSON.parse(trimmed);
	return parsed;
}

function unrefDelay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref();
	});
}

function collectLayoutBlockIds(node: unknown, out: Set<string>): void {
	if (!isRecord(node)) {
		return;
	}
	if (typeof node.block_id === "string" && node.block_id.length > 0) {
		out.add(node.block_id);
	}
	if (isRecord(node.split)) {
		collectLayoutBlockIds(node.split.before, out);
		collectLayoutBlockIds(node.split.after, out);
	}
	if ("before" in node) {
		collectLayoutBlockIds(node.before, out);
	}
	if ("after" in node) {
		collectLayoutBlockIds(node.after, out);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			collectLayoutBlockIds(child, out);
		}
	}
}

function collectWindowPlacedBlockIds(windowRecord: Record<string, unknown>): Set<string> {
	const placedIds = new Set<string>();
	if (Array.isArray(windowRecord.layers)) {
		for (const layer of windowRecord.layers) {
			if (!isRecord(layer)) {
				continue;
			}
			if (layer.kind === "floating") {
				continue;
			}
			if ("layout" in layer) {
				collectLayoutBlockIds(layer.layout, placedIds);
			}
			if (Array.isArray(layer.blocks)) {
				for (const blockEntry of layer.blocks) {
					if (typeof blockEntry === "string" && blockEntry.length > 0) {
						placedIds.add(blockEntry);
					} else if (isRecord(blockEntry) && typeof blockEntry.block_id === "string") {
						placedIds.add(blockEntry.block_id);
					}
				}
			}
		}
	}
	if ("layout" in windowRecord) {
		collectLayoutBlockIds(windowRecord.layout, placedIds);
	}
	return placedIds;
}

function extractWindows(viewPayload: unknown): Record<string, unknown>[] {
	if (!isRecord(viewPayload)) {
		return [];
	}
	const rawWindows = Array.isArray(viewPayload.windows)
		? viewPayload.windows
		: isRecord(viewPayload.session) && Array.isArray(viewPayload.session.windows)
			? viewPayload.session.windows
			: [];
	return rawWindows.filter(isRecord);
}

function findGraphWindowPlacedBlocks(
	viewPayload: unknown,
	windowId: string | null,
	graphBlockId: string,
): Set<string> | null {
	const windows = extractWindows(viewPayload);
	let windowIdMatch: Set<string> | null = null;
	for (const win of windows) {
		const placed = collectWindowPlacedBlockIds(win);
		if (placed.has(graphBlockId)) {
			return placed;
		}
		if (windowId !== null && win.window_id === windowId) {
			windowIdMatch = placed;
		}
	}
	return windowIdMatch;
}

function parseSessionEventLine(line: string): RexSessionEvent | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || parsed.type !== "session_event") {
		return null;
	}
	const outerPayload = isRecord(parsed.payload) ? parsed.payload : null;
	const inner = outerPayload && isRecord(outerPayload.event) ? outerPayload.event : null;
	if (!inner || typeof inner.type !== "string") {
		return null;
	}
	const innerPayload = isRecord(inner.payload) ? inner.payload : null;
	if (!innerPayload) {
		return null;
	}
	if (inner.type === "block_closed" && typeof innerPayload.block_id === "string") {
		return {
			kind: "block_closed",
			blockId: innerPayload.block_id,
		};
	}
	if (
		inner.type === "block_event" &&
		innerPayload.name === "program_status_changed" &&
		typeof innerPayload.block_id === "string"
	) {
		const eventPayload = isRecord(innerPayload.payload) ? innerPayload.payload : null;
		const record = eventPayload && isRecord(eventPayload.record) ? eventPayload.record : null;
		if (record && typeof record.state === "string") {
			return {
				kind: "program_status",
				blockId: innerPayload.block_id,
				state: record.state,
			};
		}
	}
	return null;
}

function isNotFoundError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /not[_ -]?found/i.test(message);
}

function matchAgentToken(raw: string): AgentKind | null {
	const trimmed = raw.trim().replace(/^-+/, "");
	if (!trimmed) {
		return null;
	}
	const base = path.basename(trimmed).toLowerCase();
	if (base.includes("terminal-browser") || base.includes("rex-graph")) {
		return null;
	}
	if (base === "claude" || base.includes("claude") || /^\d+\.\d+\.\d+$/.test(base)) {
		return "claude";
	}
	if (base === "codex" || base.includes("codex")) {
		return "codex";
	}
	if (base === "opencode" || base.includes("opencode")) {
		return "opencode";
	}
	if (base === "agy" || base.includes("antigravity")) {
		return "agy";
	}
	if (base === "pi") {
		return "pi";
	}
	return null;
}

function isIgnoredProcessEntry(entry: Record<string, unknown>): boolean {
	for (const key of ["name", "argv0", "path", "invoked_path"] as const) {
		const value = entry[key];
		if (typeof value === "string") {
			const lower = value.toLowerCase();
			if (lower.includes("terminal-browser") || lower.includes("rex-graph")) {
				return true;
			}
		}
	}
	return false;
}

function detectAgentInProcessEntry(entry: Record<string, unknown>): AgentKind | null {
	for (const key of ["name", "argv0", "invoked_path", "path"] as const) {
		const value = entry[key];
		if (typeof value === "string") {
			const matched = matchAgentToken(value);
			if (matched) {
				return matched;
			}
		}
	}
	return null;
}

export function detectAgentFromProcessPayload(payload: unknown): {
	readonly agent: AgentKind;
	readonly cwd: string;
} | null {
	if (!isRecord(payload)) {
		return null;
	}
	const entries: Record<string, unknown>[] = [];
	if (isRecord(payload.foreground)) {
		entries.push(payload.foreground);
	}
	if (Array.isArray(payload.ancestors)) {
		for (const item of payload.ancestors) {
			if (isRecord(item)) {
				entries.push(item);
			}
		}
	}
	for (const entry of entries) {
		if (isIgnoredProcessEntry(entry)) {
			return null;
		}
	}

	let detectedAgent: AgentKind | null = null;
	let detectedCwd = "";
	for (const entry of entries) {
		if (!detectedCwd && typeof entry.cwd === "string" && entry.cwd.trim().length > 0) {
			detectedCwd = entry.cwd.trim();
		}
		if (!detectedAgent) {
			const matched = detectAgentInProcessEntry(entry);
			if (matched) {
				detectedAgent = matched;
				if (typeof entry.cwd === "string" && entry.cwd.trim().length > 0) {
					detectedCwd = entry.cwd.trim();
				}
			}
		}
	}
	if (!detectedAgent) {
		return null;
	}
	if (!detectedCwd && typeof payload.home === "string" && payload.home.trim().length > 0) {
		detectedCwd = payload.home.trim();
	}
	return {
		agent: detectedAgent,
		cwd: detectedCwd || process.cwd(),
	};
}

export function formatDiscoveredAgentTitle(opts: {
	readonly agent: AgentKind;
	readonly terminalTitle: string;
	readonly blockLabel: string;
	readonly windowLabel: string;
	readonly cwd: string;
}): string {
	const rawTitle = opts.terminalTitle.trim();
	const lowerTitle = rawTitle.toLowerCase();
	const looksLikeShellPrompt = /^[^@\s]+@[^:\s]+:/.test(rawTitle);
	const looksLikeGenericTitle =
		rawTitle.length === 0 ||
		lowerTitle === opts.agent ||
		lowerTitle === "zsh" ||
		lowerTitle === "bash" ||
		lowerTitle === "fish" ||
		looksLikeShellPrompt;
	if (!looksLikeGenericTitle) {
		return rawTitle;
	}

	const rawBlockLabel = opts.blockLabel.trim();
	const lowerBlock = rawBlockLabel.toLowerCase();
	if (
		rawBlockLabel.length > 0 &&
		lowerBlock !== "shell" &&
		lowerBlock !== "graph" &&
		lowerBlock !== opts.agent
	) {
		return rawBlockLabel;
	}

	const rawWindowLabel = opts.windowLabel.trim();
	if (rawWindowLabel.length > 0 && !/^Window [0-9a-f]{8}$/i.test(rawWindowLabel)) {
		return rawWindowLabel;
	}

	const home = os.homedir();
	const dirLabel =
		opts.cwd === home ? "~" : path.basename(opts.cwd.replace(/\/+$/, "")) || opts.cwd;
	return `${opts.agent} · ${dirLabel}`;
}

interface SessionBlockDescriptor {
	readonly blockId: string;
	readonly windowId: string | null;
	readonly windowLabel: string;
	readonly blockLabel: string;
	readonly isActiveWindow: boolean;
}

function collectSessionTerminalBlocks(view: unknown): SessionBlockDescriptor[] {
	if (!isRecord(view) || !Array.isArray(view.windows)) {
		return [];
	}
	const activeWindowId =
		typeof view.active_window_id === "string" ? view.active_window_id : null;
	const seen = new Set<string>();
	const found: SessionBlockDescriptor[] = [];

	for (const win of view.windows) {
		if (!isRecord(win)) {
			continue;
		}
		const windowId =
			typeof win.window_id === "string"
				? win.window_id
				: typeof win.id === "string"
					? win.id
					: null;
		const windowLabel = typeof win.label === "string" ? win.label : "";
		const isActiveWindow = windowId !== null && windowId === activeWindowId;
		if (!Array.isArray(win.layers)) {
			continue;
		}
		for (const layer of win.layers) {
			if (!isRecord(layer) || !Array.isArray(layer.blocks)) {
				continue;
			}
			for (const block of layer.blocks) {
				if (!isRecord(block) || typeof block.block_id !== "string") {
					continue;
				}
				if (seen.has(block.block_id)) {
					continue;
				}
				if (
					typeof block.creator_name === "string" &&
					block.creator_name !== "com.superlogical.terminal"
				) {
					continue;
				}
				seen.add(block.block_id);
				found.push({
					blockId: block.block_id,
					windowId,
					windowLabel,
					blockLabel: typeof block.label === "string" ? block.label : "",
					isActiveWindow,
				});
			}
		}
	}

	found.sort((a, b) => Number(b.isActiveWindow) - Number(a.isActiveWindow));
	return found;
}

async function callRexBlockMethod(
	rexBin: string,
	sessionId: string,
	blockId: string,
	method: string,
): Promise<unknown> {
	const stdout = await runRexCommand(rexBin, [
		"block",
		"call",
		"-s",
		sessionId,
		"-b",
		blockId,
		method,
		"{}",
	]);
	const trimmed = stdout.trim();
	if (!trimmed) {
		return {};
	}
	return JSON.parse(trimmed);
}

export function createLiveRexAdapter(options?: LiveRexAdapterOptions): RexAdapter {
	const rexBin = options?.rexBin ?? "rex";
	const kickstartInitialDelayMs =
		options?.kickstartInitialDelayMs ?? KICKSTART_INITIAL_DELAY_MS;
	const kickstartEnterDelayMs = options?.kickstartEnterDelayMs ?? KICKSTART_ENTER_DELAY_MS;

	return {
		async spawnDetachedAgent(opts: SpawnDetachedAgentOptions): Promise<{ blockId: string }> {
			const response = await callRexApi(rexBin, opts.sessionId, "session.new_block", {
				flavor: "com.superlogical.terminal.shell",
				idempotency_key: opts.nodeId,
				label: opts.label,
				options: {
					cwd: opts.cwd,
					env: {
						REX_GRAPH_NODE_ID: opts.nodeId,
						REX_GRAPH_SESSION: opts.sessionId,
						REX_GRAPH_URL: opts.serverUrl,
					},
					initial_input: `${opts.agent}\r`,
				},
			});
			if (!isRecord(response) || typeof response.block_id !== "string" || !response.block_id) {
				throw new Error("session.new_block did not return a block_id");
			}
			const blockId = response.block_id;
			if (!opts.skipKickstart) {
				const kickstartMessage = `Read ${opts.briefPath} and follow its instructions.`;

				const timer = setTimeout(() => {
					void (async () => {
						try {
							await runRexCommand(rexBin, [
								"send",
								"-s",
								opts.sessionId,
								"-b",
								blockId,
								kickstartMessage,
							]);
							await unrefDelay(kickstartEnterDelayMs);
							await runRexCommand(rexBin, [
								"send-key",
								"-s",
								opts.sessionId,
								"-b",
								blockId,
								"enter",
							]);
						} catch {
							return;
						}
					})();
				}, kickstartInitialDelayMs);
				timer.unref();
			}

			return { blockId };
		},

		async dockBlockBesideGraph(opts: DockBlockBesideGraphOptions): Promise<void> {
			const view = await callRexApi(rexBin, opts.sessionId, "session.view", {});
			const placedIds =
				findGraphWindowPlacedBlocks(view, opts.windowId, opts.graphBlockId) ?? new Set<string>();

			for (const placedId of placedIds) {
				const isManaged =
					opts.managedBlockIds === undefined || opts.managedBlockIds.has(placedId);
				if (placedId !== opts.graphBlockId && placedId !== opts.targetBlockId && isManaged) {
					await callRexApi(rexBin, opts.sessionId, "session.detach_block", {
						block_id: placedId,
					});
				}
			}

			if (!placedIds.has(opts.targetBlockId)) {
				await callRexApi(rexBin, opts.sessionId, "session.move_block", {
					block_id: opts.targetBlockId,
					anchor_block_id: opts.graphBlockId,
					direction: "horizontal",
					side: "before",
					ratio: DOCK_SPLIT_RATIO,
				});
			}

			if (opts.focus) {
				await callRexApi(rexBin, opts.sessionId, "session.focus_block", {
					block_id: opts.targetBlockId,
				});
			}
		},

		async undockGraphWindow(opts: UndockGraphWindowOptions): Promise<void> {
			const view = await callRexApi(rexBin, opts.sessionId, "session.view", {});
			const placedIds = findGraphWindowPlacedBlocks(view, opts.windowId, opts.graphBlockId);
			if (!placedIds) {
				return;
			}
			for (const placedId of placedIds) {
				const isManaged =
					opts.managedBlockIds === undefined || opts.managedBlockIds.has(placedId);
				if (placedId !== opts.graphBlockId && isManaged) {
					await callRexApi(rexBin, opts.sessionId, "session.detach_block", {
						block_id: placedId,
					});
				}
			}
		},

		async closeBlock(sessionId: string, blockId: string): Promise<void> {
			try {
				await callRexApi(rexBin, sessionId, "block.close", { block_id: blockId });
			} catch (error) {
				if (isNotFoundError(error)) {
					return;
				}
				throw error;
			}
		},

		async focusBlock(sessionId: string, blockId: string): Promise<void> {
			await callRexApi(rexBin, sessionId, "session.focus_block", {
				block_id: blockId,
			});
		},

		async sendTextToBlock(sessionId: string, blockId: string, text: string): Promise<void> {
			const normalized = text.replace(/\r?\n+/g, " ").trim();
			if (!normalized) {
				return;
			}
			await runRexCommand(rexBin, ["send", "-s", sessionId, "-b", blockId, normalized]);
			await unrefDelay(kickstartEnterDelayMs);
			await runRexCommand(rexBin, ["send-key", "-s", sessionId, "-b", blockId, "enter"]);
		},

		async captureBlockOutput(
			sessionId: string,
			blockId: string,
			maxLines = 80,
		): Promise<string> {
			const stdout = await runRexCommand(rexBin, [
				"capture",
				"-s",
				sessionId,
				"-b",
				blockId,
				"--trim",
			]);
			const lines = stdout.replace(/\r\n/g, "\n").split("\n");
			const limit = Math.max(1, Math.min(500, Math.floor(maxLines)));
			return lines.slice(-limit).join("\n").trimEnd();
		},

		async listSessionAgents(
			sessionId: string,
			excludeBlockIds?: ReadonlySet<string>,
		): Promise<readonly DiscoveredRexAgent[]> {
			let view: unknown;
			try {
				view = await callRexApi(rexBin, sessionId, "session.view", {});
			} catch {
				return [];
			}
			const candidates = collectSessionTerminalBlocks(view).filter(
				(block) =>
					!excludeBlockIds?.has(block.blockId) && block.blockLabel.toLowerCase() !== "graph",
			);
			const results = await Promise.all(
				candidates.map(async (block): Promise<DiscoveredRexAgent | null> => {
					let procPayload: unknown;
					try {
						procPayload = await callRexBlockMethod(rexBin, sessionId, block.blockId, "process");
					} catch {
						return null;
					}
					const detected = detectAgentFromProcessPayload(procPayload);
					if (!detected) {
						return null;
					}
					let terminalTitle = "";
					try {
						const titlePayload = await callRexBlockMethod(
							rexBin,
							sessionId,
							block.blockId,
							"title",
						);
						if (isRecord(titlePayload) && typeof titlePayload.title === "string") {
							terminalTitle = titlePayload.title;
						}
					} catch {
						terminalTitle = "";
					}
					return {
						blockId: block.blockId,
						windowId: block.windowId,
						windowLabel: block.windowLabel,
						blockLabel: block.blockLabel,
						agent: detected.agent,
						title: formatDiscoveredAgentTitle({
							agent: detected.agent,
							terminalTitle,
							blockLabel: block.blockLabel,
							windowLabel: block.windowLabel,
							cwd: detected.cwd,
						}),
						cwd: detected.cwd,
					};
				}),
			);
			return results.filter((entry): entry is DiscoveredRexAgent => entry !== null);
		},

		async listSessionBlockIds(sessionId: string): Promise<Set<string>> {
			const stdout = await runRexCommand(rexBin, ["block", "ls", "-s", sessionId, "--json"]);
			const trimmed = stdout.trim();
			if (!trimmed) {
				return new Set();
			}
			const parsed: unknown = JSON.parse(trimmed);
			const entries = Array.isArray(parsed)
				? parsed
				: isRecord(parsed) && Array.isArray(parsed.blocks)
					? parsed.blocks
					: [];
			const ids = new Set<string>();
			for (const entry of entries) {
				if (isRecord(entry) && typeof entry.block_id === "string") {
					ids.add(entry.block_id);
				}
			}
			return ids;
		},

		subscribeSessionEvents(
			sessionId: string,
			onEvent: (ev: RexSessionEvent) => void,
		): RexEventSubscription {
			const child = spawn(rexBin, ["events", "-s", sessionId, "--json"], {
				env: buildRexEnv(),
				stdio: ["ignore", "pipe", "ignore"],
			});
			let closed = false;
			let buffer = "";

			child.on("error", () => {
				closed = true;
			});

			child.stdout?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => {
				if (closed) {
					return;
				}
				buffer += chunk;
				let newlineIndex = buffer.indexOf("\n");
				while (newlineIndex !== -1) {
					const rawLine = buffer.slice(0, newlineIndex).trim();
					buffer = buffer.slice(newlineIndex + 1);
					if (rawLine.length > 0) {
						const event = parseSessionEventLine(rawLine);
						if (event) {
							onEvent(event);
						}
					}
					newlineIndex = buffer.indexOf("\n");
				}
			});

			return {
				close(): void {
					if (closed) {
						return;
					}
					closed = true;
					child.stdout?.removeAllListeners();
					if (!child.killed) {
						child.kill();
					}
				},
			};
		},
	};
}
