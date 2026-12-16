import { describe, expect, it } from "vitest";
import {
	computeDagrePositions,
	computeViewportLayoutMetrics,
	findDropTargetNode,
} from "./ui/layout.js";
import {
	type ThreadNode,
	deriveEdgeTone,
	deriveGraphViews,
	findReadyAutoStartIds,
	wouldCreateCycle,
} from "./types.js";

function makeNode(overrides: Partial<ThreadNode> & Pick<ThreadNode, "id" | "title">): ThreadNode {
	return {
		agent: "claude",
		mode: "discuss",
		prompt: "",
		cwd: "/tmp/repo",
		worktree: false,
		worktreeBranch: null,
		autoStart: true,
		dependsOn: [],
		status: "draft",
		blockId: null,
		note: "",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("graph view derivation and dependency rules", () => {
	it("derives HEAD, THREAD, DRAFT headers, Waiting X/Y pills, and unblocks counts", () => {
		const rootDone = makeNode({ id: "a", title: "Contract", status: "done" });
		const needsYou = makeNode({
			id: "b",
			title: "Pages contract",
			dependsOn: ["a"],
			status: "needs_you",
		});
		const waitingChild = makeNode({
			id: "c",
			title: "Build server",
			mode: "build",
			agent: "codex",
			dependsOn: ["a", "b"],
			status: "draft",
		});
		const grandChild = makeNode({
			id: "d",
			title: "Integration",
			mode: "build",
			dependsOn: ["c"],
			status: "draft",
		});

		const views = deriveGraphViews([rootDone, needsYou, waitingChild, grandChild]);

		expect(views.get("a")).toMatchObject({
			headerKind: "HEAD",
			pillLabel: "Done",
			pillTone: "green",
			unblocksCount: 3,
			rootIds: ["a"],
		});
		expect(views.get("b")).toMatchObject({
			headerKind: "THREAD",
			pillLabel: "Needs you",
			pillTone: "amber",
			unblocksCount: 2,
			rootIds: ["a"],
		});
		expect(views.get("c")).toMatchObject({
			headerKind: "DRAFT",
			pillLabel: "Waiting 1/2",
			pillTone: "muted",
			doneDeps: 1,
			totalDeps: 2,
			depsReady: false,
			rootIds: ["a"],
		});

		const orchestrator = makeNode({
			id: "orch",
			title: "Game Director",
			mode: "orchestrate",
			status: "running",
		});
		const orchViews = deriveGraphViews([orchestrator]);
		expect(orchViews.get("orch")).toMatchObject({
			headerKind: "HEAD",
			pillLabel: "Orchestrating",
			pillTone: "purple",
		});
	});

	it("rejects self-loops and transitive cycles while allowing diamond dependencies", () => {
		const a = makeNode({ id: "a", title: "A" });
		const b = makeNode({ id: "b", title: "B", dependsOn: ["a"] });
		const c = makeNode({ id: "c", title: "C", dependsOn: ["b"] });
		const nodes = [a, b, c];

		expect(wouldCreateCycle(nodes, "a", "a")).toBe(true);
		expect(wouldCreateCycle(nodes, "c", "a")).toBe(true);
		expect(wouldCreateCycle(nodes, "a", "c")).toBe(false);
	});

	it("selects only draft nodes with autoStart enabled and all dependencies done", () => {
		const a = makeNode({ id: "a", title: "A", status: "done" });
		const b = makeNode({ id: "b", title: "B", dependsOn: ["a"], autoStart: true, status: "draft" });
		const manual = makeNode({
			id: "m",
			title: "Manual",
			dependsOn: ["a"],
			autoStart: false,
			status: "draft",
		});
		const blocked = makeNode({
			id: "x",
			title: "Blocked",
			dependsOn: ["b"],
			autoStart: true,
			status: "draft",
		});

		expect(findReadyAutoStartIds([a, b, manual, blocked])).toEqual(["b"]);
	});

	it("colors edges based on upstream completion and downstream attention state", () => {
		const doneNode = makeNode({ id: "a", title: "A", status: "done" });
		const draftNode = makeNode({ id: "b", title: "B", status: "draft" });
		const runningNode = makeNode({ id: "c", title: "C", status: "running" });
		const needsYouNode = makeNode({ id: "d", title: "D", status: "needs_you" });

		expect(deriveEdgeTone(doneNode, needsYouNode)).toBe("needs_you");
		expect(deriveEdgeTone(draftNode, runningNode)).toBe("active");
		expect(deriveEdgeTone(doneNode, draftNode)).toBe("done");
		expect(deriveEdgeTone(draftNode, makeNode({ id: "e", title: "E", status: "draft" }))).toBe(
			"pending",
		);
	});

	it("normalizes high-DPR terminal-browser panes and derives responsive layout modes", () => {
		const desktop = computeViewportLayoutMetrics(1440, 900, 2);
		expect(desktop.uiScale).toBe(1);
		expect(desktop.layoutMode).toBe("wide");
		expect(desktop.fitMaxZoom).toBe(1.05);

		const highDprHalfPane = computeViewportLayoutMetrics(262, 310, 6.568);
		expect(highDprHalfPane.uiScale).toBeCloseTo(0.305, 2);
		expect(highDprHalfPane.layoutMode).toBe("wide");
		expect(highDprHalfPane.fitMaxZoom).toBeLessThan(0.4);

		const narrowSplit = computeViewportLayoutMetrics(480, 600, 2);
		expect(narrowSplit.uiScale).toBeLessThan(1);
		expect(narrowSplit.layoutMode).toBe("compact");

		const tinyPane = computeViewportLayoutMetrics(340, 300, 2);
		expect(tinyPane.layoutMode).toBe("tight");
	});

	it("detects drag-and-drop reparent targets, rejects cycles, and preserves dragged sibling order in dagre layout", () => {
		const rootA = makeNode({
			id: "a",
			title: "agy",
			position: { x: 400, y: 40 },
			createdAt: 1,
		});
		const rootB = makeNode({
			id: "b",
			title: "claude",
			position: { x: 40, y: 40 },
			createdAt: 2,
		});
		const childOfA = makeNode({
			id: "c",
			title: "codex",
			dependsOn: ["a"],
			position: { x: 400, y: 200 },
			createdAt: 3,
		});
		const nodes = [rootA, rootB, childOfA];
		const positions = new Map([
			["a", { x: 400, y: 40 }],
			["b", { x: 40, y: 40 }],
			["c", { x: 400, y: 200 }],
		]);

		expect(findDropTargetNode("b", { x: 410, y: 45 }, nodes, nodes, positions)).toEqual({
			nodeId: "a",
			valid: true,
		});

		expect(findDropTargetNode("a", { x: 405, y: 205 }, nodes, nodes, positions)).toEqual({
			nodeId: "c",
			valid: false,
		});

		expect(findDropTargetNode("b", { x: 800, y: 500 }, nodes, nodes, positions)).toBeNull();

		const laidOut = computeDagrePositions([rootA, rootB]);
		expect((laidOut.get("b")?.x ?? 0) < (laidOut.get("a")?.x ?? 0)).toBe(true);
	});
});
