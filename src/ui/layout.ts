import * as dagre from "@dagrejs/dagre";
import {
	isAgentKind,
	isNodeStatus,
	isThreadMode,
	type DerivedNodeView,
	type GraphState,
	type GraphViewBinding,
	type NodePosition,
	type ThreadNode,
} from "../types.js";

export const CARD_WIDTH = 264;
export const CARD_HEIGHT = 108;
export const DAGRE_NODESEP = 48;
export const DAGRE_RANKSEP = 84;

export const STATUS_FILTERS = ["all", "needs_you", "active", "waiting", "done"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export interface UrlContext {
	readonly session: string;
	readonly windowId: string | undefined;
	readonly graphBlockId: string | undefined;
}

export function readUrlContext(search: string): UrlContext {
	const params = new URLSearchParams(search);
	const rawSession = params.get("session")?.trim();
	const rawWindow = params.get("window")?.trim();
	const rawBlock = params.get("block")?.trim();
	return {
		session: rawSession && rawSession.length > 0 ? rawSession : "default",
		windowId: rawWindow && rawWindow.length > 0 ? rawWindow : undefined,
		graphBlockId: rawBlock && rawBlock.length > 0 ? rawBlock : undefined,
	};
}

export function computeDagrePositions(nodes: readonly ThreadNode[]): Map<string, NodePosition> {
	const g = new dagre.graphlib.Graph();
	g.setDefaultEdgeLabel(() => ({}));
	g.setGraph({
		rankdir: "TB",
		nodesep: DAGRE_NODESEP,
		ranksep: DAGRE_RANKSEP,
		marginx: 40,
		marginy: 40,
	});

	const validIds = new Set(nodes.map((node) => node.id));
	for (const node of nodes) {
		g.setNode(node.id, { width: CARD_WIDTH, height: CARD_HEIGHT });
	}
	for (const node of nodes) {
		for (const depId of node.dependsOn) {
			if (validIds.has(depId)) {
				g.setEdge(depId, node.id);
			}
		}
	}

	dagre.layout(g);

	const positions = new Map<string, NodePosition>();
	for (const node of nodes) {
		const layoutNode = g.node(node.id);
		if (
			layoutNode &&
			typeof layoutNode.x === "number" &&
			Number.isFinite(layoutNode.x) &&
			typeof layoutNode.y === "number" &&
			Number.isFinite(layoutNode.y)
		) {
			positions.set(node.id, {
				x: Math.round(layoutNode.x - CARD_WIDTH / 2),
				y: Math.round(layoutNode.y - CARD_HEIGHT / 2),
			});
		} else {
			positions.set(node.id, { x: 0, y: 0 });
		}
	}
	return positions;
}

export function resolveNodePositions(
	nodes: readonly ThreadNode[],
	overrides: ReadonlyMap<string, NodePosition>,
): Map<string, NodePosition> {
	const needsAuto = nodes.some((node) => !overrides.has(node.id) && node.position === undefined);
	const dagrePositions = needsAuto ? computeDagrePositions(nodes) : new Map<string, NodePosition>();
	const resolved = new Map<string, NodePosition>();
	for (const node of nodes) {
		const override = overrides.get(node.id);
		if (override) {
			resolved.set(node.id, override);
			continue;
		}
		if (node.position) {
			resolved.set(node.id, node.position);
			continue;
		}
		resolved.set(node.id, dagrePositions.get(node.id) ?? { x: 0, y: 0 });
	}
	return resolved;
}

export function listRootNodes(nodes: readonly ThreadNode[]): ThreadNode[] {
	const validIds = new Set(nodes.map((node) => node.id));
	return nodes
		.filter((node) => node.dependsOn.every((depId) => !validIds.has(depId)))
		.sort((a, b) => a.createdAt - b.createdAt || a.title.localeCompare(b.title));
}

export function matchesRootFilter(
	view: DerivedNodeView | undefined,
	rootFilter: string,
): boolean {
	if (rootFilter === "all") {
		return true;
	}
	return view ? view.rootIds.includes(rootFilter) : false;
}

export function matchesStatusFilter(node: ThreadNode, filter: StatusFilter): boolean {
	switch (filter) {
		case "all":
			return true;
		case "needs_you":
			return node.status === "needs_you";
		case "active":
			return node.status === "running";
		case "waiting":
			return node.status === "draft";
		case "done":
			return node.status === "done";
		default: {
			const _exhaustive: never = filter;
			return _exhaustive;
		}
	}
}

export function computeFilterCounts(
	nodes: readonly ThreadNode[],
): Record<StatusFilter, number> {
	const counts: Record<StatusFilter, number> = {
		all: nodes.length,
		needs_you: 0,
		active: 0,
		waiting: 0,
		done: 0,
	};
	for (const node of nodes) {
		switch (node.status) {
			case "needs_you":
				counts.needs_you += 1;
				break;
			case "running":
				counts.active += 1;
				break;
			case "draft":
				counts.waiting += 1;
				break;
			case "done":
				counts.done += 1;
				break;
			default: {
				const _exhaustive: never = node.status;
				return _exhaustive;
			}
		}
	}
	return counts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNodePosition(value: unknown): NodePosition | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const { x, y } = value;
	if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
		return { x, y };
	}
	return undefined;
}

