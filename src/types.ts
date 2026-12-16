export const DEFAULT_PORT = 7780;

export const AGENT_KINDS = ["claude", "codex", "agy", "pi", "opencode"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const THREAD_MODES = ["orchestrate", "discuss", "build"] as const;
export type ThreadMode = (typeof THREAD_MODES)[number];

export const NODE_STATUSES = ["draft", "running", "needs_you", "done"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export interface NodePosition {
	readonly x: number;
	readonly y: number;
}

export interface ThreadNode {
	readonly id: string;
	readonly title: string;
	readonly agent: AgentKind;
	readonly mode: ThreadMode;
	readonly prompt: string;
	readonly cwd: string;
	readonly worktree: boolean;
	readonly worktreeBranch: string | null;
	readonly autoStart: boolean;
	readonly dependsOn: readonly string[];
	readonly status: NodeStatus;
	readonly blockId: string | null;
	readonly external?: boolean;
	readonly note: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly position?: NodePosition;
}

export interface GraphViewBinding {
	readonly windowId: string | null;
	readonly graphBlockId: string | null;
	readonly dockedNodeId: string | null;
}

export interface GraphState {
	readonly sessionId: string;
	readonly defaultCwd: string;
	readonly nodes: readonly ThreadNode[];
	readonly view: GraphViewBinding;
}

export interface CreateNodeInput {
	readonly title: string;
	readonly agent?: AgentKind;
	readonly mode?: ThreadMode;
	readonly prompt?: string;
	readonly cwd?: string;
	readonly worktree?: boolean;
	readonly autoStart?: boolean;
	readonly startNow?: boolean;
	readonly dependsOn?: readonly string[];
	readonly position?: NodePosition;
}

export interface UpdateNodeInput {
	readonly title?: string;
	readonly agent?: AgentKind;
	readonly mode?: ThreadMode;
	readonly prompt?: string;
	readonly cwd?: string;
	readonly worktree?: boolean;
	readonly autoStart?: boolean;
	readonly dependsOn?: readonly string[];
	readonly position?: NodePosition | null;
	readonly note?: string;
}

export interface MarkDoneInput {
	readonly note?: string;
}

export interface DockInput {
	readonly nodeId: string | null;
	readonly focus?: boolean;
	readonly windowId?: string;
	readonly graphBlockId?: string;
}

export interface RegisterViewInput {
	readonly windowId: string;
	readonly graphBlockId: string;
}

export interface HealthResponse {
	readonly ok: true;
	readonly pid: number;
}

export interface NodeMutationResponse {
	readonly node: ThreadNode;
	readonly graph: GraphState;
}

export interface MarkDoneResponse {
	readonly node: ThreadNode;
	readonly startedIds: readonly string[];
	readonly notifiedParentIds?: readonly string[];
	readonly graph: GraphState;
}

export interface SendMessageInput {
	readonly message: string;
	readonly fromNodeId?: string;
}

export interface SendMessageResponse {
	readonly delivered: boolean;
	readonly targetNodeIds: readonly string[];
	readonly graph: GraphState;
}

export interface ReadThreadOutputResponse {
	readonly nodeId: string;
	readonly blockId: string;
	readonly output: string;
}

export interface GraphResponse {
	readonly graph: GraphState;
}

export type UiStatusFilter = "all" | "needs_you" | "active" | "waiting" | "done";

export type UiPanelSummary =
	| { readonly kind: "closed" }
	| { readonly kind: "inspect"; readonly nodeId: string }
	| { readonly kind: "compose"; readonly dependsOn: readonly string[] };

export interface UiClientState {
	readonly rootFilter: string;
	readonly statusFilter: UiStatusFilter;
	readonly panel: UiPanelSummary;
	readonly selectedEdgeIds: readonly string[];
	readonly devMode: boolean;
	readonly updatedAt: number;
}

export const APP_COMMAND_ACTIONS = [
	"set_root_filter",
	"set_status_filter",
	"select_node",
	"open_composer",
	"close_panel",
	"auto_layout",
	"fit_view",
	"eval_js",
] as const;
export type AppCommandAction = (typeof APP_COMMAND_ACTIONS)[number];

export interface AppCommandRequest {
	readonly requestId: string;
	readonly action: AppCommandAction;
	readonly payload?: Record<string, unknown>;
	readonly code?: string;
}

export interface AppCommandResult {
	readonly requestId: string;
	readonly ok: boolean;
	readonly result?: unknown;
	readonly error?: string;
}

export interface DevChatMessage {
	readonly role: "user" | "assistant";
	readonly content: string;
}

export interface DevChatToolTrace {
	readonly name: string;
	readonly args: Record<string, unknown>;
	readonly result: unknown;
	readonly isError?: boolean;
}

export interface DevChatImage {
	readonly name: string;
	readonly mimeType: string;
	readonly dataUrl: string;
}

export interface DevChatAttachment {
	readonly name: string;
	readonly mimeType: string;
	readonly url: string;
}

export type DevChatEntry =
	| {
			readonly id: number;
			readonly role: "user";
			readonly content: string;
			readonly images: readonly DevChatAttachment[];
			readonly createdAt: number;
	  }
	| {
			readonly id: number;
			readonly role: "assistant";
			readonly content: string;
			readonly toolCalls: readonly DevChatToolTrace[];
			readonly createdAt: number;
	  };

export interface DevChatRunState {
	readonly running: boolean;
	readonly phase: DevChatActivityPhase;
	readonly label: string;
	readonly startedAt: number | null;
	readonly streamingText: string;
	readonly streamingTools: readonly DevChatToolTrace[];
}

export interface DevChatState {
	readonly entries: readonly DevChatEntry[];
	readonly opencodeSessionId: string | null;
	readonly model: string | null;
	readonly provider: string | null;
	readonly error: string | null;
	readonly run: DevChatRunState;
}

export interface UiBundleVersion {
	readonly jsSrc: string | null;
	readonly cssHref: string | null;
}

export interface DevChatRequest {
	readonly messages: readonly DevChatMessage[];
	readonly uiState?: UiClientState;
	readonly model?: string;
	readonly opencodeSessionId?: string;
	readonly images?: readonly DevChatImage[];
}

export interface DevChatResponse {
	readonly reply: string;
	readonly provider: string;
	readonly model?: string;
	readonly opencodeSessionId?: string;
	readonly toolCalls: readonly DevChatToolTrace[];
	readonly graph: GraphState;
}

export interface DevModelsResponse {
	readonly models: readonly string[];
	readonly defaultModel: string;
}

export type DevChatActivityPhase = "starting" | "thinking" | "working" | "tool" | "generating";

export type DevChatStreamEvent =
	| { readonly kind: "status"; readonly phase: DevChatActivityPhase; readonly label: string }
	| { readonly kind: "text"; readonly delta: string }
	| { readonly kind: "tool"; readonly trace: DevChatToolTrace }
	| { readonly kind: "done"; readonly response: DevChatResponse }
	| { readonly kind: "error"; readonly message: string };

export function isAppCommandAction(value: unknown): value is AppCommandAction {
	return (
		typeof value === "string" &&
		(APP_COMMAND_ACTIONS as readonly string[]).includes(value)
	);
}

export type CardHeaderKind = "HEAD" | "THREAD" | "DRAFT";
export type PillTone = "muted" | "blue" | "purple" | "amber" | "green";
export type EdgeTone = "done" | "needs_you" | "active" | "pending";

export interface DerivedNodeView {
	readonly headerKind: CardHeaderKind;
	readonly pillLabel: string;
	readonly pillTone: PillTone;
	readonly doneDeps: number;
	readonly totalDeps: number;
	readonly depsReady: boolean;
	readonly unblocksCount: number;
	readonly rootIds: readonly string[];
}

export function isAgentKind(value: unknown): value is AgentKind {
	return typeof value === "string" && (AGENT_KINDS as readonly string[]).includes(value);
}

export function isThreadMode(value: unknown): value is ThreadMode {
	return typeof value === "string" && (THREAD_MODES as readonly string[]).includes(value);
}

export function isNodeStatus(value: unknown): value is NodeStatus {
	return typeof value === "string" && (NODE_STATUSES as readonly string[]).includes(value);
}

export function wouldCreateCycle(
	nodes: readonly ThreadNode[],
	fromId: string,
	toId: string,
): boolean {
	if (fromId === toId) {
		return true;
	}
	const childrenByParent = new Map<string, string[]>();
	for (const node of nodes) {
		for (const depId of node.dependsOn) {
			const list = childrenByParent.get(depId);
			if (list) {
				list.push(node.id);
			} else {
				childrenByParent.set(depId, [node.id]);
			}
		}
	}
	const visited = new Set<string>();
	const stack = [toId];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || visited.has(current)) {
			continue;
		}
		if (current === fromId) {
			return true;
		}
		visited.add(current);
		const children = childrenByParent.get(current);
		if (children) {
			for (const childId of children) {
				stack.push(childId);
			}
		}
	}
	return false;
}

