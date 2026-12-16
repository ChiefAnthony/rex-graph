/// <reference types="vite/client" />
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type FormEvent,
	type MouseEvent as ReactMouseEvent,
} from "react";
import {
	Background,
	BackgroundVariant,
	Controls,
	EdgeLabelRenderer,
	Handle,
	Position,
	ReactFlow,
	ReactFlowProvider,
	getBezierPath,
	useReactFlow,
	type Connection,
	type Edge,
	type EdgeChange,
	type EdgeProps,
	type EdgeTypes,
	type Node,
	type NodeChange,
	type NodeProps,
	type NodeTypes,
} from "@xyflow/react";
import {
	AGENT_KINDS,
	THREAD_MODES,
	deriveEdgeTone,
	deriveGraphViews,
	isAgentKind,
	isAppCommandAction,
	isThreadMode,
	type AgentKind,
	type AppCommandRequest,
	type AppCommandResult,
	type CreateNodeInput,
	type DerivedNodeView,
	type DevChatState,
	type DockInput,
	type EdgeTone,
	type GraphState,
	type MarkDoneInput,
	type NodePosition,
	type RegisterViewInput,
	type ThreadMode,
	type ThreadNode,
	type UiBundleVersion,
	type UiClientState,
	type UiPanelSummary,
	type UiStatusFilter,
	type UpdateNodeInput,
} from "../types.js";
import { DevChatPanel, INITIAL_DEV_CHAT_STATE, parseDevChatState } from "./DevChatPanel.js";
import {
	CARD_HEIGHT,
	CARD_WIDTH,
	computeDagrePositions,
	computeFilterCounts,
	computeViewportLayoutMetrics,
	findDropTargetNode,
	listRootNodes,
	matchesRootFilter,
	matchesStatusFilter,
	parseApiError,
	parseGraphState,
	parseMutationNodeId,
	readUrlContext,
	resolveNodePositions,
	type DropTargetMatch,
	type StatusFilter,
	type ViewportLayoutMetrics,
} from "./layout.js";

type ThreadFlowNodeData = {
	readonly node: ThreadNode;
	readonly view: DerivedNodeView;
	readonly isDocked: boolean;
	readonly dropState: "reparent" | "add" | "invalid" | null;
	readonly onQuickStart: (nodeId: string) => void;
	readonly onQuickDone: (nodeId: string) => void;
	readonly onQuickReopen: (nodeId: string) => void;
	readonly onQuickEdit: (nodeId: string) => void;
	readonly onQuickAddChild: (nodeId: string) => void;
};

type ThreadFlowNode = Node<ThreadFlowNodeData, "threadCard">;

type DependencyEdgeData = {
	readonly tone: EdgeTone;
	readonly onRemoveEdge: (sourceId: string, targetId: string) => void;
};

type DependencyFlowEdge = Edge<DependencyEdgeData, "dependency">;

interface ToastState {
	readonly id: number;
	readonly message: string;
	readonly tone: "error" | "info";
}

interface AppCommandRuntime {
	readonly graph: GraphState;
	readonly derivedViews: ReadonlyMap<string, DerivedNodeView>;
	readonly uiState: UiClientState;
	readonly handleAutoLayout: () => Promise<void>;
	readonly fitView: (options?: {
		padding?: number;
		maxZoom?: number;
		duration?: number;
	}) => Promise<boolean>;
	readonly dockNode: (nodeId: string | null, focus: boolean) => Promise<void>;
	readonly requestJson: (
		path: string,
		init: RequestInit,
		fallbackError: string,
	) => Promise<{ ok: boolean; raw: unknown }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseUiBundleVersion(value: unknown): UiBundleVersion | null {
	if (!isRecord(value)) {
		return null;
	}
	const jsSrc = typeof value.jsSrc === "string" && value.jsSrc.length > 0 ? value.jsSrc : null;
	const cssHref =
		typeof value.cssHref === "string" && value.cssHref.length > 0 ? value.cssHref : null;
	return { jsSrc, cssHref };
}

function readDocumentBundleVersion(): UiBundleVersion {
	const scriptEl = document.querySelector<HTMLScriptElement>(
		'script[type="module"][src^="/assets/"]',
	);
	const linkEl = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href^="/assets/"]');
	return {
		jsSrc: scriptEl?.getAttribute("src") ?? null,
		cssHref: linkEl?.getAttribute("href") ?? null,
	};
}

function hotSwapStylesheet(nextHref: string): void {
	const existing = Array.from(
		document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="/assets/"]'),
	);
	if (existing.some((link) => link.getAttribute("href") === nextHref)) {
		return;
	}
	const fresh = document.createElement("link");
	fresh.rel = "stylesheet";
	fresh.href = nextHref;
	fresh.onload = () => {
		for (const oldLink of existing) {
			oldLink.remove();
		}
	};
	document.head.appendChild(fresh);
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

function parseAppCommandRequest(value: unknown): AppCommandRequest | null {
	if (!isRecord(value)) {
		return null;
	}
	const { requestId, action, payload, code } = value;
	if (typeof requestId !== "string" || requestId.trim().length === 0 || !isAppCommandAction(action)) {
		return null;
	}
	const parsedPayload = isRecord(payload) ? payload : undefined;
	const parsedCode = typeof code === "string" ? code : undefined;
	return {
		requestId,
		action,
		...(parsedPayload !== undefined ? { payload: parsedPayload } : {}),
		...(parsedCode !== undefined ? { code: parsedCode } : {}),
	};
}

function toJsonSafe(
	value: unknown,
	ancestors: Set<object> = new Set(),
	depth = 0,
): unknown {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : String(value);
	}
	if (typeof value === "undefined") {
		return undefined;
	}
	if (typeof value === "bigint" || typeof value === "symbol") {
		return value.toString();
	}
	if (typeof value === "function") {
		return value.name ? `[Function: ${value.name}]` : "[Function]";
	}
	if (typeof value !== "object") {
		return String(value);
	}
	if (ancestors.has(value)) {
		return "[Circular]";
	}
	if (depth >= 8) {
		return "[MaxDepth]";
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (value instanceof Error) {
		return {
			name: value.name,
			message: value.message,
			...(value.stack ? { stack: value.stack } : {}),
		};
	}
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item) => {
				const safeItem = toJsonSafe(item, ancestors, depth + 1);
				return safeItem === undefined ? null : safeItem;
			});
		}
		if (value instanceof Set) {
			const items: unknown[] = [];
			for (const item of value) {
				const safeItem = toJsonSafe(item, ancestors, depth + 1);
				items.push(safeItem === undefined ? null : safeItem);
			}
			return items;
		}
		if (value instanceof Map) {
			const mapped: Record<string, unknown> = {};
			for (const [key, entryValue] of value.entries()) {
				const safeEntry = toJsonSafe(entryValue, ancestors, depth + 1);
				if (safeEntry !== undefined) {
					mapped[String(key)] = safeEntry;
				}
			}
			return mapped;
		}
		const output: Record<string, unknown> = {};
		let entries: [string, unknown][];
		try {
			entries = Object.entries(value);
		} catch {
			return String(value);
		}
		for (const [key, entryValue] of entries) {
			try {
				const safeEntry = toJsonSafe(entryValue, ancestors, depth + 1);
				if (safeEntry !== undefined) {
					output[key] = safeEntry;
				}
			} catch {
				output[key] = "[Unreadable]";
			}
		}
		return output;
	} finally {
		ancestors.delete(value);
	}
}

interface FilterPillConfig {
	readonly key: StatusFilter;
	readonly label: string;
	readonly activeTone: "" | "tone-amber" | "tone-blue" | "tone-green";
	readonly badgeClass: (count: number) => string;
}

const FILTER_PILLS: readonly FilterPillConfig[] = [
	{
		key: "all",
		label: "All",
		activeTone: "",
		badgeClass: () => "",
	},
	{
		key: "needs_you",
		label: "Needs you",
		activeTone: "tone-amber",
		badgeClass: (count) => (count > 0 ? "badge-amber" : ""),
	},
	{
		key: "active",
		label: "Active",
		activeTone: "tone-blue",
		badgeClass: (count) => (count > 0 ? "badge-blue" : ""),
	},
	{
		key: "waiting",
		label: "Waiting",
		activeTone: "",
		badgeClass: () => "",
	},
	{
		key: "done",
		label: "Done",
		activeTone: "tone-green",
		badgeClass: (count) => (count > 0 ? "badge-green" : ""),
	},
];

function edgeStyleForTone(tone: EdgeTone, selected: boolean): CSSProperties {
	switch (tone) {
		case "done":
			return {
				stroke: "#34d399",
				strokeWidth: selected ? 3 : 2,
			};
		case "needs_you":
			return {
				stroke: "#f97316",
				strokeWidth: selected ? 3.2 : 2.4,
			};
		case "active":
			return {
				stroke: "#60a5fa",
				strokeWidth: selected ? 3 : 2,
				strokeDasharray: "6 4",
			};
		case "pending":
			return {
				stroke: "#52525b",
				strokeWidth: selected ? 2.6 : 1.75,
				strokeDasharray: "5 5",
			};
		default: {
			const _exhaustive: never = tone;
			return _exhaustive;
		}
	}
}

