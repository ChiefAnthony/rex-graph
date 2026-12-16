import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type FormEvent,
	type KeyboardEvent,
} from "react";
import type {
	DevChatMessage,
	DevChatRequest,
	DevChatResponse,
	DevChatToolTrace,
	GraphState,
	UiClientState,
} from "../types.js";
import { parseApiError, parseGraphState } from "./layout.js";

export interface DevChatPanelProps {
	readonly sessionId: string;
	readonly graph: GraphState;
	readonly uiState: UiClientState;
	readonly onGraphUpdate: (graph: GraphState) => void;
}

type ChatEntry =
	| {
			readonly id: number;
			readonly role: "user";
			readonly content: string;
	  }
	| {
			readonly id: number;
			readonly role: "assistant";
			readonly content: string;
			readonly toolCalls: readonly DevChatToolTrace[];
	  };

const STARTER_PROMPTS: readonly string[] = [
	"Summarize blocked threads",
	"Add a 2-step draft plan",
	"Filter to Needs you and fit view",
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

function parseDevChatResponse(value: unknown): DevChatResponse | null {
	if (!isRecord(value)) {
		return null;
	}
	const { reply, provider, toolCalls, graph } = value;
	if (typeof reply !== "string" || typeof provider !== "string" || !Array.isArray(toolCalls)) {
		return null;
	}
	const parsedGraph = parseGraphState(graph);
	if (!parsedGraph) {
		return null;
	}
	const parsedToolCalls: DevChatToolTrace[] = [];
	for (const item of toolCalls) {
		const parsed = parseToolTrace(item);
		if (parsed) {
			parsedToolCalls.push(parsed);
		}
	}
	return {
		reply,
		provider,
		toolCalls: parsedToolCalls,
		graph: parsedGraph,
	};
}

function formatJsonBlock(value: unknown): string {
	if (value === undefined) {
		return "undefined";
	}
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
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
	onGraphUpdate,
}: DevChatPanelProps) {
	const [expanded, setExpanded] = useState(false);
	const [entries, setEntries] = useState<readonly ChatEntry[]>([]);
	const [input, setInput] = useState("");
	const [loading, setLoading] = useState(false);
	const [provider, setProvider] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const entryCounterRef = useRef(0);
	const entriesRef = useRef<readonly ChatEntry[]>(entries);
	const mountedRef = useRef(true);
	const messagesEndRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		entriesRef.current = entries;
	}, [entries]);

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
	}, [entries, error, expanded, loading]);

	const contextSummary = useMemo(
		() => buildContextSummary(graph, uiState),
		[graph, uiState],
	);

	const sendPrompt = useCallback(
		async (rawText: string) => {
			const trimmed = rawText.trim();
			if (trimmed.length === 0 || loading) {
				return;
			}
			entryCounterRef.current += 1;
			const userEntry: ChatEntry = {
				id: entryCounterRef.current,
				role: "user",
				content: trimmed,
			};
			const nextEntries = [...entriesRef.current, userEntry];
			entriesRef.current = nextEntries;
			setEntries(nextEntries);
			setInput("");
			setError(null);
			setLoading(true);

			const messages: DevChatMessage[] = nextEntries.map((entry) => ({
				role: entry.role,
				content: entry.content,
			}));
			const requestBody: DevChatRequest = {
				messages,
				uiState: {
					...uiState,
					updatedAt: Date.now(),
				},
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
				const text = await response.text();
				let raw: unknown = null;
				if (text.trim().length > 0) {
					try {
						raw = JSON.parse(text);
					} catch {
						raw = null;
					}
				}
				if (!mountedRef.current) {
					return;
				}
				if (!response.ok) {
					setError(parseApiError(raw, `Dev chat failed (${response.status})`));
					return;
				}
				const parsed = parseDevChatResponse(raw);
				if (!parsed) {
					setError("Unexpected response format from /api/dev/chat");
					return;
				}
				onGraphUpdate(parsed.graph);
				setProvider(parsed.provider);
				entryCounterRef.current += 1;
				const assistantEntry: ChatEntry = {
					id: entryCounterRef.current,
					role: "assistant",
					content: parsed.reply,
					toolCalls: parsed.toolCalls,
				};
				const updated = [...entriesRef.current, assistantEntry];
				entriesRef.current = updated;
				setEntries(updated);
			} catch (err) {
				if (mountedRef.current) {
					setError(err instanceof Error ? err.message : "Network error talking to Dev AI");
				}
			} finally {
				if (mountedRef.current) {
					setLoading(false);
				}
			}
		},
		[loading, onGraphUpdate, sessionId, uiState],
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

	const handleClear = () => {
		entriesRef.current = [];
		setEntries([]);
		setError(null);
		setProvider(null);
	};

	const drawerOpen = uiState.panel.kind !== "closed";

	return (
		<div className={`dev-chat-anchor ${drawerOpen ? "has-drawer-open" : ""}`}>
			{!expanded ? (
				<button
					type="button"
					className="dev-chat-pill"
					onClick={() => setExpanded(true)}
					aria-label="Open Dev AI chat"
				>
					<span className="dev-chat-dot" aria-hidden="true" />
					<span className="dev-chat-pill-label">Dev AI</span>
					<span className="dev-chat-pill-sep" aria-hidden="true">
						·
					</span>
					<span className="dev-chat-pill-count">{graph.nodes.length}</span>
				</button>
			) : (
				<section className="dev-chat-card" aria-label="Dev AI chat">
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
								disabled={loading || (entries.length === 0 && error === null)}
								onClick={handleClear}
							>
								Clear
							</button>
							<button
								type="button"
								className="btn-close"
								onClick={() => setExpanded(false)}
								aria-label="Collapse Dev AI chat"
							>
								×
							</button>
						</div>
					</header>

					<div className="dev-chat-context" title={`Context: ${contextSummary}`}>
						Context: {contextSummary}
					</div>

					<div className="dev-chat-messages">
						{entries.length === 0 ? (
							<div className="dev-chat-empty">
								<p className="dev-chat-empty-text">
									Inspect the live graph, mutate threads, or trigger UI controls.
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
										<div className="dev-chat-bubble bubble-user">{entry.content}</div>
									</div>
								) : (
									<div key={entry.id} className="dev-chat-row role-assistant">
										{entry.toolCalls.length > 0 && (
											<div className="dev-chat-tools">
												{entry.toolCalls.map((trace, index) => (
													<details
														key={`${entry.id}-${trace.name}-${index}`}
														className={`dev-chat-tool ${trace.isError ? "is-error" : ""}`}
													>
														<summary className="dev-chat-tool-summary">
															<span className="dev-chat-tool-dot" aria-hidden="true" />
															<span className="dev-chat-tool-name">{trace.name}</span>
															{trace.isError && <span className="dev-chat-tool-err">error</span>}
														</summary>
														<div className="dev-chat-tool-body">
															<div className="dev-chat-tool-section">
																<span className="dev-chat-tool-label">Args</span>
																<pre className="dev-chat-tool-pre">
																	{formatJsonBlock(trace.args)}
																</pre>
															</div>
															<div className="dev-chat-tool-section">
																<span className="dev-chat-tool-label">Result</span>
																<pre className="dev-chat-tool-pre">
																	{formatJsonBlock(trace.result)}
																</pre>
															</div>
														</div>
													</details>
												))}
											</div>
										)}
										<div className="dev-chat-bubble bubble-assistant">{entry.content}</div>
									</div>
								),
							)
						)}

						{loading && <div className="dev-chat-thinking">Thinking…</div>}
						{error && (
							<div className="dev-chat-error" role="alert">
								{error}
							</div>
						)}
						<div ref={messagesEndRef} />
					</div>

					<form className="dev-chat-composer" onSubmit={handleSubmit}>
						<textarea
							className="dev-chat-input"
							rows={2}
							value={input}
							disabled={loading}
							onChange={(event) => setInput(event.target.value)}
							onKeyDown={handleKeyDown}
							placeholder="Ask Dev AI… (Enter to send, Shift+Enter newline)"
						/>
						<button
							type="submit"
							className="dev-chat-send"
							disabled={loading || input.trim().length === 0}
						>
							{loading ? "Thinking…" : "Send"}
						</button>
					</form>
				</section>
			)}
		</div>
	);
}
