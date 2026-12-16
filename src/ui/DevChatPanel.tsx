import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ChangeEvent,
	type ClipboardEvent,
	type DragEvent,
	type FormEvent,
	type KeyboardEvent,
	type PointerEvent as ReactPointerEvent,
} from "react";
import type {
	DevChatActivityPhase,
	DevChatAttachment,
	DevChatEntry,
	DevChatImage,
	DevChatMessage,
	DevChatRequest,
	DevChatRunState,
	DevChatState,
	DevChatToolTrace,
	DevModelsResponse,
	GraphState,
	UiClientState,
} from "../types.js";
import { parseApiError } from "./layout.js";

export interface DevChatPanelProps {
	readonly sessionId: string;
	readonly graph: GraphState;
	readonly uiState: UiClientState;
	readonly devChatState: DevChatState;
	readonly onDevChatStateChange: (state: DevChatState) => void;
}

export const INITIAL_DEV_CHAT_STATE: DevChatState = {
	entries: [],
	opencodeSessionId: null,
	model: null,
	provider: "opencode",
	error: null,
	run: {
		running: false,
		phase: "starting",
		label: "",
		startedAt: null,
		streamingText: "",
		streamingTools: [],
	},
};

const MODEL_STORAGE_KEY = "rex-graph-dev-model";
const OPEN_STORAGE_KEY = "rex-graph-dev-open";
const POSITION_STORAGE_KEY = "rex-graph-dev-chat-position";
const MAX_PENDING_IMAGES = 6;
const VIEWPORT_MARGIN = 4;

interface AnchorPosition {
	readonly x: number;
	readonly y: number;
}

function clampAnchorPosition(x: number, y: number, width: number, height: number): AnchorPosition {
	const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
	const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
	return {
		x: Math.min(Math.max(VIEWPORT_MARGIN, x), maxX),
		y: Math.min(Math.max(VIEWPORT_MARGIN, y), maxY),
	};
}

const STARTER_PROMPTS: readonly string[] = [
	"Inspect the current card layout and suggest UI tweaks",
	"Make the thread cards slightly more compact in styles.css",
	"Add 3 mock draft threads to test edge layout",
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isActivityPhase(value: unknown): value is DevChatActivityPhase {
	return (
		value === "starting" ||
		value === "thinking" ||
		value === "working" ||
		value === "tool" ||
		value === "generating"
	);
}

function parseToolTrace(value: unknown): DevChatToolTrace | null {
	if (!isRecord(value) || typeof value.name !== "string") {
		return null;
	}
	const args = isRecord(value.args) ? value.args : {};
	const isError = typeof value.isError === "boolean" ? value.isError : undefined;
	return {
		name: value.name,
		args,
		result: value.result,
		...(isError !== undefined ? { isError } : {}),
	};
}

function parseAttachment(value: unknown): DevChatAttachment | null {
	if (
		!isRecord(value) ||
		typeof value.name !== "string" ||
		typeof value.mimeType !== "string" ||
		typeof value.url !== "string"
	) {
		return null;
	}
	return { name: value.name, mimeType: value.mimeType, url: value.url };
}

function parseDevChatEntry(value: unknown): DevChatEntry | null {
	if (
		!isRecord(value) ||
		typeof value.id !== "number" ||
		typeof value.content !== "string" ||
		typeof value.createdAt !== "number"
	) {
		return null;
	}
	if (value.role === "user") {
		const images: DevChatAttachment[] = [];
		if (Array.isArray(value.images)) {
			for (const item of value.images) {
				const parsed = parseAttachment(item);
				if (parsed) {
					images.push(parsed);
				}
			}
		}
		return {
			id: value.id,
			role: "user",
			content: value.content,
			images,
			createdAt: value.createdAt,
		};
	}
	if (value.role === "assistant") {
		const toolCalls: DevChatToolTrace[] = [];
		if (Array.isArray(value.toolCalls)) {
			for (const item of value.toolCalls) {
				const parsed = parseToolTrace(item);
				if (parsed) {
					toolCalls.push(parsed);
				}
			}
		}
		return {
			id: value.id,
			role: "assistant",
			content: value.content,
			toolCalls,
			createdAt: value.createdAt,
		};
	}
	return null;
}

export function parseDevChatState(value: unknown): DevChatState | null {
	if (!isRecord(value) || !Array.isArray(value.entries) || !isRecord(value.run)) {
		return null;
	}
	const entries: DevChatEntry[] = [];
	for (const item of value.entries) {
		const parsed = parseDevChatEntry(item);
		if (parsed) {
			entries.push(parsed);
		}
	}
	const rawRun = value.run;
	const streamingTools: DevChatToolTrace[] = [];
	if (Array.isArray(rawRun.streamingTools)) {
		for (const item of rawRun.streamingTools) {
			const parsed = parseToolTrace(item);
			if (parsed) {
				streamingTools.push(parsed);
			}
		}
	}
	const run: DevChatRunState = {
		running: rawRun.running === true,
		phase: isActivityPhase(rawRun.phase) ? rawRun.phase : "starting",
		label: typeof rawRun.label === "string" ? rawRun.label : "",
		startedAt: typeof rawRun.startedAt === "number" ? rawRun.startedAt : null,
		streamingText: typeof rawRun.streamingText === "string" ? rawRun.streamingText : "",
		streamingTools,
	};
	return {
		entries,
		opencodeSessionId:
			typeof value.opencodeSessionId === "string" && value.opencodeSessionId.length > 0
				? value.opencodeSessionId
				: null,
		model: typeof value.model === "string" && value.model.length > 0 ? value.model : null,
		provider:
			typeof value.provider === "string" && value.provider.length > 0 ? value.provider : null,
		error: typeof value.error === "string" && value.error.length > 0 ? value.error : null,
		run,
	};
}

function readFileAsImage(file: File): Promise<DevChatImage | null> {
	if (!file.type.startsWith("image/")) {
		return Promise.resolve(null);
	}
	return new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () => {
			if (typeof reader.result === "string") {
				resolve({
					name: file.name || `screenshot-${Date.now()}.png`,
					mimeType: file.type || "image/png",
					dataUrl: reader.result,
				});
			} else {
				resolve(null);
			}
		};
		reader.onerror = () => resolve(null);
		reader.readAsDataURL(file);
	});
}