function ThreadCardNode({ data, selected }: NodeProps<ThreadFlowNode>) {
	const {
		node,
		view,
		isDocked,
		dropState,
		onQuickStart,
		onQuickDone,
		onQuickReopen,
		onQuickEdit,
		onQuickAddChild,
	} = data;
	const showUnblocks = node.status === "needs_you" && view.unblocksCount > 0;

	const stopAndRun = (event: ReactMouseEvent<HTMLButtonElement>, fn: () => void) => {
		event.stopPropagation();
		fn();
	};

	return (
		<div
			className={[
				"thread-card",
				`status-${node.status}`,
				`mode-${node.mode}`,
				selected ? "is-selected" : "",
				isDocked ? "is-docked" : "",
				dropState === "reparent" || dropState === "add" ? "is-drop-target" : "",
				dropState === "invalid" ? "is-drop-invalid" : "",
			]
				.filter(Boolean)
				.join(" ")}
		>
			{dropState && (
				<div className={`card-drop-badge ${dropState === "invalid" ? "is-invalid" : ""}`}>
					{dropState === "invalid"
						? "Cannot create cycle"
						: dropState === "add"
							? "Drop to add parent"
							: "Drop to place under"}
				</div>
			)}
			<Handle type="target" position={Position.Top} className="thread-handle" />

			<div className="card-row-header">
				<div className="card-header-left">
					<span className="card-kind">{view.headerKind}</span>
					{isDocked && <span className="docked-chip">Docked</span>}
				</div>
				<span className={`status-pill pill-${view.pillTone}`}>{view.pillLabel}</span>
			</div>

			<h3 className="card-title" title={node.title}>
				{node.title}
			</h3>

			<div className="card-row-footer">
				<div className="card-meta">
					<span>
						{node.mode} · {node.agent}
					</span>
					{node.worktree && <span className="wt-badge">wt</span>}
				</div>

				{showUnblocks ? (
					<span className="unblocks-label">unblocks {view.unblocksCount}</span>
				) : (
					<div
						className={`card-quick-actions nodrag nopan ${node.blockId === null && node.status !== "done" ? "is-visible" : ""}`}
					>
						{node.blockId === null && node.status !== "done" && (
							<>
								<button
									type="button"
									className="btn-quick btn-quick-primary"
									onClick={(event) => stopAndRun(event, () => onQuickStart(node.id))}
								>
									Launch
								</button>
								{node.status === "draft" && (
									<button
										type="button"
										className="btn-quick"
										onClick={(event) => stopAndRun(event, () => onQuickEdit(node.id))}
									>
										Edit
									</button>
								)}
							</>
						)}
						{node.blockId !== null && (node.status === "running" || node.status === "needs_you") && (
							<>
								<button
									type="button"
									className="btn-quick"
									onClick={(event) => stopAndRun(event, () => onQuickEdit(node.id))}
								>
									Info
								</button>
								<button
									type="button"
									className="btn-quick btn-quick-done"
									onClick={(event) => stopAndRun(event, () => onQuickDone(node.id))}
								>
									Done
								</button>
								<button
									type="button"
									className="btn-quick"
									onClick={(event) => stopAndRun(event, () => onQuickAddChild(node.id))}
								>
									+ Child
								</button>
							</>
						)}
						{node.status === "done" && (
							<>
								<button
									type="button"
									className="btn-quick"
									onClick={(event) => stopAndRun(event, () => onQuickEdit(node.id))}
								>
									Info
								</button>
								<button
									type="button"
									className="btn-quick"
									onClick={(event) => stopAndRun(event, () => onQuickReopen(node.id))}
								>
									Undo Done
								</button>
								<button
									type="button"
									className="btn-quick"
									onClick={(event) => stopAndRun(event, () => onQuickAddChild(node.id))}
								>
									+ Child
								</button>
							</>
						)}
					</div>
				)}
			</div>

			<Handle type="source" position={Position.Bottom} className="thread-handle" />
		</div>
	);
}

function DependencyEdge({
	id,
	source,
	target,
	sourceX,
	sourceY,
	targetX,
	targetY,
	sourcePosition,
	targetPosition,
	data,
	selected,
}: EdgeProps<DependencyFlowEdge>) {
	const [edgePath, labelX, labelY] = getBezierPath({
		sourceX,
		sourceY,
		sourcePosition,
		targetX,
		targetY,
		targetPosition,
	});

	const tone: EdgeTone = data?.tone ?? "pending";
	const strokeStyle = edgeStyleForTone(tone, Boolean(selected));

	return (
		<>
			<path
				id={`${id}-hit`}
				d={edgePath}
				fill="none"
				stroke="transparent"
				strokeWidth={18}
				className="react-flow__edge-interaction"
			/>
			<path
				id={id}
				d={edgePath}
				fill="none"
				style={strokeStyle}
				strokeLinecap="round"
				className="react-flow__edge-path"
			/>
			{selected && data && (
				<EdgeLabelRenderer>
					<button
						type="button"
						className="edge-remove-pill nodrag nopan"
						style={{
							position: "absolute",
							transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
						}}
						onClick={(event) => {
							event.stopPropagation();
							data.onRemoveEdge(source, target);
						}}
					>
						× Unlink
					</button>
				</EdgeLabelRenderer>
			)}
		</>
	);
}

const NODE_TYPES = {
	threadCard: ThreadCardNode,
} satisfies NodeTypes;

const EDGE_TYPES = {
	dependency: DependencyEdge,
} satisfies EdgeTypes;

interface DraftEditorProps {
	readonly node: ThreadNode;
	readonly view: DerivedNodeView;
	readonly allNodes: readonly ThreadNode[];
	readonly defaultCwd: string;
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onSave: (nodeId: string, patch: UpdateNodeInput) => Promise<boolean>;
	readonly onStart: (nodeId: string, patch: UpdateNodeInput) => Promise<void>;
	readonly onAddChild: (nodeId: string) => void;
	readonly onDelete: (nodeId: string) => Promise<void>;
}

function DraftEditorDrawer({
	node,
	view,
	allNodes,
	defaultCwd,
	busy,
	onClose,
	onSave,
	onStart,
	onAddChild,
	onDelete,
}: DraftEditorProps) {
	const [title, setTitle] = useState(node.title);
	const [agent, setAgent] = useState<AgentKind>(node.agent);
	const [mode, setMode] = useState<ThreadMode>(node.mode);
	const [prompt, setPrompt] = useState(node.prompt);
	const [cwd, setCwd] = useState(node.cwd || defaultCwd);
	const [worktree, setWorktree] = useState(node.worktree);
	const [autoStart, setAutoStart] = useState(node.autoStart);
	const [dependsOn, setDependsOn] = useState<readonly string[]>(node.dependsOn);

	useEffect(() => {
		setTitle(node.title);
		setAgent(node.agent);
		setMode(node.mode);
		setPrompt(node.prompt);
		setCwd(node.cwd || defaultCwd);
		setWorktree(node.worktree);
		setAutoStart(node.autoStart);
		setDependsOn(node.dependsOn);
	}, [
		node.id,
		node.updatedAt,
		node.title,
		node.agent,
		node.mode,
		node.prompt,
		node.cwd,
		node.worktree,
		node.autoStart,
		node.dependsOn,
		defaultCwd,
	]);

	const nodeById = useMemo(() => new Map(allNodes.map((item) => [item.id, item])), [allNodes]);
	const availableDeps = useMemo(
		() => allNodes.filter((item) => item.id !== node.id && !dependsOn.includes(item.id)),
		[allNodes, node.id, dependsOn],
	);

	const buildPatch = (): UpdateNodeInput => ({
		title: title.trim() || node.title,
		agent,
		mode,
		prompt,
		cwd: cwd.trim() || defaultCwd,
		worktree,
		autoStart,
		dependsOn,
	});

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		await onSave(node.id, buildPatch());
	};

	return (
		<form className="drawer-panel" onSubmit={handleSubmit}>
			<div className="drawer-header">
				<div className="drawer-header-meta">
					<span className="card-kind">{view.headerKind}</span>
					<span className={`status-pill pill-${view.pillTone}`}>{view.pillLabel}</span>
				</div>
				<button type="button" className="btn-close" onClick={onClose} aria-label="Close drawer">
					×
				</button>
			</div>

			<div className="drawer-body">
				<div className="field-group">
					<label className="field-label" htmlFor="draft-title">
						Title
					</label>
					<input
						id="draft-title"
						className="field-input"
						type="text"
						value={title}
						onChange={(event) => setTitle(event.target.value)}
						required
					/>
				</div>

				<div className="field-row-2">
					<div className="field-group">
						<label className="field-label" htmlFor="draft-mode">
							Mode
						</label>
						<select
							id="draft-mode"
							className="field-select"
							value={mode}
							onChange={(event) => {
								if (isThreadMode(event.target.value)) {
									setMode(event.target.value);
								}
							}}
						>
							{THREAD_MODES.map((item) => (
								<option key={item} value={item}>
									{item}
								</option>
							))}
						</select>
					</div>

					<div className="field-group">
						<label className="field-label" htmlFor="draft-agent">
							Agent
						</label>
						<select
							id="draft-agent"
							className="field-select"
							value={agent}
							onChange={(event) => {
								if (isAgentKind(event.target.value)) {
									setAgent(event.target.value);
								}
							}}
						>
							{AGENT_KINDS.map((item) => (
								<option key={item} value={item}>
									{item}
								</option>
							))}
						</select>
					</div>
				</div>

				<div className="field-group">
					<label className="field-label" htmlFor="draft-prompt">
						Prompt
					</label>
					<textarea
						id="draft-prompt"
						className="field-textarea"
						rows={5}
						value={prompt}
						onChange={(event) => setPrompt(event.target.value)}
						placeholder="Instructions passed to the agent thread on start..."
					/>
				</div>

				<div className="field-group">
					<label className="field-label" htmlFor="draft-cwd">
						Working directory
					</label>
					<input
						id="draft-cwd"
						className="field-input"
						type="text"
						value={cwd}
						onChange={(event) => setCwd(event.target.value)}
					/>
				</div>

				<div className="field-group">
					<span className="field-label">Dependencies ({dependsOn.length})</span>
					{dependsOn.length > 0 && (
						<div className="dep-chips">
							{dependsOn.map((depId) => {
								const depNode = nodeById.get(depId);
								return (
									<span key={depId} className="dep-chip">
										<span className="dep-chip-title">{depNode?.title ?? depId}</span>
										<button
											type="button"
											className="dep-chip-remove"
											onClick={() => setDependsOn((prev) => prev.filter((id) => id !== depId))}
											aria-label="Remove dependency"
										>
											×
										</button>
									</span>
								);
							})}
						</div>
					)}
					{availableDeps.length > 0 && (
						<select
							className="field-select"
							value=""
							onChange={(event) => {
								const nextId = event.target.value;
								if (nextId) {
									setDependsOn((prev) => [...prev, nextId]);
								}
							}}
						>
							<option value="">+ Add upstream dependency...</option>
							{availableDeps.map((item) => (
								<option key={item.id} value={item.id}>
									{item.title}
								</option>
							))}
						</select>
					)}
				</div>

				<label className="checkbox-row">
					<input
						type="checkbox"
						checked={worktree}
						onChange={(event) => setWorktree(event.target.checked)}
					/>
					<span>Run in isolated git worktree</span>
				</label>

				<label className="checkbox-row">
					<input
						type="checkbox"
						checked={autoStart}
						onChange={(event) => setAutoStart(event.target.checked)}
					/>
					<span>Auto-start when dependencies complete</span>
				</label>
			</div>

			<div className="drawer-footer">
				<button
					type="button"
					className="btn-action btn-primary"
					disabled={busy || title.trim().length === 0}
					onClick={() => void onStart(node.id, buildPatch())}
				>
					Launch Pane
				</button>
				<button
					type="submit"
					className="btn-action"
					disabled={busy || title.trim().length === 0}
				>
					Save
				</button>
				<button
					type="button"
					className="btn-action"
					disabled={busy}
					onClick={() => onAddChild(node.id)}
				>
					Add Child
				</button>
				<button
					type="button"
					className="btn-action btn-danger"
					disabled={busy}
					onClick={() => void onDelete(node.id)}
				>
					Delete
				</button>
			</div>
		</form>
	);
}