export function parseThreadNode(value: unknown): ThreadNode | null {
	if (!isRecord(value)) {
		return null;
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
		(worktreeBranch !== null && typeof worktreeBranch !== "string") ||
		typeof autoStart !== "boolean" ||
		!Array.isArray(dependsOn) ||
		!dependsOn.every((item): item is string => typeof item === "string") ||
		!isNodeStatus(status) ||
		(blockId !== null && typeof blockId !== "string") ||
		typeof note !== "string" ||
		typeof createdAt !== "number" ||
		typeof updatedAt !== "number"
	) {
		return null;
	}

	const parsedPos = parseNodePosition(position);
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
		...(parsedPos ? { position: parsedPos } : {}),
	};
}

function parseGraphViewBinding(value: unknown): GraphViewBinding | null {
	if (!isRecord(value)) {
		return null;
	}
	const { windowId, graphBlockId, dockedNodeId } = value;
	if (
		(windowId !== null && typeof windowId !== "string") ||
		(graphBlockId !== null && typeof graphBlockId !== "string") ||
		(dockedNodeId !== null && typeof dockedNodeId !== "string")
	) {
		return null;
	}
	return { windowId, graphBlockId, dockedNodeId };
}

export function parseGraphState(value: unknown): GraphState | null {
	if (!isRecord(value)) {
		return null;
	}
	const candidate = isRecord(value.graph) ? value.graph : value;
	const { sessionId, defaultCwd, nodes, view } = candidate;
	if (typeof sessionId !== "string" || typeof defaultCwd !== "string" || !Array.isArray(nodes)) {
		return null;
	}
	const parsedView = parseGraphViewBinding(view);
	if (!parsedView) {
		return null;
	}
	const parsedNodes: ThreadNode[] = [];
	for (const rawNode of nodes) {
		const parsedNode = parseThreadNode(rawNode);
		if (!parsedNode) {
			return null;
		}
		parsedNodes.push(parsedNode);
	}
	return {
		sessionId,
		defaultCwd,
		nodes: parsedNodes,
		view: parsedView,
	};
}

export function parseMutationNodeId(value: unknown): string | null {
	if (!isRecord(value)) {
		return null;
	}
	if (isRecord(value.node) && typeof value.node.id === "string") {
		return value.node.id;
	}
	return null;
}

export function parseApiError(value: unknown, fallback: string): string {
	if (isRecord(value)) {
		if (typeof value.error === "string" && value.error.trim().length > 0) {
			return value.error;
		}
		if (typeof value.message === "string" && value.message.trim().length > 0) {
			return value.message;
		}
	}
	return fallback;
}
