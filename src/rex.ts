import { execFile, spawn } from "node:child_process";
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
const DOCK_SPLIT_RATIO = 0.56;

export interface SpawnDetachedAgentOptions {
	readonly sessionId: string;
	readonly nodeId: string;
	readonly label: string;
	readonly cwd: string;
	readonly agent: AgentKind;
	readonly briefPath: string;
	readonly serverUrl: string;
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

export interface RexAdapter {
	spawnDetachedAgent(opts: SpawnDetachedAgentOptions): Promise<{ blockId: string }>;
	dockBlockBesideGraph(opts: DockBlockBesideGraphOptions): Promise<void>;
	undockGraphWindow(opts: UndockGraphWindowOptions): Promise<void>;
	closeBlock(sessionId: string, blockId: string): Promise<void>;
	listSessionBlockIds(sessionId: string): Promise<Set<string>>;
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
					side: "after",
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
