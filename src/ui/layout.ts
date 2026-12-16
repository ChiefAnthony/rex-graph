import * as dagre from "@dagrejs/dagre";
import {
	isAgentKind,
	isNodeStatus,
	isThreadMode,
	wouldCreateCycle,
	type DerivedNodeView,
	type GraphState,
	type GraphViewBinding,
	type NodePosition,
	type ThreadNode,
} from "../types.js";

export const CARD_WIDTH = 224;
export const CARD_HEIGHT = 96;
export const DAGRE_NODESEP = 28;
export const DAGRE_RANKSEP = 56;

export const STATUS_FILTERS = ["all", "needs_you", "active", "waiting", "done"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export type UiLayoutMode = "wide" | "compact" | "tight";

export interface ViewportLayoutMetrics {
	readonly uiScale: number;
	readonly effectiveWidth: number;
	readonly effectiveHeight: number;
	readonly layoutMode: UiLayoutMode;
	readonly fitMaxZoom: number;
}

export function computeViewportLayoutMetrics(
	width: number,
	height: number,
	devicePixelRatio: number,
): ViewportLayoutMetrics {
	const safeWidth = Number.isFinite(width) && width > 0 ? width : 1024;
	const safeHeight = Number.isFinite(height) && height > 0 ? height : 768;
	const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;

	const dprScale = safeDpr > 2.2 ? 2 / safeDpr : 1;
	const normWidth = safeWidth / dprScale;
	const normHeight = safeHeight / dprScale;
	const paneScale =
		normWidth < 760 || normHeight < 520
			? Math.min(
					normWidth < 760 ? Math.max(0.82, normWidth / 760) : 1,
					normHeight < 520 ? Math.max(0.84, normHeight / 520) : 1,
				)
			: 1;

	const uiScale = Math.max(0.28, Math.min(1, Number((dprScale * paneScale).toFixed(3))));
	const effectiveWidth = safeWidth / uiScale;
	const effectiveHeight = safeHeight / uiScale;
	const layoutMode: UiLayoutMode =
		effectiveWidth < 520 || effectiveHeight < 400
			? "tight"
			: effectiveWidth < 820 || effectiveHeight < 540
				? "compact"
				: "wide";
	const fitMaxZoom = Math.max(0.22, Math.min(1.05, Number((uiScale * 1.05).toFixed(3))));

	return {
		uiScale,
		effectiveWidth,
		effectiveHeight,
		layoutMode,
		fitMaxZoom,
	};
}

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

	const orderedNodes = [...nodes].sort((a, b) => {
		const ax = a.position?.x;
		const bx = b.position?.x;
		if (ax !== undefined && bx !== undefined && ax !== bx) {
			return ax - bx;
		}
		if (ax !== undefined && bx === undefined) {
			return -1;
		}
		if (ax === undefined && bx !== undefined) {
			return 1;
		}
		return a.createdAt - b.createdAt || a.title.localeCompare(b.title);
	});

	const validIds = new Set(orderedNodes.map((node) => node.id));
	for (const node of orderedNodes) {
		g.setNode(node.id, { width: CARD_WIDTH, height: CARD_HEIGHT });
	}
	for (const node of orderedNodes) {
		for (const depId of node.dependsOn) {
			if (validIds.has(depId)) {
				g.setEdge(depId, node.id);
			}
		}
	}

	dagre.layout(g);

	const positions = new Map<string, NodePosition>();
	for (const node of orderedNodes) {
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

export interface DropTargetMatch {
	readonly nodeId: string;
	readonly valid: boolean;
}

const DROP_HIT_PADDING = 10;

export function findDropTargetNode(
	draggedId: string,
	draggedPos: NodePosition,
	visibleNodes: readonly ThreadNode[],
	allNodes: readonly ThreadNode[],
	positions: ReadonlyMap<string, NodePosition>,
): DropTargetMatch | null {
	const dragCenterX = draggedPos.x + CARD_WIDTH / 2;
	const dragCenterY = draggedPos.y + CARD_HEIGHT / 2;
	let bestId: string | null = null;
	let bestDistSq = Number.POSITIVE_INFINITY;

	for (const candidate of visibleNodes) {
		if (candidate.id === draggedId) {
			continue;
		}
		const pos = positions.get(candidate.id) ?? candidate.position;
		if (!pos) {
			continue;
		}
		const withinX =
			dragCenterX >= pos.x - DROP_HIT_PADDING &&
			dragCenterX <= pos.x + CARD_WIDTH + DROP_HIT_PADDING;
		const withinY =
			dragCenterY >= pos.y - DROP_HIT_PADDING &&
			dragCenterY <= pos.y + CARD_HEIGHT + DROP_HIT_PADDING;
		if (!withinX || !withinY) {
			continue;
		}
		const centerX = pos.x + CARD_WIDTH / 2;
		const centerY = pos.y + CARD_HEIGHT / 2;
		const dx = dragCenterX - centerX;
		const dy = dragCenterY - centerY;
		const distSq = dx * dx + dy * dy;
		if (distSq < bestDistSq) {
			bestDistSq = distSq;
			bestId = candidate.id;
		}
	}

	if (!bestId) {
		return null;
	}
	return {
		nodeId: bestId,
		valid: !wouldCreateCycle(allNodes, bestId, draggedId),
	};
}

export function resolveNodePositions(
	nodes: readonly ThreadNode[],
	overrides: ReadonlyMap<string, NodePosition>,
): Map<string, NodePosition> {
	const fixedPositions = new Map<string, NodePosition>();
	for (const node of nodes) {
		const override = overrides.get(node.id);
		if (override) {
			fixedPositions.set(node.id, override);
		} else if (node.position) {
			fixedPositions.set(node.id, node.position);
		}
	}
	const needsAuto = nodes.some((node) => !fixedPositions.has(node.id));
	if (!needsAuto) {
		return new Map(fixedPositions);
	}

	const dagrePositions = computeDagrePositions(nodes);
	const neighbors = new Map<string, string[]>();
	for (const node of nodes) {
		neighbors.set(node.id, []);
	}
	for (const node of nodes) {
		for (const depId of node.dependsOn) {
			if (!neighbors.has(depId)) {
				continue;
			}
			neighbors.get(node.id)?.push(depId);
			neighbors.get(depId)?.push(node.id);
		}
	}

	const offsets = new Map<string, NodePosition>();
	const visited = new Set<string>();
	for (const start of nodes) {
		if (visited.has(start.id)) {
			continue;
		}
		const component: string[] = [];
		const stack = [start.id];
		visited.add(start.id);
		while (stack.length > 0) {
			const currentId = stack.pop();
			if (!currentId) {
				continue;
			}
			component.push(currentId);
			for (const neighborId of neighbors.get(currentId) ?? []) {
				if (!visited.has(neighborId)) {
					visited.add(neighborId);
					stack.push(neighborId);
				}
			}
		}

		let sumDx = 0;
		let sumDy = 0;
		let anchorCount = 0;
		for (const id of component) {
			const fixed = fixedPositions.get(id);
			const auto = dagrePositions.get(id);
			if (!fixed || !auto) {
				continue;
			}
			sumDx += fixed.x - auto.x;
			sumDy += fixed.y - auto.y;
			anchorCount += 1;
		}
		const offset: NodePosition =
			anchorCount > 0
				? { x: Math.round(sumDx / anchorCount), y: Math.round(sumDy / anchorCount) }
				: { x: 0, y: 0 };
		for (const id of component) {
			offsets.set(id, offset);
		}
	}

	const resolved = new Map<string, NodePosition>();
	for (const node of nodes) {
		const fixed = fixedPositions.get(node.id);
		if (fixed) {
			resolved.set(node.id, fixed);
			continue;
		}
		const auto = dagrePositions.get(node.id) ?? { x: 0, y: 0 };
		const offset = offsets.get(node.id) ?? { x: 0, y: 0 };
		resolved.set(node.id, { x: auto.x + offset.x, y: auto.y + offset.y });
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
		...(value.external === true ? { external: true } : {}),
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
