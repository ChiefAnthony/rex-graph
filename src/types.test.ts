import { describe, expect, it } from "vitest";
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
});