function readStoredModel(): string {
	try {
		return window.localStorage.getItem(MODEL_STORAGE_KEY) ?? "";
	} catch {
		return "";
	}
}

function writeStoredModel(model: string): void {
	try {
		if (model) {
			window.localStorage.setItem(MODEL_STORAGE_KEY, model);
		}
	} catch {
		return;
	}
}

function readStoredOpen(): boolean {
	try {
		return window.localStorage.getItem(OPEN_STORAGE_KEY) === "1";
	} catch {
		return false;
	}
}

function writeStoredOpen(open: boolean): void {
	try {
		window.localStorage.setItem(OPEN_STORAGE_KEY, open ? "1" : "0");
	} catch {
		return;
	}
}

function readStoredPosition(): AnchorPosition | null {
	try {
		const raw = window.localStorage.getItem(POSITION_STORAGE_KEY);
		if (!raw) {
			return null;
		}
		const parsed: unknown = JSON.parse(raw);
		if (
			!isRecord(parsed) ||
			typeof parsed.x !== "number" ||
			!Number.isFinite(parsed.x) ||
			typeof parsed.y !== "number" ||
			!Number.isFinite(parsed.y)
		) {
			return null;
		}
		return { x: parsed.x, y: parsed.y };
	} catch {
		return null;
	}
}

function writeStoredPosition(position: AnchorPosition): void {
	try {
		window.localStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(position));
	} catch {
		return;
	}
}

function parseDevModelsResponse(value: unknown): DevModelsResponse | null {
	if (!isRecord(value) || !Array.isArray(value.models) || typeof value.defaultModel !== "string") {
		return null;
	}
	const models = value.models.filter((item): item is string => typeof item === "string");
	return { models, defaultModel: value.defaultModel };
}

function groupModelsByProvider(models: readonly string[]): Array<{ provider: string; items: string[] }> {
	const grouped = new Map<string, string[]>();
	for (const full of models) {
		const slash = full.indexOf("/");
		const provider = slash > 0 ? full.slice(0, slash) : "other";
		const list = grouped.get(provider);
		if (list) {
			list.push(full);
		} else {
			grouped.set(provider, [full]);
		}
	}
	return [...grouped.entries()].map(([provider, items]) => ({ provider, items }));
}