interface LiveInspectorProps {
	readonly node: ThreadNode;
	readonly view: DerivedNodeView;
	readonly isDocked: boolean;
	readonly allNodes: readonly ThreadNode[];
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onFocusTerminal: (nodeId: string) => Promise<void>;
	readonly onMarkDone: (nodeId: string, note: string) => Promise<void>;
	readonly onReopen: (nodeId: string) => Promise<void>;
	readonly onSaveNote: (nodeId: string, note: string) => Promise<void>;
	readonly onChangeMode: (nodeId: string, mode: ThreadMode) => Promise<void>;
	readonly onSendMessage: (nodeId: string, message: string) => Promise<boolean>;
	readonly onRemoveDependency: (sourceId: string, targetId: string) => Promise<void>;
	readonly onMakeRoot: (nodeId: string) => Promise<void>;
	readonly onAddChild: (nodeId: string) => void;
	readonly onDelete: (nodeId: string) => Promise<void>;
}

function LiveInspectorDrawer({
	node,
	view,
	isDocked,
	allNodes,
	busy,
	onClose,
	onFocusTerminal,
	onMarkDone,
	onReopen,
	onSaveNote,
	onChangeMode,
	onSendMessage,
	onRemoveDependency,
	onMakeRoot,
	onAddChild,
	onDelete,
}: LiveInspectorProps) {
	const [note, setNote] = useState(node.note);
	const [messageText, setMessageText] = useState("");
	const [sendingMsg, setSendingMsg] = useState(false);

	useEffect(() => {
		setNote(node.note);
	}, [node.id, node.note, node.updatedAt]);

	const nodeById = useMemo(() => new Map(allNodes.map((item) => [item.id, item])), [allNodes]);

	return (
		<aside className="drawer-panel">
			<div className="drawer-header">
				<div className="drawer-header-meta">
					<span className="card-kind">{view.headerKind}</span>
					<span className={`status-pill pill-${view.pillTone}`}>{view.pillLabel}</span>
					{isDocked && <span className="docked-chip">Docked</span>}
				</div>
				<button type="button" className="btn-close" onClick={onClose} aria-label="Close inspector">
					×
				</button>
			</div>

			<div className="drawer-body">
				<h2 className="drawer-node-title">{node.title}</h2>

				<div className="drawer-meta-bar">
					<span className="meta-tag">{node.agent}</span>
					{node.worktree && (
						<span className="meta-tag">{node.worktreeBranch ? `wt:${node.worktreeBranch}` : "worktree"}</span>
					)}
					{node.blockId && <span className="meta-tag">pane:{node.blockId}</span>}
					{view.unblocksCount > 0 && (
						<span className="unblocks-label">unblocks {view.unblocksCount}</span>
					)}
				</div>

				<div className="field-group">
					<label className="field-label" htmlFor="inspector-mode">
						Mode
					</label>
					<div className="mode-toggle-row" id="inspector-mode" role="radiogroup" aria-label="Thread mode">
						{THREAD_MODES.map((modeOption) => (
							<button
								key={modeOption}
								type="button"
								role="radio"
								aria-checked={node.mode === modeOption}
								className={`mode-toggle-btn ${node.mode === modeOption ? `is-active mode-${modeOption}` : ""}`}
								disabled={busy}
								onClick={() => {
									if (node.mode !== modeOption) {
										void onChangeMode(node.id, modeOption);
									}
								}}
							>
								{modeOption}
							</button>
						))}
					</div>
				</div>

				<div className="field-group">
					<span className="field-label">Prompt</span>
					<div className={`readonly-box ${node.prompt.trim().length === 0 ? "is-empty" : ""}`}>
						{node.prompt.trim().length > 0 ? node.prompt : "No initial prompt recorded."}
					</div>
				</div>

				{node.cwd && (
					<div className="field-group">
						<span className="field-label">Working directory</span>
						<div className="readonly-box">{node.cwd}</div>
					</div>
				)}

				{node.dependsOn.length > 0 && (
					<div className="field-group">
						<div className="field-label-row">
							<span className="field-label">
								Dependencies ({view.doneDeps}/{view.totalDeps} done)
							</span>
							<button
								type="button"
								className="btn-inline-link"
								disabled={busy}
								onClick={() => void onMakeRoot(node.id)}
							>
								Make root
							</button>
						</div>
						<div className="dep-chips">
							{node.dependsOn.map((depId) => {
								const depNode = nodeById.get(depId);
								return (
									<span key={depId} className="dep-chip">
										<span className="dep-chip-title">{depNode?.title ?? depId}</span>
										<button
											type="button"
											className="dep-chip-remove"
											disabled={busy}
											aria-label={`Detach from ${depNode?.title ?? depId}`}
											onClick={() => void onRemoveDependency(depId, node.id)}
										>
											×
										</button>
									</span>
								);
							})}
						</div>
					</div>
				)}

				{node.blockId !== null && (
					<div className="field-group">
						<label className="field-label" htmlFor="inspector-send">
							Send message to agent
						</label>
						<div className="inspector-send-row">
							<input
								id="inspector-send"
								className="field-input"
								type="text"
								value={messageText}
								disabled={busy || sendingMsg}
								onChange={(event) => setMessageText(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter" && messageText.trim().length > 0 && !sendingMsg) {
										event.preventDefault();
										const text = messageText.trim();
										setSendingMsg(true);
										void onSendMessage(node.id, text).then((ok) => {
											if (ok) {
												setMessageText("");
											}
											setSendingMsg(false);
										});
									}
								}}
								placeholder="Steer or send follow-up instructions..."
							/>
							<button
								type="button"
								className="btn-action btn-primary"
								disabled={busy || sendingMsg || messageText.trim().length === 0}
								onClick={() => {
									const text = messageText.trim();
									if (!text) {
										return;
									}
									setSendingMsg(true);
									void onSendMessage(node.id, text).then((ok) => {
										if (ok) {
											setMessageText("");
										}
										setSendingMsg(false);
									});
								}}
							>
								Send
							</button>
						</div>
					</div>
				)}

				<div className="field-group">
					<label className="field-label" htmlFor="inspector-note">
						Outcome / handoff note
					</label>
					<textarea
						id="inspector-note"
						className="field-textarea"
						rows={3}
						value={note}
						onChange={(event) => setNote(event.target.value)}
						placeholder="Summary passed downstream when marked done..."
					/>
					{note !== node.note && (
						<button
							type="button"
							className="btn-action"
							disabled={busy}
							onClick={() => void onSaveNote(node.id, note)}
						>
							Save Note
						</button>
					)}
				</div>
			</div>

			<div className="drawer-footer">
				{node.blockId !== null && (
					<button
						type="button"
						className="btn-action btn-primary"
						disabled={busy}
						onClick={() => void onFocusTerminal(node.id)}
					>
						Focus Terminal
					</button>
				)}
				{node.status !== "done" ? (
					<button
						type="button"
						className="btn-action btn-success"
						disabled={busy}
						onClick={() => void onMarkDone(node.id, note)}
					>
						Mark Done
					</button>
				) : (
					<button
						type="button"
						className="btn-action"
						disabled={busy}
						onClick={() => void onReopen(node.id)}
					>
						Undo Done
					</button>
				)}
				<button
					type="button"
					className="btn-action"
					disabled={busy}
					onClick={() => onAddChild(node.id)}
				>
					Add Child
				</button>
				<button
					type="button"
					className="btn-action btn-danger"
					disabled={busy}
					onClick={() => void onDelete(node.id)}
				>
					Delete
				</button>
			</div>
		</aside>
	);
}

interface ComposerDrawerProps {
	readonly initialDependsOn: readonly string[];
	readonly allNodes: readonly ThreadNode[];
	readonly defaultCwd: string;
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onCreate: (input: CreateNodeInput, startImmediately: boolean) => Promise<void>;
}