export function findReadyAutoStartIds(nodes: readonly ThreadNode[]): string[] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const ready: string[] = [];
	for (const node of nodes) {
		if (node.status !== "draft" || !node.autoStart || node.blockId !== null) {
			continue;
		}
		const allDone = node.dependsOn.every((depId) => byId.get(depId)?.status === "done");
		if (allDone) {
			ready.push(node.id);
		}
	}
	return ready;
}

export function deriveEdgeTone(source: ThreadNode, target: ThreadNode): EdgeTone {
	switch (target.status) {
		case "needs_you":
			return "needs_you";
		case "done":
			return "done";
		case "running":
			return "active";
		case "draft":
			return source.status === "done" ? "done" : "pending";
		default: {
			const _exhaustive: never = target.status;
			return _exhaustive;
		}
	}
}

export function deriveGraphViews(nodes: readonly ThreadNode[]): Map<string, DerivedNodeView> {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const childrenByParent = new Map<string, string[]>();
	for (const node of nodes) {
		for (const depId of node.dependsOn) {
			if (!byId.has(depId)) {
				continue;
			}
			const list = childrenByParent.get(depId);
			if (list) {
				list.push(node.id);
			} else {
				childrenByParent.set(depId, [node.id]);
			}
		}
	}

	const computeRoots = (startId: string): string[] => {
		const roots = new Set<string>();
		const visited = new Set<string>();
		const stack = [startId];
		while (stack.length > 0) {
			const currentId = stack.pop();
			if (!currentId || visited.has(currentId)) {
				continue;
			}
			visited.add(currentId);
			const current = byId.get(currentId);
			if (!current) {
				continue;
			}
			const validDeps = current.dependsOn.filter((depId) => byId.has(depId));
			if (validDeps.length === 0) {
				roots.add(current.id);
			} else {
				for (const depId of validDeps) {
					stack.push(depId);
				}
			}
		}
		return [...roots].sort();
	};

	const countDownstreamUnfinished = (startId: string): number => {
		const visited = new Set<string>();
		const stack = [...(childrenByParent.get(startId) ?? [])];
		let count = 0;
		while (stack.length > 0) {
			const currentId = stack.pop();
			if (!currentId || visited.has(currentId)) {
				continue;
			}
			visited.add(currentId);
			const current = byId.get(currentId);
			if (!current) {
				continue;
			}
			if (current.status !== "done") {
				count += 1;
			}
			for (const childId of childrenByParent.get(currentId) ?? []) {
				stack.push(childId);
			}
		}
		return count;
	};

	const result = new Map<string, DerivedNodeView>();
	for (const node of nodes) {
		const validDeps = node.dependsOn.filter((depId) => byId.has(depId));
		const totalDeps = validDeps.length;
		const doneDeps = validDeps.filter((depId) => byId.get(depId)?.status === "done").length;
		const depsReady = doneDeps === totalDeps;
		const headerKind: CardHeaderKind =
			node.status === "draft" ? "DRAFT" : totalDeps === 0 ? "HEAD" : "THREAD";

		let pillLabel: string;
		let pillTone: PillTone;
		switch (node.status) {
			case "draft":
				pillTone = "muted";
				pillLabel = depsReady ? "Draft" : `Waiting ${doneDeps}/${totalDeps}`;
				break;
			case "running":
				if (node.mode === "orchestrate") {
					pillTone = "purple";
					pillLabel = "Orchestrating";
				} else if (node.mode === "build") {
					pillTone = "blue";
					pillLabel = "Building";
				} else {
					pillTone = "blue";
					pillLabel = "Discussing";
				}
				break;
			case "needs_you":
				pillTone = "amber";
				pillLabel = "Needs you";
				break;
			case "done":
				pillTone = "green";
				pillLabel = "Done";
				break;
			default: {
				const _exhaustive: never = node.status;
				pillLabel = _exhaustive;
				pillTone = "muted";
			}
		}

		result.set(node.id, {
			headerKind,
			pillLabel,
			pillTone,
			doneDeps,
			totalDeps,
			depsReady,
			unblocksCount: countDownstreamUnfinished(node.id),
			rootIds: computeRoots(node.id),
		});
	}
	return result;
}