function summarizeToolCalls(toolCalls: readonly DevChatToolTrace[]): string {
	const countLabel = `${toolCalls.length} ${toolCalls.length === 1 ? "tool" : "tools"}`;
	const names = toolCalls.map((trace) => `${trace.name}${trace.isError ? " (error)" : ""}`);
	return `${countLabel} · ${names.join(", ")}`;
}

function truncateLabel(value: string, maxLength: number): string {
	return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function buildContextSummary(graph: GraphState, uiState: UiClientState): string {
	const countLabel = `${graph.nodes.length} ${graph.nodes.length === 1 ? "thread" : "threads"}`;
	const filterLabel = `filter ${uiState.statusFilter}`;
	let focusLabel = "no selection";
	if (uiState.panel.kind === "inspect") {
		const inspectedId = uiState.panel.nodeId;
		const node = graph.nodes.find((item) => item.id === inspectedId);
		focusLabel = `inspecting ${truncateLabel(node?.title ?? inspectedId, 26)}`;
	} else if (uiState.panel.kind === "compose") {
		focusLabel = "composer open";
	} else if (graph.view.dockedNodeId !== null) {
		const dockedId = graph.view.dockedNodeId;
		const node = graph.nodes.find((item) => item.id === dockedId);
		focusLabel = `docked ${truncateLabel(node?.title ?? dockedId, 26)}`;
	}
	return `${countLabel} · ${filterLabel} · ${focusLabel}`;
}

export function DevChatPanel({
	sessionId,
	graph,
	uiState,
	devChatState,
	onDevChatStateChange,
}: DevChatPanelProps) {
	const [expanded, setExpanded] = useState<boolean>(() => readStoredOpen());
	const [input, setInput] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [localError, setLocalError] = useState<string | null>(null);
	const [models, setModels] = useState<readonly string[]>([]);
	const [selectedModel, setSelectedModel] = useState<string>(
		() => devChatState.model ?? readStoredModel(),
	);
	const [pendingImages, setPendingImages] = useState<readonly DevChatImage[]>([]);
	const [dragging, setDragging] = useState(false);
	const [elapsedSec, setElapsedSec] = useState<number>(0);
	const [anchorPosition, setAnchorPosition] = useState<AnchorPosition | null>(() =>
		readStoredPosition(),
	);
	const [pillDragging, setPillDragging] = useState(false);

	const pendingImagesRef = useRef<readonly DevChatImage[]>(pendingImages);
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const mountedRef = useRef(true);
	const modelsLoadedRef = useRef(false);
	const messagesEndRef = useRef<HTMLDivElement | null>(null);
	const anchorRef = useRef<HTMLDivElement | null>(null);
	const latestAnchorPositionRef = useRef<AnchorPosition | null>(anchorPosition);
	const pillDragRef = useRef<{
		pointerId: number;
		startX: number;
		startY: number;
		offsetX: number;
		offsetY: number;
		moved: boolean;
	} | null>(null);
	const suppressPillClickRef = useRef(false);

	const { entries, provider, opencodeSessionId, run } = devChatState;
	const loading = run.running || submitting;
	const activityPhase: DevChatActivityPhase = run.running ? run.phase : "starting";
	const activityLabel = run.running && run.label ? run.label : "Starting opencode…";
	const error = localError ?? devChatState.error;
	const drawerOpen = uiState.panel.kind !== "closed";

	const updateExpanded = useCallback((next: boolean) => {
		setExpanded(next);
		writeStoredOpen(next);
	}, []);

	const updateAnchorPosition = useCallback((next: AnchorPosition | null) => {
		latestAnchorPositionRef.current = next;
		setAnchorPosition(next);
	}, []);

	const keepAnchorInViewport = useCallback(() => {
		const current = latestAnchorPositionRef.current;
		const element = anchorRef.current;
		if (!current || !element) {
			return;
		}
		const next = clampAnchorPosition(
			current.x,
			current.y,
			element.offsetWidth,
			element.offsetHeight,
		);
		if (next.x !== current.x || next.y !== current.y) {
			updateAnchorPosition(next);
			writeStoredPosition(next);
		}
	}, [updateAnchorPosition]);

	useEffect(() => {
		const timer = window.requestAnimationFrame(keepAnchorInViewport);
		window.addEventListener("resize", keepAnchorInViewport);
		return () => {
			window.cancelAnimationFrame(timer);
			window.removeEventListener("resize", keepAnchorInViewport);
		};
	}, [drawerOpen, expanded, keepAnchorInViewport]);

	const handlePillPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
		if (event.pointerType === "mouse" && event.button !== 0) {
			return;
		}
		const element = anchorRef.current;
		if (!element) {
			return;
		}
		const rect = element.getBoundingClientRect();
		pillDragRef.current = {
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			offsetX: event.clientX - rect.left,
			offsetY: event.clientY - rect.top,
			moved: false,
		};
		suppressPillClickRef.current = false;
		try {
			event.currentTarget.setPointerCapture(event.pointerId);
		} catch {
			// Pointer capture is best-effort for synthetic or cancelled pointers.
		}
	};

	const handlePillPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
		const drag = pillDragRef.current;
		if (!drag || drag.pointerId !== event.pointerId) {
			return;
		}
		const dx = event.clientX - drag.startX;
		const dy = event.clientY - drag.startY;
		if (!drag.moved && Math.hypot(dx, dy) < 4) {
			return;
		}
		if (!drag.moved) {
			drag.moved = true;
			setPillDragging(true);
		}
		const element = anchorRef.current;
		const next = clampAnchorPosition(
			event.clientX - drag.offsetX,
			event.clientY - drag.offsetY,
			element?.offsetWidth ?? 0,
			element?.offsetHeight ?? 0,
		);
		updateAnchorPosition(next);
	};

	const finishPillDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
		const drag = pillDragRef.current;
		if (!drag || drag.pointerId !== event.pointerId) {
			return;
		}
		pillDragRef.current = null;
		setPillDragging(false);
		try {
			if (event.currentTarget.hasPointerCapture(event.pointerId)) {
				event.currentTarget.releasePointerCapture(event.pointerId);
			}
		} catch {
			// Ignore capture release errors for cancelled pointers.
		}
		if (drag.moved) {
			suppressPillClickRef.current = event.type === "pointerup";
			const latest = latestAnchorPositionRef.current;
			if (latest) {
				writeStoredPosition(latest);
			}
		}
	};

	const handlePillClick = () => {
		if (suppressPillClickRef.current) {
			suppressPillClickRef.current = false;
			return;
		}
		updateExpanded(true);
	};

	useEffect(() => {
		if (devChatState.model && devChatState.model !== selectedModel) {
			setSelectedModel(devChatState.model);
			writeStoredModel(devChatState.model);
		}
	}, [devChatState.model, selectedModel]);

	useEffect(() => {
		if (!run.running || run.startedAt === null) {
			setElapsedSec(0);
			return;
		}
		const startedAt = run.startedAt;
		const tick = () => {
			setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
		};
		tick();
		const interval = window.setInterval(tick, 1000);
		return () => window.clearInterval(interval);
	}, [run.running, run.startedAt]);

	useEffect(() => {
		pendingImagesRef.current = pendingImages;
	}, [pendingImages]);

	const addImageFiles = useCallback(async (files: readonly File[]) => {
		const imageFiles = files.filter((file) => file.type.startsWith("image/"));
		if (imageFiles.length === 0) {
			return;
		}
		const decoded = await Promise.all(imageFiles.map((file) => readFileAsImage(file)));
		const valid = decoded.filter((item): item is DevChatImage => item !== null);
		if (valid.length === 0 || !mountedRef.current) {
			return;
		}
		setPendingImages((prev) => [...prev, ...valid].slice(0, MAX_PENDING_IMAGES));
	}, []);

	useEffect(() => {
		if (!expanded || modelsLoadedRef.current) {
			return;
		}
		modelsLoadedRef.current = true;
		void (async () => {
			try {
				const res = await fetch("/api/dev/models");
				if (!res.ok || !mountedRef.current) {
					return;
				}
				const parsed = parseDevModelsResponse(await res.json());
				if (!parsed || !mountedRef.current) {
					return;
				}
				setModels(parsed.models);
				setSelectedModel((current) => {
					if (current && parsed.models.includes(current)) {
						return current;
					}
					const next = parsed.defaultModel || parsed.models[0] || "";
					if (next) {
						writeStoredModel(next);
					}
					return next;
				});
			} catch {
				modelsLoadedRef.current = false;
			}
		})();
	}, [expanded]);

	const modelGroups = useMemo(() => groupModelsByProvider(models), [models]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (expanded) {
			messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
		}
	}, [activityLabel, entries, error, expanded, loading, run.streamingText, run.streamingTools]);

	const contextSummary = useMemo(
		() => buildContextSummary(graph, uiState),
		[graph, uiState],
	);

	const handleModelChange = (nextModel: string) => {
		setSelectedModel(nextModel);
		writeStoredModel(nextModel);
		void fetch("/api/dev/chat", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: nextModel }),
		})
			.then(async (res) => {
				if (!res.ok) {
					return;
				}
				const parsed = parseDevChatState(await res.json());
				if (parsed && mountedRef.current) {
					onDevChatStateChange(parsed);
				}
			})
			.catch(() => undefined);
	};

	const sendPrompt = useCallback(
		async (rawText: string) => {
			const trimmed = rawText.trim();
			const attachedImages = pendingImagesRef.current;
			if ((trimmed.length === 0 && attachedImages.length === 0) || loading) {
				return;
			}
			const effectiveContent =
				trimmed.length > 0
					? trimmed
					: attachedImages.length === 1
						? "Inspect the attached image."
						: `Inspect the ${attachedImages.length} attached images.`;

			setInput("");
			pendingImagesRef.current = [];
			setPendingImages([]);
			setLocalError(null);
			setSubmitting(true);

			const messages: DevChatMessage[] = [
				...entries.map((entry) => ({
					role: entry.role,
					content: entry.content,
				})),
				{
					role: "user",
					content: effectiveContent,
				},
			];
			const requestBody: DevChatRequest = {
				messages,
				uiState: {
					...uiState,
					updatedAt: Date.now(),
				},
				...(selectedModel ? { model: selectedModel } : {}),
				...(opencodeSessionId ? { opencodeSessionId } : {}),
				...(attachedImages.length > 0 ? { images: attachedImages } : {}),
			};

			try {
				const response = await fetch(
					`/api/dev/chat?session=${encodeURIComponent(sessionId)}`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(requestBody),
					},
				);
				if (!mountedRef.current) {
					return;
				}
				if (!response.ok && response.status !== 499) {
					const errText = await response.text();
					let errRaw: unknown = null;
					try {
						errRaw = errText.trim() ? JSON.parse(errText) : null;
					} catch {
						errRaw = null;
					}
					setLocalError(parseApiError(errRaw, `Dev chat failed (${response.status})`));
				}
			} catch (err) {
				if (mountedRef.current) {
					setLocalError(err instanceof Error ? err.message : "Network error talking to Dev AI");
				}
			} finally {
				if (mountedRef.current) {
					setSubmitting(false);
				}
			}
		},
		[entries, loading, opencodeSessionId, selectedModel, sessionId, uiState],
	);

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		void sendPrompt(input);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			void sendPrompt(input);
		}
	};

	const handleStop = () => {
		void fetch("/api/dev/chat/stop", { method: "POST" })
			.then(async (res) => {
				if (!res.ok) {
					return;
				}
				const parsed = parseDevChatState(await res.json());
				if (parsed && mountedRef.current) {
					onDevChatStateChange(parsed);
				}
			})
			.catch(() => undefined);
	};

	const handleClear = () => {
		pendingImagesRef.current = [];
		setPendingImages([]);
		setLocalError(null);
		void fetch("/api/dev/chat", { method: "DELETE" })
			.then(async (res) => {
				if (!res.ok) {
					return;
				}
				const parsed = parseDevChatState(await res.json());
				if (parsed && mountedRef.current) {
					onDevChatStateChange(parsed);
				}
			})
			.catch(() => undefined);
	};

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const files: File[] = [];
		for (const item of Array.from(event.clipboardData.items)) {
			if (item.kind === "file" && item.type.startsWith("image/")) {
				const file = item.getAsFile();
				if (file) {
					files.push(file);
				}
			}
		}
		if (files.length > 0) {
			event.preventDefault();
			void addImageFiles(files);
		}
	};

	const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const list = event.target.files ? Array.from(event.target.files) : [];
		event.target.value = "";
		if (list.length > 0) {
			void addImageFiles(list);
		}
	};

	const handleDragOver = (event: DragEvent<HTMLElement>) => {
		if (Array.from(event.dataTransfer.types).includes("Files")) {
			event.preventDefault();
			setDragging(true);
		}
	};

	const handleDragLeave = (event: DragEvent<HTMLElement>) => {
		if (event.currentTarget === event.target) {
			setDragging(false);
		}
	};

	const handleDrop = (event: DragEvent<HTMLElement>) => {
		event.preventDefault();
		setDragging(false);
		const files = Array.from(event.dataTransfer.files);
		if (files.length > 0) {
			void addImageFiles(files);
		}
	};

	const removePendingImage = (index: number) => {
		setPendingImages((prev) => prev.filter((_, idx) => idx !== index));
	};

	return (
		<div
			ref={anchorRef}
			className={`dev-chat-anchor ${drawerOpen ? "has-drawer-open" : ""}`}
			style={
				anchorPosition
					? {
							left: `${anchorPosition.x}px`,
							top: `${anchorPosition.y}px`,
							right: "auto",
							bottom: "auto",
						}
					: undefined
			}
		>
			{!expanded ? (
				<button
					type="button"
					className={`dev-chat-pill ${loading ? "is-busy" : ""} ${
						pillDragging ? "is-dragging" : ""
					}`}
					title="Drag to move · click to open"
					onPointerDown={handlePillPointerDown}
					onPointerMove={handlePillPointerMove}
					onPointerUp={finishPillDrag}
					onPointerCancel={finishPillDrag}
					onClick={handlePillClick}
					aria-label="Open Dev AI chat (drag to move)"
				>
					<span
						className={`dev-chat-dot ${loading ? `is-pulsing phase-${activityPhase}` : ""}`}
						aria-hidden="true"
					/>
					<span className="dev-chat-pill-label">
						{loading ? activityLabel : "Dev AI"}
					</span>
					<span className="dev-chat-pill-sep" aria-hidden="true">
						·
					</span>
					<span className="dev-chat-pill-count">
						{loading ? `${elapsedSec}s` : graph.nodes.length}
					</span>
				</button>
			) : (
				<section
					className={`dev-chat-card ${dragging ? "is-dragging" : ""}`}
					aria-label="Dev AI chat"
					onDragOver={handleDragOver}
					onDragLeave={handleDragLeave}
					onDrop={handleDrop}
				>
					<header className="dev-chat-header">
						<div className="dev-chat-header-left">
							<span className="dev-chat-dot" aria-hidden="true" />
							<span className="dev-chat-title">Dev AI</span>
							<span className="dev-chat-dev-pill">DEV</span>
							{provider && <span className="dev-chat-provider-pill">{provider}</span>}
						</div>
						<div className="dev-chat-header-actions">
							<button
								type="button"
								className="dev-chat-clear"
								disabled={entries.length === 0 && error === null && !loading}
								onClick={handleClear}
							>
								Clear
							</button>
							<button
								type="button"
								className="btn-close"
								onClick={() => updateExpanded(false)}
								aria-label="Collapse Dev AI chat"
							>
								×
							</button>
						</div>
					</header>

					<div className="dev-chat-modelbar">
						<label className="dev-chat-model-label" htmlFor="dev-chat-model-select">
							Model
						</label>
						<select
							id="dev-chat-model-select"
							className="dev-chat-model-select"
							value={selectedModel}
							disabled={loading || models.length === 0}
							onChange={(event) => handleModelChange(event.target.value)}
						>
							{models.length === 0 ? (
								<option value="">Loading opencode models…</option>
							) : (
								modelGroups.map((group) => (
									<optgroup key={group.provider} label={group.provider}>
										{group.items.map((item) => (
											<option key={item} value={item}>
												{item.slice(group.provider.length + 1) || item}
											</option>
										))}
									</optgroup>
								))
							)}
						</select>
					</div>

					<div className="dev-chat-context" title={`Context: ${contextSummary}`}>
						Context: {contextSummary}
					</div>

					<div className="dev-chat-messages">
						{entries.length === 0 ? (
							<div className="dev-chat-empty">
								<p className="dev-chat-empty-text">
									Iterate on the rex-graph UI and code directly with opencode + live app state.
								</p>
								<div className="dev-chat-starters">
									{STARTER_PROMPTS.map((prompt) => (
										<button
											key={prompt}
											type="button"
											className="dev-chat-starter"
											disabled={loading}
											onClick={() => void sendPrompt(prompt)}
										>
											{prompt}
										</button>
									))}
								</div>
							</div>
						) : (
							entries.map((entry) =>
								entry.role === "user" ? (
									<div key={entry.id} className="dev-chat-row role-user">
										<div className="dev-chat-bubble bubble-user">
											{entry.images.length > 0 && (
												<div className="dev-chat-bubble-images">
													{entry.images.map((img, imgIdx) => (
														<img
															key={`${entry.id}-img-${imgIdx}`}
															src={img.url}
															alt={img.name}
															className="dev-chat-bubble-thumb"
														/>
													))}
												</div>
											)}
											<span>{entry.content}</span>
										</div>
									</div>
								) : (
									<div key={entry.id} className="dev-chat-row role-assistant">
										{entry.toolCalls.length > 0 && (
											<div
												className={`dev-chat-tool-line ${
													entry.toolCalls.some((trace) => trace.isError) ? "is-error" : ""
												}`}
												title={summarizeToolCalls(entry.toolCalls)}
											>
												<span className="dev-chat-tool-dot" aria-hidden="true" />
												<span className="dev-chat-tool-line-text">
													{summarizeToolCalls(entry.toolCalls)}
												</span>
											</div>
										)}
										<div className="dev-chat-bubble bubble-assistant">{entry.content}</div>
									</div>
								),
							)
						)}

						{loading && (
							<div className="dev-chat-row role-assistant dev-chat-live-row">
								{run.streamingText.length > 0 && (
									<div className="dev-chat-bubble bubble-assistant bubble-streaming">
										{run.streamingText}
									</div>
								)}
								<div className={`dev-chat-activity phase-${activityPhase}`} role="status">
									<span className="dev-chat-activity-dot" aria-hidden="true" />
									<span className="dev-chat-activity-label">{activityLabel}</span>
									<span className="dev-chat-activity-time">{elapsedSec}s</span>
								</div>
							</div>
						)}
						{error && (
							<div className="dev-chat-error" role="alert">
								{error}
							</div>
						)}
						<div ref={messagesEndRef} />
					</div>

					{pendingImages.length > 0 && (
						<div className="dev-chat-attachments" aria-label="Attached images">
							{pendingImages.map((img, index) => (
								<div key={`${img.name}-${index}`} className="dev-chat-thumb-wrap">
									<img src={img.dataUrl} alt={img.name} className="dev-chat-thumb" />
									<button
										type="button"
										className="dev-chat-thumb-remove"
										aria-label={`Remove ${img.name}`}
										onClick={() => removePendingImage(index)}
									>
										×
									</button>
								</div>
							))}
						</div>
					)}

					<form className="dev-chat-composer" onSubmit={handleSubmit}>
						<input
							ref={fileInputRef}
							type="file"
							accept="image/*"
							multiple
							hidden
							onChange={handleFileChange}
						/>
						<button
							type="button"
							className="dev-chat-attach"
							title="Attach image (or paste / drop)"
							aria-label="Attach image"
							disabled={loading || pendingImages.length >= MAX_PENDING_IMAGES}
							onClick={() => fileInputRef.current?.click()}
						>
							Img
						</button>
						<textarea
							className="dev-chat-input"
							rows={2}
							value={input}
							disabled={loading}
							spellCheck={false}
							autoCorrect="off"
							autoCapitalize="off"
							onChange={(event) => setInput(event.target.value)}
							onKeyDown={handleKeyDown}
							onPaste={handlePaste}
							placeholder="Edit UI, paste screenshot, or drop image…"
						/>
						{loading ? (
							<button
								type="button"
								className="dev-chat-stop"
								onClick={handleStop}
							>
								Stop
							</button>
						) : (
							<button
								type="submit"
								className="dev-chat-send"
								disabled={input.trim().length === 0 && pendingImages.length === 0}
							>
								Send
							</button>
						)}
					</form>
				</section>
			)}
		</div>
	);
}