function ComposerDrawer({
	initialDependsOn,
	allNodes,
	defaultCwd,
	busy,
	onClose,
	onCreate,
}: ComposerDrawerProps) {
	const [title, setTitle] = useState("");
	const [mode, setMode] = useState<ThreadMode>("discuss");
	const [agent, setAgent] = useState<AgentKind>("claude");
	const [prompt, setPrompt] = useState("");
	const [cwd, setCwd] = useState(defaultCwd);
	const [worktree, setWorktree] = useState(false);
	const [autoStart, setAutoStart] = useState(true);
	const [dependsOn, setDependsOn] = useState<readonly string[]>(initialDependsOn);

	useEffect(() => {
		setDependsOn(initialDependsOn);
	}, [initialDependsOn]);

	useEffect(() => {
		if (!cwd && defaultCwd) {
			setCwd(defaultCwd);
		}
	}, [cwd, defaultCwd]);

	const nodeById = useMemo(() => new Map(allNodes.map((item) => [item.id, item])), [allNodes]);
	const availableDeps = useMemo(
		() => allNodes.filter((item) => !dependsOn.includes(item.id)),
		[allNodes, dependsOn],
	);
	const depsReady = useMemo(
		() => dependsOn.every((depId) => nodeById.get(depId)?.status === "done"),
		[dependsOn, nodeById],
	);

	const submitWithMode = async (startImmediately: boolean) => {
		const trimmedTitle = title.trim();
		if (!trimmedTitle) {
			return;
		}
		const payload: CreateNodeInput = {
			title: trimmedTitle,
			agent,
			mode,
			prompt,
			...(cwd.trim() ? { cwd: cwd.trim() } : {}),
			worktree,
			autoStart: startImmediately ? true : dependsOn.length > 0 && !depsReady ? autoStart : false,
			dependsOn,
		};
		await onCreate(payload, startImmediately);
	};

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		await submitWithMode(true);
	};

	return (
		<form className="drawer-panel" onSubmit={handleSubmit}>
			<div className="drawer-header">
				<h2 className="drawer-heading">
					{dependsOn.length > 0 ? "New Dependent Thread" : "New Root Thread"}
				</h2>
				<button type="button" className="btn-close" onClick={onClose} aria-label="Close composer">
					×
				</button>
			</div>

			<div className="drawer-body">
				<div className="field-group">
					<label className="field-label" htmlFor="compose-title">
						Title
					</label>
					<input
						id="compose-title"
						className="field-input"
						type="text"
						value={title}
						onChange={(event) => setTitle(event.target.value)}
						placeholder="e.g. Streaming, SSE, and wire backpressure"
						autoFocus
						required
					/>
				</div>

				<div className="field-row-2">
					<div className="field-group">
						<label className="field-label" htmlFor="compose-mode">
							Mode
						</label>
						<select
							id="compose-mode"
							className="field-select"
							value={mode}
							onChange={(event) => {
								if (isThreadMode(event.target.value)) {
									const nextMode = event.target.value;
									setMode(nextMode);
									if (nextMode === "build" && !worktree) {
										setWorktree(true);
									}
								}
							}}
						>
							{THREAD_MODES.map((item) => (
								<option key={item} value={item}>
									{item}
								</option>
							))}
						</select>
					</div>

					<div className="field-group">
						<label className="field-label" htmlFor="compose-agent">
							Agent
						</label>
						<select
							id="compose-agent"
							className="field-select"
							value={agent}
							onChange={(event) => {
								if (isAgentKind(event.target.value)) {
									setAgent(event.target.value);
								}
							}}
						>
							{AGENT_KINDS.map((item) => (
								<option key={item} value={item}>
									{item}
								</option>
							))}
						</select>
					</div>
				</div>

				<div className="field-group">
					<label className="field-label" htmlFor="compose-prompt">
						Prompt
					</label>
					<textarea
						id="compose-prompt"
						className="field-textarea"
						rows={5}
						value={prompt}
						onChange={(event) => setPrompt(event.target.value)}
						placeholder="Goal, constraints, or question for this thread..."
					/>
				</div>

				<div className="field-group">
					<label className="field-label" htmlFor="compose-cwd">
						Working directory
					</label>
					<input
						id="compose-cwd"
						className="field-input"
						type="text"
						value={cwd}
						onChange={(event) => setCwd(event.target.value)}
						placeholder={defaultCwd || "/path/to/repo"}
					/>
				</div>

				<div className="field-group">
					<span className="field-label">Dependencies ({dependsOn.length})</span>
					{dependsOn.length > 0 && (
						<div className="dep-chips">
							{dependsOn.map((depId) => {
								const depNode = nodeById.get(depId);
								return (
									<span key={depId} className="dep-chip">
										<span className="dep-chip-title">{depNode?.title ?? depId}</span>
										<button
											type="button"
											className="dep-chip-remove"
											onClick={() => setDependsOn((prev) => prev.filter((id) => id !== depId))}
											aria-label="Remove dependency"
										>
											×
										</button>
									</span>
								);
							})}
						</div>
					)}
					{availableDeps.length > 0 && (
						<select
							className="field-select"
							value=""
							onChange={(event) => {
								const nextId = event.target.value;
								if (nextId) {
									setDependsOn((prev) => [...prev, nextId]);
								}
							}}
						>
							<option value="">+ Add upstream dependency...</option>
							{availableDeps.map((item) => (
								<option key={item.id} value={item.id}>
									{item.title}
								</option>
							))}
						</select>
					)}
				</div>

				<label className="checkbox-row">
					<input
						type="checkbox"
						checked={worktree}
						onChange={(event) => setWorktree(event.target.checked)}
					/>
					<span>Run in isolated git worktree</span>
				</label>

				{dependsOn.length > 0 && !depsReady && (
					<label className="checkbox-row">
						<input
							type="checkbox"
							checked={autoStart}
							onChange={(event) => setAutoStart(event.target.checked)}
						/>
						<span>Auto-start as soon as dependencies finish</span>
					</label>
				)}
			</div>

			<div className="drawer-footer">
				<button
					type="submit"
					className="btn-action btn-primary"
					disabled={busy || title.trim().length === 0}
				>
					Create &amp; Launch
				</button>
				<button
					type="button"
					className="btn-action"
					disabled={busy || title.trim().length === 0}
					onClick={() => void submitWithMode(false)}
				>
					Save Draft
				</button>
				<button type="button" className="btn-action" disabled={busy} onClick={onClose}>
					Cancel
				</button>
			</div>
		</form>
	);
}

function GraphWorkspace() {
	const urlCtx = useMemo(() => readUrlContext(window.location.search), []);
	const { fitView } = useReactFlow<ThreadFlowNode, DependencyFlowEdge>();

	const [graph, setGraph] = useState<GraphState>({
		sessionId: urlCtx.session,
		defaultCwd: "",
		nodes: [],
		view: {
			windowId: urlCtx.windowId ?? null,
			graphBlockId: urlCtx.graphBlockId ?? null,
			dockedNodeId: null,
		},
	});
	const [rootFilter, setRootFilter] = useState<string>("all");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [panel, setPanel] = useState<UiPanelSummary>({ kind: "closed" });
	const [selectedEdgeIds, setSelectedEdgeIds] = useState<ReadonlySet<string>>(new Set());
	const [positionOverrides, setPositionOverrides] = useState<ReadonlyMap<string, NodePosition>>(
		new Map(),
	);
	const [measuredDimensions, setMeasuredDimensions] = useState<
		ReadonlyMap<string, { readonly width: number; readonly height: number }>
	>(new Map());
	const [dropTarget, setDropTarget] = useState<
		(DropTargetMatch & { readonly mode: "reparent" | "add" }) | null
	>(null);
	const [busy, setBusy] = useState(false);
	const [toast, setToast] = useState<ToastState | null>(null);
	const [devChatState, setDevChatState] = useState<DevChatState>(INITIAL_DEV_CHAT_STATE);
	const [viewportMetrics, setViewportMetrics] = useState<ViewportLayoutMetrics>(() =>
		computeViewportLayoutMetrics(window.innerWidth, window.innerHeight, window.devicePixelRatio),
	);

	const lastFittedCountRef = useRef(0);
	const toastCounterRef = useRef(0);
	const commandRuntimeRef = useRef<AppCommandRuntime | null>(null);
	const activeCssHrefRef = useRef<string | null>(null);
	const canvasStageRef = useRef<HTMLElement | null>(null);
	const lastCanvasSizeRef = useRef<{ width: number; height: number } | null>(null);
	const fitMaxZoomRef = useRef(viewportMetrics.fitMaxZoom);
	const nodeCountRef = useRef(0);

	useEffect(() => {
		fitMaxZoomRef.current = viewportMetrics.fitMaxZoom;
		document.documentElement.style.setProperty("--ui-scale", String(viewportMetrics.uiScale));
		document.documentElement.dataset.layout = viewportMetrics.layoutMode;
	}, [viewportMetrics]);

	useEffect(() => {
		nodeCountRef.current = graph.nodes.length;
	}, [graph.nodes.length]);

	useEffect(() => {
		const refreshMetrics = () => {
			const next = computeViewportLayoutMetrics(
				window.innerWidth,
				window.innerHeight,
				window.devicePixelRatio,
			);
			setViewportMetrics((prev) =>
				prev.uiScale === next.uiScale &&
				prev.layoutMode === next.layoutMode &&
				prev.fitMaxZoom === next.fitMaxZoom
					? prev
					: next,
			);
		};

		refreshMetrics();
		window.addEventListener("resize", refreshMetrics);

		let fitTimer: number | null = null;
		const stageEl = canvasStageRef.current;
		let observer: ResizeObserver | null = null;
		if (stageEl && typeof ResizeObserver !== "undefined") {
			observer = new ResizeObserver((entries) => {
				refreshMetrics();
				const entry = entries[0];
				if (!entry) {
					return;
				}
				const nextWidth = Math.round(entry.contentRect.width);
				const nextHeight = Math.round(entry.contentRect.height);
				const prevSize = lastCanvasSizeRef.current;
				lastCanvasSizeRef.current = { width: nextWidth, height: nextHeight };
				if (!prevSize) {
					return;
				}
				if (
					Math.abs(prevSize.width - nextWidth) <= 2 &&
					Math.abs(prevSize.height - nextHeight) <= 2
				) {
					return;
				}
				if (nodeCountRef.current === 0) {
					return;
				}
				if (fitTimer !== null) {
					window.clearTimeout(fitTimer);
				}
				fitTimer = window.setTimeout(() => {
					fitTimer = null;
					void fitView({ padding: 0.16, maxZoom: fitMaxZoomRef.current, duration: 150 });
				}, 120);
			});
			observer.observe(stageEl);
		}

		return () => {
			window.removeEventListener("resize", refreshMetrics);
			observer?.disconnect();
			if (fitTimer !== null) {
				window.clearTimeout(fitTimer);
			}
		};
	}, [fitView]);

	const currentUiState = useMemo<UiClientState>(
		() => ({
			rootFilter,
			statusFilter,
			panel,
			selectedEdgeIds: [...selectedEdgeIds],
			devMode: true,
			updatedAt: Date.now(),
		}),
		[panel, rootFilter, selectedEdgeIds, statusFilter],
	);

	const showToast = useCallback((message: string, tone: "error" | "info" = "error") => {
		toastCounterRef.current += 1;
		const id = toastCounterRef.current;
		setToast({ id, message, tone });
		window.setTimeout(() => {
			setToast((current) => (current?.id === id ? null : current));
		}, 3600);
	}, []);

	const apiQuery = useMemo(
		() => `session=${encodeURIComponent(urlCtx.session)}`,
		[urlCtx.session],
	);

	const applyIncomingGraph = useCallback((incoming: GraphState) => {
		setGraph(incoming);
		setPositionOverrides((prev) => {
			if (prev.size === 0) {
				return prev;
			}
			const next = new Map(prev);
			let changed = false;
			for (const node of incoming.nodes) {
				const override = next.get(node.id);
				if (
					override &&
					node.position &&
					Math.abs(node.position.x - override.x) <= 1 &&
					Math.abs(node.position.y - override.y) <= 1
				) {
					next.delete(node.id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, []);

	const requestJson = useCallback(
		async (
			path: string,
			init: RequestInit,
			fallbackError: string,
		): Promise<{ ok: boolean; raw: unknown }> => {
			try {
				const sep = path.includes("?") ? "&" : "?";
				const response = await fetch(`${path}${sep}${apiQuery}`, {
					...init,
					headers: {
						"Content-Type": "application/json",
						...(init.headers ?? {}),
					},
				});
				const text = await response.text();
				let raw: unknown = null;
				if (text.trim().length > 0) {
					try {
						raw = JSON.parse(text);
					} catch {
						raw = null;
					}
				}
				if (!response.ok) {
					showToast(parseApiError(raw, `${fallbackError} (${response.status})`), "error");
					return { ok: false, raw };
				}
				const maybeGraph = parseGraphState(raw);
				if (maybeGraph) {
					applyIncomingGraph(maybeGraph);
				}
				return { ok: true, raw };
			} catch (err) {
				const msg = err instanceof Error ? err.message : fallbackError;
				showToast(msg, "error");
				return { ok: false, raw: null };
			}
		},
		[apiQuery, applyIncomingGraph, showToast],
	);

	useEffect(() => {
		if (urlCtx.windowId && urlCtx.graphBlockId) {
			const payload: RegisterViewInput = {
				windowId: urlCtx.windowId,
				graphBlockId: urlCtx.graphBlockId,
			};
			void fetch(`/api/register-view?${apiQuery}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			}).catch(() => undefined);
		}
	}, [apiQuery, urlCtx.graphBlockId, urlCtx.windowId]);

	useEffect(() => {
		const timer = window.setTimeout(() => {
			void fetch(`/api/ui-state?${apiQuery}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(currentUiState),
			}).catch(() => undefined);
		}, 120);
		return () => window.clearTimeout(timer);
	}, [apiQuery, currentUiState]);

	useEffect(() => {
		let cancelled = false;

		const loadInitial = async () => {
			try {
				const [graphRes, chatRes] = await Promise.all([
					fetch(`/api/graph?${apiQuery}`),
					fetch("/api/dev/chat"),
				]);
				if (graphRes.ok && !cancelled) {
					const json: unknown = await graphRes.json();
					const parsed = parseGraphState(json);
					if (parsed && !cancelled) {
						applyIncomingGraph(parsed);
					}
				}
				if (chatRes.ok && !cancelled) {
					const chatJson: unknown = await chatRes.json();
					const parsedChat = parseDevChatState(chatJson);
					if (parsedChat && !cancelled) {
						setDevChatState(parsedChat);
					}
				}
			} catch {
				return;
			}
		};

		void loadInitial();

		const postAppCommandResult = async (result: AppCommandResult) => {
			try {
				await fetch(`/api/app-command-result?${apiQuery}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(result),
				});
			} catch {
				return;
			}
		};

		const executeAppCommand = async (command: AppCommandRequest): Promise<AppCommandResult> => {
			const runtime = commandRuntimeRef.current;
			if (!runtime) {
				return {
					requestId: command.requestId,
					ok: false,
					error: "UI runtime not ready",
				};
			}
			try {
				switch (command.action) {
					case "set_root_filter": {
						const rootId = command.payload?.rootId;
						if (typeof rootId !== "string" || rootId.trim().length === 0) {
							return {
								requestId: command.requestId,
								ok: false,
								error: "set_root_filter requires payload.rootId (string)",
							};
						}
						setRootFilter(rootId);
						window.requestAnimationFrame(() => {
							void runtime.fitView({ padding: 0.18, duration: 220 });
						});
						return {
							requestId: command.requestId,
							ok: true,
							result: { rootFilter: rootId },
						};
					}
					case "set_status_filter": {
						const nextFilter = command.payload?.statusFilter;
						if (!isUiStatusFilter(nextFilter)) {
							return {
								requestId: command.requestId,
								ok: false,
								error: "set_status_filter requires payload.statusFilter (all | needs_you | active | waiting | done)",
							};
						}
						setStatusFilter(nextFilter);
						return {
							requestId: command.requestId,
							ok: true,
							result: { statusFilter: nextFilter },
						};
					}
					case "select_node": {
						const nodeId = command.payload?.nodeId;
						if (typeof nodeId !== "string" || nodeId.trim().length === 0) {
							return {
								requestId: command.requestId,
								ok: false,
								error: "select_node requires payload.nodeId (string)",
							};
						}
						setPanel({ kind: "inspect", nodeId });
						return {
							requestId: command.requestId,
							ok: true,
							result: { nodeId },
						};
					}
					case "open_composer": {
						const rawDependsOn = command.payload?.dependsOn;
						let dependsOn: readonly string[] = [];
						if (rawDependsOn !== undefined) {
							if (
								!Array.isArray(rawDependsOn) ||
								!rawDependsOn.every((item): item is string => typeof item === "string")
							) {
								return {
									requestId: command.requestId,
									ok: false,
									error: "open_composer payload.dependsOn must be an array of strings",
								};
							}
							dependsOn = rawDependsOn;
						}
						setPanel({ kind: "compose", dependsOn });
						return {
							requestId: command.requestId,
							ok: true,
							result: { dependsOn },
						};
					}
					case "close_panel": {
						setPanel({ kind: "closed" });
						return {
							requestId: command.requestId,
							ok: true,
							result: { closed: true },
						};
					}
					case "auto_layout": {
						await runtime.handleAutoLayout();
						return {
							requestId: command.requestId,
							ok: true,
							result: { laidOut: runtime.graph.nodes.length },
						};
					}
					case "fit_view": {
						await runtime.fitView({ padding: 0.2, maxZoom: 1.05, duration: 180 });
						return {
							requestId: command.requestId,
							ok: true,
							result: { fitted: true },
						};
					}
					case "eval_js": {
						const rawCode =
							typeof command.code === "string"
								? command.code
								: typeof command.payload?.code === "string"
									? command.payload.code
									: null;
						if (!rawCode || rawCode.trim().length === 0) {
							return {
								requestId: command.requestId,
								ok: false,
								error: "eval_js requires a non-empty code string",
							};
						}
						const app = {
							graph: runtime.graph,
							derivedViews: Object.fromEntries(runtime.derivedViews),
							uiState: runtime.uiState,
							setRootFilter,
							setStatusFilter,
							setPanel,
							autoLayout: runtime.handleAutoLayout,
							fitView: () => runtime.fitView({ padding: 0.2, maxZoom: 1.05, duration: 180 }),
							dockNode: runtime.dockNode,
							requestJson: runtime.requestJson,
						};
						const fn = new Function("app", "return (async () => {\n" + rawCode + "\n})();");
						const rawResult: unknown = await fn(app);
						return {
							requestId: command.requestId,
							ok: true,
							result: toJsonSafe(rawResult),
						};
					}
					default: {
						const _exhaustive: never = command.action;
						return {
							requestId: command.requestId,
							ok: false,
							error: `Unsupported action: ${String(_exhaustive)}`,
						};
					}
				}
			} catch (err) {
				return {
					requestId: command.requestId,
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		};

		const source = new EventSource(`/api/events?${apiQuery}`);
		const handleEvent = (event: MessageEvent) => {
			if (cancelled || typeof event.data !== "string") {
				return;
			}
			try {
				const parsed = parseGraphState(JSON.parse(event.data));
				if (parsed) {
					applyIncomingGraph(parsed);
				}
			} catch {
				return;
			}
		};

		const handleAppCommand = (event: MessageEvent) => {
			if (cancelled || typeof event.data !== "string") {
				return;
			}
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(event.data);
			} catch {
				return;
			}
			const command = parseAppCommandRequest(parsedJson);
			if (!command) {
				if (
					isRecord(parsedJson) &&
					typeof parsedJson.requestId === "string" &&
					parsedJson.requestId.trim().length > 0
				) {
					void postAppCommandResult({
						requestId: parsedJson.requestId,
						ok: false,
						error: "Invalid app_command payload",
					});
				}
				return;
			}
			void executeAppCommand(command).then((result) => {
				if (!cancelled) {
					void postAppCommandResult(result);
				}
			});
		};

		const handleDevChat = (event: MessageEvent) => {
			if (cancelled || typeof event.data !== "string") {
				return;
			}
			try {
				const parsedJson: unknown = JSON.parse(event.data);
				const parsedChat = parseDevChatState(parsedJson);
				if (parsedChat && !cancelled) {
					setDevChatState(parsedChat);
				}
			} catch {
				return;
			}
		};

		const handleUiVersion = (event: MessageEvent) => {
			if (cancelled || import.meta.hot || typeof event.data !== "string") {
				return;
			}
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(event.data);
			} catch {
				return;
			}
			const incoming = parseUiBundleVersion(parsedJson);
			if (!incoming) {
				return;
			}
			const docVersion = readDocumentBundleVersion();
			const activeCssHref = activeCssHrefRef.current ?? docVersion.cssHref;
			if (incoming.jsSrc && docVersion.jsSrc && incoming.jsSrc !== docVersion.jsSrc) {
				window.location.reload();
				return;
			}
			if (incoming.cssHref && activeCssHref && incoming.cssHref !== activeCssHref) {
				activeCssHrefRef.current = incoming.cssHref;
				hotSwapStylesheet(incoming.cssHref);
			}
		};

		source.onmessage = handleEvent;
		source.addEventListener("graph", handleEvent);
		source.addEventListener("state", handleEvent);
		source.addEventListener("app_command", handleAppCommand);
		source.addEventListener("dev_chat", handleDevChat);
		source.addEventListener("ui_version", handleUiVersion);

		return () => {
			cancelled = true;
			source.close();
		};
	}, [apiQuery, applyIncomingGraph]);

	useEffect(() => {
		if (graph.nodes.length === 0) {
			lastFittedCountRef.current = 0;
			return;
		}
		if (graph.nodes.length > lastFittedCountRef.current) {
			lastFittedCountRef.current = graph.nodes.length;
			const timer = window.setTimeout(() => {
				void fitView({ padding: 0.18, maxZoom: fitMaxZoomRef.current, duration: 180 });
			}, 40);
			return () => window.clearTimeout(timer);
		}
		lastFittedCountRef.current = graph.nodes.length;
		return undefined;
	}, [fitView, graph.nodes.length]);

	const derivedViews = useMemo(() => deriveGraphViews(graph.nodes), [graph.nodes]);
	const rootNodes = useMemo(() => listRootNodes(graph.nodes), [graph.nodes]);

	useEffect(() => {
		if (rootFilter !== "all" && !rootNodes.some((node) => node.id === rootFilter)) {
			setRootFilter("all");
		}
	}, [rootFilter, rootNodes]);

	useEffect(() => {
		if (
			panel.kind === "inspect" &&
			!graph.nodes.some((node) => node.id === panel.nodeId)
		) {
			setPanel({ kind: "closed" });
		}
	}, [graph.nodes, panel]);

	const rootScopedNodes = useMemo(
		() => graph.nodes.filter((node) => matchesRootFilter(derivedViews.get(node.id), rootFilter)),
		[derivedViews, graph.nodes, rootFilter],
	);

	const filterCounts = useMemo(() => computeFilterCounts(rootScopedNodes), [rootScopedNodes]);

	const visibleNodes = useMemo(
		() => rootScopedNodes.filter((node) => matchesStatusFilter(node, statusFilter)),
		[rootScopedNodes, statusFilter],
	);

	const resolvedPositions = useMemo(
		() => resolveNodePositions(graph.nodes, positionOverrides),
		[graph.nodes, positionOverrides],
	);

	const dockNode = useCallback(
		async (nodeId: string | null, focus: boolean) => {
			const payload: DockInput = {
				nodeId,
				focus,
				...(urlCtx.windowId ? { windowId: urlCtx.windowId } : {}),
				...(urlCtx.graphBlockId ? { graphBlockId: urlCtx.graphBlockId } : {}),
			};
			await requestJson(
				"/api/dock",
				{ method: "POST", body: JSON.stringify(payload) },
				nodeId ? "Failed to dock terminal" : "Failed to undock terminal",
			);
		},
		[requestJson, urlCtx.graphBlockId, urlCtx.windowId],
	);

	const handleQuickStart = useCallback(
		(nodeId: string) => {
			void requestJson(
				`/api/nodes/${encodeURIComponent(nodeId)}/start?force=1`,
				{ method: "POST", body: JSON.stringify({}) },
				"Failed to launch thread pane",
			).then((res) => {
				if (res.ok) {
					void dockNode(nodeId, true);
				}
			});
		},
		[dockNode, requestJson],
	);

	const handleQuickDone = useCallback(
		(nodeId: string) => {
			const payload: MarkDoneInput = {};
			void requestJson(
				`/api/nodes/${encodeURIComponent(nodeId)}/done`,
				{ method: "POST", body: JSON.stringify(payload) },
				"Failed to mark thread done",
			);
		},
		[requestJson],
	);

	const handleQuickReopen = useCallback(
		(nodeId: string) => {
			void requestJson(
				`/api/nodes/${encodeURIComponent(nodeId)}/reopen`,
				{ method: "POST", body: JSON.stringify({}) },
				"Failed to undo done flag",
			);
		},
		[requestJson],
	);

	const handleQuickEdit = useCallback((nodeId: string) => {
		setPanel({ kind: "inspect", nodeId });
	}, []);

	const handleQuickAddChild = useCallback((nodeId: string) => {
		setPanel({ kind: "compose", dependsOn: [nodeId] });
	}, []);

	const removeDependency = useCallback(
		async (sourceId: string, targetId: string) => {
			const targetNode = graph.nodes.find((item) => item.id === targetId);
			if (!targetNode || !targetNode.dependsOn.includes(sourceId)) {
				return;
			}
			const patch: UpdateNodeInput = {
				dependsOn: targetNode.dependsOn.filter((depId) => depId !== sourceId),
			};
			await requestJson(
				`/api/nodes/${encodeURIComponent(targetId)}`,
				{ method: "PATCH", body: JSON.stringify(patch) },
				"Failed to remove dependency",
			);
		},
		[graph.nodes, requestJson],
	);

	const inspectedNodeId = panel.kind === "inspect" ? panel.nodeId : null;

	const flowNodes = useMemo((): ThreadFlowNode[] => {
		const list: ThreadFlowNode[] = [];
		for (const node of visibleNodes) {
			const view = derivedViews.get(node.id);
			if (!view) {
				continue;
			}
			const dropState =
				dropTarget && dropTarget.nodeId === node.id
					? dropTarget.valid
						? dropTarget.mode
						: "invalid"
					: null;
			const measured = measuredDimensions.get(node.id) ?? {
				width: CARD_WIDTH,
				height: CARD_HEIGHT,
			};
			list.push({
				id: node.id,
				type: "threadCard",
				position: resolvedPositions.get(node.id) ?? { x: 0, y: 0 },
				initialWidth: CARD_WIDTH,
				initialHeight: CARD_HEIGHT,
				measured,
				selected: inspectedNodeId === node.id,
				data: {
					node,
					view,
					isDocked: graph.view.dockedNodeId === node.id,
					dropState,
					onQuickStart: handleQuickStart,
					onQuickDone: handleQuickDone,
					onQuickReopen: handleQuickReopen,
					onQuickEdit: handleQuickEdit,
					onQuickAddChild: handleQuickAddChild,
				},
			});
		}
		return list;
	}, [
		derivedViews,
		dropTarget,
		graph.view.dockedNodeId,
		handleQuickAddChild,
		handleQuickDone,
		handleQuickEdit,
		handleQuickReopen,
		handleQuickStart,
		inspectedNodeId,
		measuredDimensions,
		resolvedPositions,
		visibleNodes,
	]);

	const flowEdges = useMemo((): DependencyFlowEdge[] => {
		const visibleMap = new Map(visibleNodes.map((node) => [node.id, node]));
		const edges: DependencyFlowEdge[] = [];
		for (const targetNode of visibleNodes) {
			for (const depId of targetNode.dependsOn) {
				const sourceNode = visibleMap.get(depId);
				if (!sourceNode) {
					continue;
				}
				const edgeId = `dep:${sourceNode.id}->${targetNode.id}`;
				edges.push({
					id: edgeId,
					source: sourceNode.id,
					target: targetNode.id,
					type: "dependency",
					selected: selectedEdgeIds.has(edgeId),
					data: {
						tone: deriveEdgeTone(sourceNode, targetNode),
						onRemoveEdge: (src, dst) => {
							void removeDependency(src, dst);
						},
					},
				});
			}
		}
		return edges;
	}, [removeDependency, selectedEdgeIds, visibleNodes]);

	const handleNodesChange = useCallback((changes: NodeChange<ThreadFlowNode>[]) => {
		const posUpdates: Array<{ id: string; pos: NodePosition }> = [];
		const dimUpdates: Array<{ id: string; width: number; height: number }> = [];
		for (const change of changes) {
			if (change.type === "position" && change.position) {
				posUpdates.push({
					id: change.id,
					pos: { x: change.position.x, y: change.position.y },
				});
			} else if (
				change.type === "dimensions" &&
				change.dimensions &&
				change.dimensions.width > 0 &&
				change.dimensions.height > 0
			) {
				dimUpdates.push({
					id: change.id,
					width: change.dimensions.width,
					height: change.dimensions.height,
				});
			}
		}
		if (posUpdates.length > 0) {
			setPositionOverrides((prev) => {
				const next = new Map(prev);
				for (const item of posUpdates) {
					next.set(item.id, item.pos);
				}
				return next;
			});
		}
		if (dimUpdates.length > 0) {
			setMeasuredDimensions((prev) => {
				let changed = false;
				const next = new Map(prev);
				for (const item of dimUpdates) {
					const existing = prev.get(item.id);
					if (
						!existing ||
						Math.abs(existing.width - item.width) > 0.5 ||
						Math.abs(existing.height - item.height) > 0.5
					) {
						next.set(item.id, { width: item.width, height: item.height });
						changed = true;
					}
				}
				return changed ? next : prev;
			});
		}
	}, []);

	const handleEdgesChange = useCallback((changes: EdgeChange<DependencyFlowEdge>[]) => {
		setSelectedEdgeIds((prev) => {
			let changed = false;
			const next = new Set(prev);
			for (const change of changes) {
				if (change.type === "select") {
					if (change.selected && !next.has(change.id)) {
						next.add(change.id);
						changed = true;
					} else if (!change.selected && next.has(change.id)) {
						next.delete(change.id);
						changed = true;
					}
				} else if (change.type === "remove" && next.has(change.id)) {
					next.delete(change.id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, []);

	const persistLayoutForNodes = useCallback(
		async (nodesToLayout: readonly ThreadNode[]) => {
			if (nodesToLayout.length === 0) {
				return;
			}
			const fresh = computeDagrePositions(nodesToLayout);
			setPositionOverrides(fresh);
			window.requestAnimationFrame(() => {
				void fitView({ padding: 0.18, maxZoom: fitMaxZoomRef.current, duration: 220 });
			});
			await Promise.all(
				nodesToLayout.map((node) => {
					const nextPos = fresh.get(node.id);
					if (!nextPos) {
						return Promise.resolve();
					}
					const patch: UpdateNodeInput = { position: nextPos };
					return requestJson(
						`/api/nodes/${encodeURIComponent(node.id)}`,
						{ method: "PATCH", body: JSON.stringify(patch) },
						"Failed to persist layout",
					);
				}),
			);
		},
		[fitView, requestJson],
	);

	const handleNodeDrag = useCallback(
		(event: MouseEvent | TouchEvent, dragged: ThreadFlowNode) => {
			const match = findDropTargetNode(
				dragged.id,
				dragged.position,
				visibleNodes,
				graph.nodes,
				resolvedPositions,
			);
			if (!match) {
				setDropTarget((prev) => (prev === null ? prev : null));
				return;
			}
			const mode: "reparent" | "add" = "shiftKey" in event && event.shiftKey ? "add" : "reparent";
			setDropTarget((prev) =>
				prev && prev.nodeId === match.nodeId && prev.valid === match.valid && prev.mode === mode
					? prev
					: { ...match, mode },
			);
		},
		[graph.nodes, resolvedPositions, visibleNodes],
	);

	const handleNodeDragStop = useCallback(
		(event: MouseEvent | TouchEvent, dragged: ThreadFlowNode) => {
			const match = findDropTargetNode(
				dragged.id,
				dragged.position,
				visibleNodes,
				graph.nodes,
				resolvedPositions,
			);
			setDropTarget(null);

			if (match) {
				if (!match.valid) {
					setPositionOverrides((prev) => {
						const next = new Map(prev);
						next.delete(dragged.id);
						return next;
					});
					showToast("Cannot attach a thread under its own descendant", "error");
					return;
				}
				const draggedNode = graph.nodes.find((item) => item.id === dragged.id);
				const parentNode = graph.nodes.find((item) => item.id === match.nodeId);
				if (draggedNode && parentNode) {
					const addParent = "shiftKey" in event && event.shiftKey;
					const nextDependsOn = addParent
						? [...new Set([...draggedNode.dependsOn, parentNode.id])]
						: [parentNode.id];
					const unchanged =
						nextDependsOn.length === draggedNode.dependsOn.length &&
						nextDependsOn.every((depId, idx) => draggedNode.dependsOn[idx] === depId);
					if (unchanged) {
						setPositionOverrides((prev) => {
							const next = new Map(prev);
							next.delete(dragged.id);
							return next;
						});
						return;
					}
					const patch: UpdateNodeInput = { dependsOn: nextDependsOn };
					void requestJson(
						`/api/nodes/${encodeURIComponent(draggedNode.id)}`,
						{ method: "PATCH", body: JSON.stringify(patch) },
						"Failed to reorganize thread",
					).then(async ({ ok, raw }) => {
						if (!ok) {
							return;
						}
						const updatedGraph = parseGraphState(raw);
						const nodesForLayout = updatedGraph
							? updatedGraph.nodes
							: graph.nodes.map((item) =>
									item.id === draggedNode.id ? { ...item, dependsOn: nextDependsOn } : item,
								);
						await persistLayoutForNodes(nodesForLayout);
						showToast(
							addParent
								? `Linked "${draggedNode.title}" under "${parentNode.title}"`
								: `Moved "${draggedNode.title}" under "${parentNode.title}"`,
							"info",
						);
					});
					return;
				}
			}

			const rounded: NodePosition = {
				x: Math.round(dragged.position.x),
				y: Math.round(dragged.position.y),
			};
			setPositionOverrides((prev) => {
				const next = new Map(prev);
				next.set(dragged.id, rounded);
				return next;
			});
			const patch: UpdateNodeInput = { position: rounded };
			void requestJson(
				`/api/nodes/${encodeURIComponent(dragged.id)}`,
				{ method: "PATCH", body: JSON.stringify(patch) },
				"Failed to save node position",
			);
		},
		[graph.nodes, persistLayoutForNodes, requestJson, resolvedPositions, showToast, visibleNodes],
	);

	const handleMakeRoot = useCallback(
		async (nodeId: string) => {
			const target = graph.nodes.find((item) => item.id === nodeId);
			if (!target || target.dependsOn.length === 0) {
				return;
			}
			const { ok, raw } = await requestJson(
				`/api/nodes/${encodeURIComponent(nodeId)}`,
				{ method: "PATCH", body: JSON.stringify({ dependsOn: [] } satisfies UpdateNodeInput) },
				"Failed to make thread root",
			);
			if (ok) {
				const updatedGraph = parseGraphState(raw);
				if (updatedGraph) {
					await persistLayoutForNodes(updatedGraph.nodes);
				}
				showToast(`Promoted "${target.title}" to root HEAD`, "info");
			}
		},
		[graph.nodes, persistLayoutForNodes, requestJson, showToast],
	);

	const handleNodeClick = useCallback(
		(event: ReactMouseEvent, clicked: ThreadFlowNode) => {
			const target = clicked.data.node;
			if (target.blockId !== null) {
				setPanel({ kind: "closed" });
				if (event.detail <= 1) {
					void dockNode(target.id, true);
				}
				return;
			}
			setPanel({ kind: "inspect", nodeId: target.id });
		},
		[dockNode],
	);

	const handleNodeDoubleClick = useCallback(
		(_event: ReactMouseEvent, clicked: ThreadFlowNode) => {
			const target = clicked.data.node;
			if (target.blockId !== null) {
				setPanel({ kind: "closed" });
				void dockNode(target.id, true);
			} else if (target.status !== "done") {
				setPanel({ kind: "closed" });
				handleQuickStart(target.id);
			}
		},
		[dockNode, handleQuickStart],
	);

	const handleConnect = useCallback(
		(connection: Connection) => {
			if (!connection.source || !connection.target) {
				return;
			}
			const targetNode = graph.nodes.find((item) => item.id === connection.target);
			if (!targetNode) {
				return;
			}
			if (targetNode.dependsOn.includes(connection.source)) {
				return;
			}
			const patch: UpdateNodeInput = {
				dependsOn: [...targetNode.dependsOn, connection.source],
			};
			void requestJson(
				`/api/nodes/${encodeURIComponent(targetNode.id)}`,
				{ method: "PATCH", body: JSON.stringify(patch) },
				"Cannot connect dependency (cycle detected)",
			);
		},
		[graph.nodes, requestJson],
	);

	const handleEdgeClick = useCallback(
		(event: ReactMouseEvent, edge: DependencyFlowEdge) => {
			if (event.altKey || event.metaKey) {
				void removeDependency(edge.source, edge.target);
			}
		},
		[removeDependency],
	);

	const handleEdgeDoubleClick = useCallback(
		(_event: ReactMouseEvent, edge: DependencyFlowEdge) => {
			void removeDependency(edge.source, edge.target);
		},
		[removeDependency],
	);

	const handleEdgesDelete = useCallback(
		(deletedEdges: DependencyFlowEdge[]) => {
			for (const edge of deletedEdges) {
				void removeDependency(edge.source, edge.target);
			}
		},
		[removeDependency],
	);

	const handleAutoLayout = useCallback(async () => {
		await persistLayoutForNodes(graph.nodes);
	}, [graph.nodes, persistLayoutForNodes]);

	useEffect(() => {
		commandRuntimeRef.current = {
			graph,
			derivedViews,
			uiState: currentUiState,
			handleAutoLayout,
			fitView,
			dockNode,
			requestJson,
		};
	}, [currentUiState, derivedViews, dockNode, fitView, graph, handleAutoLayout, requestJson]);

	const handleCreateNode = useCallback(
		async (input: CreateNodeInput, startImmediately: boolean) => {
			setBusy(true);
			try {
				const created = await requestJson(
					"/api/nodes",
					{ method: "POST", body: JSON.stringify(input) },
					"Failed to create thread",
				);
				if (!created.ok) {
					return;
				}
				const createdId = parseMutationNodeId(created.raw);
				const createdGraph = parseGraphState(created.raw);
				const createdNode = createdId
					? createdGraph?.nodes.find((item) => item.id === createdId)
					: undefined;

				if (startImmediately && createdId && (!createdNode || createdNode.blockId === null)) {
					await requestJson(
						`/api/nodes/${encodeURIComponent(createdId)}/start?force=1`,
						{ method: "POST", body: JSON.stringify({}) },
						"Created draft, but failed to launch thread pane",
					);
				}

				if (createdId && startImmediately) {
					setPanel({ kind: "closed" });
					void dockNode(createdId, true);
				} else if (createdId) {
					setPanel({ kind: "inspect", nodeId: createdId });
				} else {
					setPanel({ kind: "closed" });
				}
			} finally {
				setBusy(false);
			}
		},
		[dockNode, requestJson],
	);

	const handleSaveDraft = useCallback(
		async (nodeId: string, patch: UpdateNodeInput): Promise<boolean> => {
			setBusy(true);
			try {
				const res = await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}`,
					{ method: "PATCH", body: JSON.stringify(patch) },
					"Failed to save draft",
				);
				if (res.ok) {
					showToast("Saved draft changes", "info");
				}
				return res.ok;
			} finally {
				setBusy(false);
			}
		},
		[requestJson, showToast],
	);

	const handleStartDraft = useCallback(
		async (nodeId: string, patch: UpdateNodeInput) => {
			setBusy(true);
			try {
				const saved = await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}`,
					{ method: "PATCH", body: JSON.stringify(patch) },
					"Failed to update draft before start",
				);
				if (!saved.ok) {
					return;
				}
				const started = await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}/start?force=1`,
					{ method: "POST", body: JSON.stringify({}) },
					"Failed to launch thread pane",
				);
				if (started.ok) {
					setPanel({ kind: "closed" });
					void dockNode(nodeId, true);
				}
			} finally {
				setBusy(false);
			}
		},
		[dockNode, requestJson],
	);

	const handleMarkDone = useCallback(
		async (nodeId: string, note: string) => {
			setBusy(true);
			try {
				const payload: MarkDoneInput = note.trim().length > 0 ? { note: note.trim() } : {};
				await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}/done`,
					{ method: "POST", body: JSON.stringify(payload) },
					"Failed to mark thread done",
				);
			} finally {
				setBusy(false);
			}
		},
		[requestJson],
	);

	const handleReopen = useCallback(
		async (nodeId: string) => {
			setBusy(true);
			try {
				await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}/reopen`,
					{ method: "POST", body: JSON.stringify({}) },
					"Failed to undo done flag",
				);
			} finally {
				setBusy(false);
			}
		},
		[requestJson],
	);

	const handleSaveNote = useCallback(
		async (nodeId: string, note: string) => {
			setBusy(true);
			try {
				const patch: UpdateNodeInput = { note };
				const res = await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}`,
					{ method: "PATCH", body: JSON.stringify(patch) },
					"Failed to save note",
				);
				if (res.ok) {
					showToast("Saved note", "info");
				}
			} finally {
				setBusy(false);
			}
		},
		[requestJson, showToast],
	);

	const handleChangeMode = useCallback(
		async (nodeId: string, mode: ThreadMode) => {
			setBusy(true);
			try {
				const patch: UpdateNodeInput = { mode };
				const res = await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}`,
					{ method: "PATCH", body: JSON.stringify(patch) },
					"Failed to update mode",
				);
				if (res.ok) {
					showToast(`Switched mode to ${mode}`, "info");
				}
			} finally {
				setBusy(false);
			}
		},
		[requestJson, showToast],
	);

	const handleSendMessage = useCallback(
		async (nodeId: string, message: string): Promise<boolean> => {
			const res = await requestJson(
				`/api/nodes/${encodeURIComponent(nodeId)}/send`,
				{ method: "POST", body: JSON.stringify({ message }) },
				"Failed to send message to agent pane",
			);
			if (res.ok) {
				showToast("Sent message to agent pane", "info");
			}
			return res.ok;
		},
		[requestJson, showToast],
	);

	const handleDeleteNode = useCallback(
		async (nodeId: string) => {
			setBusy(true);
			try {
				const res = await requestJson(
					`/api/nodes/${encodeURIComponent(nodeId)}`,
					{ method: "DELETE" },
					"Failed to delete thread",
				);
				if (res.ok) {
					setPanel((current) =>
						current.kind === "inspect" && current.nodeId === nodeId ? { kind: "closed" } : current,
					);
				}
			} finally {
				setBusy(false);
			}
		},
		[requestJson],
	);

	const inspectedNode = useMemo(
		() =>
			panel.kind === "inspect"
				? graph.nodes.find((item) => item.id === panel.nodeId)
				: undefined,
		[graph.nodes, panel],
	);
	const inspectedView = inspectedNode ? derivedViews.get(inspectedNode.id) : undefined;

	return (
		<div className="app-shell" data-layout={viewportMetrics.layoutMode}>
			<header className="topbar">
				<div className="topbar-left">
					<div className="brand-title">
						<span className="brand-glyph" />
						<span>Graph</span>
					</div>
					<select
						className="root-select"
						value={rootFilter}
						aria-label="Filter by root thread"
						onChange={(event) => {
							setRootFilter(event.target.value);
							window.requestAnimationFrame(() => {
								void fitView({ padding: 0.18, maxZoom: fitMaxZoomRef.current, duration: 220 });
							});
						}}
					>
						<option value="all">All roots ({rootNodes.length})</option>
						{rootNodes.map((rootNode) => {
							const rootView = derivedViews.get(rootNode.id);
							const prefix = rootView?.headerKind ?? "HEAD";
							return (
								<option key={rootNode.id} value={rootNode.id}>
									{prefix} · {rootNode.title}
								</option>
							);
						})}
					</select>
				</div>

				<div className="topbar-center">
					<div className="filter-pills" role="tablist" aria-label="Filter threads by status">
						{FILTER_PILLS.map((pill) => {
							const count = filterCounts[pill.key];
							const isActive = statusFilter === pill.key;
							const badgeTone = pill.badgeClass(count);
							return (
								<button
									key={pill.key}
									type="button"
									role="tab"
									aria-selected={isActive}
									className={[
										"filter-pill",
										isActive ? "is-active" : "",
										isActive ? pill.activeTone : "",
									]
										.filter(Boolean)
										.join(" ")}
									onClick={() => setStatusFilter(pill.key)}
								>
									<span>{pill.label}</span>
									<span
										className={["filter-count", badgeTone, count === 0 ? "is-zero" : ""]
											.filter(Boolean)
											.join(" ")}
									>
										{count}
									</span>
								</button>
							);
						})}
					</div>
				</div>

				<div className="topbar-right">
					{graph.view.dockedNodeId !== null && (
						<button
							type="button"
							className="btn-topbar btn-undock"
							onClick={() => void dockNode(null, false)}
						>
							Undock
						</button>
					)}
					<button
						type="button"
						className="btn-topbar"
						onClick={() => void handleAutoLayout()}
					>
						Auto-layout
					</button>
					<button
						type="button"
						className="btn-create-plus"
						title="New thread"
						aria-label="Create new thread"
						onClick={() => setPanel({ kind: "compose", dependsOn: [] })}
					>
						+
					</button>
				</div>
			</header>

			<main className="canvas-stage" ref={canvasStageRef}>
				<ReactFlow<ThreadFlowNode, DependencyFlowEdge>
					nodes={flowNodes}
					edges={flowEdges}
					nodeTypes={NODE_TYPES}
					edgeTypes={EDGE_TYPES}
					onNodesChange={handleNodesChange}
					onEdgesChange={handleEdgesChange}
					onNodeDrag={handleNodeDrag}
					onNodeDragStop={handleNodeDragStop}
					onNodeClick={handleNodeClick}
					onNodeDoubleClick={handleNodeDoubleClick}
					onConnect={handleConnect}
					onEdgeClick={handleEdgeClick}
					onEdgeDoubleClick={handleEdgeDoubleClick}
					onEdgesDelete={handleEdgesDelete}
					onBeforeDelete={async ({ edges }) => ({ nodes: [], edges })}
					deleteKeyCode={["Backspace", "Delete"]}
					onPaneClick={() => {
						setSelectedEdgeIds(new Set());
						if (panel.kind === "inspect") {
							setPanel({ kind: "closed" });
						}
					}}
					minZoom={0.08}
					maxZoom={1.75}
					fitView
					fitViewOptions={{ padding: 0.18, maxZoom: viewportMetrics.fitMaxZoom }}
					proOptions={{ hideAttribution: true }}
				>
					<Background
						variant={BackgroundVariant.Dots}
						gap={22}
						size={1.2}
						color="#27272a"
					/>
					<Controls position="bottom-left" showInteractive={false} />
				</ReactFlow>

				{graph.nodes.length === 0 && (
					<div className="empty-overlay">
						<div className="empty-card">
							<h2 className="empty-title">No threads in this graph yet</h2>
							<p className="empty-subtitle">
								Spawn detached Rex agent threads and wire upstream dependencies so child builds
								fan out automatically.
							</p>
							<button
								type="button"
								className="btn-empty-create"
								onClick={() => setPanel({ kind: "compose", dependsOn: [] })}
							>
								+ New root thread
							</button>
							<code className="empty-cli-hint">
								rex-graph add &quot;Title&quot; --agent claude --mode discuss
							</code>
						</div>
					</div>
				)}

				{panel.kind === "compose" && (
					<ComposerDrawer
						initialDependsOn={panel.dependsOn}
						allNodes={graph.nodes}
						defaultCwd={graph.defaultCwd}
						busy={busy}
						onClose={() => setPanel({ kind: "closed" })}
						onCreate={handleCreateNode}
					/>
				)}

				{panel.kind === "inspect" &&
					inspectedNode &&
					inspectedView &&
					(inspectedNode.blockId === null ? (
						<DraftEditorDrawer
							node={inspectedNode}
							view={inspectedView}
							allNodes={graph.nodes}
							defaultCwd={graph.defaultCwd}
							busy={busy}
							onClose={() => setPanel({ kind: "closed" })}
							onSave={handleSaveDraft}
							onStart={handleStartDraft}
							onAddChild={(nodeId) => setPanel({ kind: "compose", dependsOn: [nodeId] })}
							onDelete={handleDeleteNode}
						/>
					) : (
						<LiveInspectorDrawer
							node={inspectedNode}
							view={inspectedView}
							isDocked={graph.view.dockedNodeId === inspectedNode.id}
							allNodes={graph.nodes}
							busy={busy}
							onClose={() => setPanel({ kind: "closed" })}
							onFocusTerminal={(nodeId) => dockNode(nodeId, true)}
							onMarkDone={handleMarkDone}
							onReopen={handleReopen}
							onSaveNote={handleSaveNote}
							onChangeMode={handleChangeMode}
							onSendMessage={handleSendMessage}
							onRemoveDependency={removeDependency}
							onMakeRoot={handleMakeRoot}
							onAddChild={(nodeId) => setPanel({ kind: "compose", dependsOn: [nodeId] })}
							onDelete={handleDeleteNode}
						/>
					))}

				{toast && (
					<div
						className={`toast-banner ${toast.tone === "info" ? "toast-info" : ""}`}
						role="status"
					>
						{toast.message}
					</div>
				)}
			</main>

			<DevChatPanel
				sessionId={urlCtx.session}
				graph={graph}
				uiState={currentUiState}
				devChatState={devChatState}
				onDevChatStateChange={setDevChatState}
			/>
		</div>
	);
}

export function App() {
	return (
		<ReactFlowProvider>
			<GraphWorkspace />
		</ReactFlowProvider>
	);
}
