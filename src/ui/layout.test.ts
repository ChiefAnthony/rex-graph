import { describe, expect, it } from "vitest";
import { CARD_HEIGHT, DAGRE_RANKSEP, resolveNodePositions } from "./layout.js";
import type { ThreadNode } from "../types.js";

function makeNode(overrides: Partial<ThreadNode> & { id: string }): ThreadNode {
	return {
		title: overrides.id,
		agent: "claude",
		mode: "discuss",
		prompt: "",
		cwd: "/tmp",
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

describe("resolveNodePositions", () => {
	it("anchors auto-positioned children near their existing parent instead of the origin", () => {
		const parent = makeNode({
			id: "parent",
			position: { x: -10, y: -854 },
		});
		const child = makeNode({
			id: "child",
			dependsOn: ["parent"],
		});

		const resolved = resolveNodePositions([parent, child], new Map());

		expect(resolved.get("parent")).toEqual({ x: -10, y: -854 });
		const childPos = resolved.get("child");
		expect(childPos).toBeDefined();
		expect(childPos?.x).toBe(-10);
		expect(childPos?.y).toBe(-854 + CARD_HEIGHT + DAGRE_RANKSEP);
	});

	it("keeps manually dragged overrides fixed and places new children relative to them", () => {
		const parent = makeNode({
			id: "parent",
			position: { x: 0, y: 0 },
		});
		const child = makeNode({
			id: "child",
			dependsOn: ["parent"],
		});
		const overrides = new Map([["parent", { x: 300, y: 420 }]]);

		const resolved = resolveNodePositions([parent, child], overrides);

		expect(resolved.get("parent")).toEqual({ x: 300, y: 420 });
		const childPos = resolved.get("child");
		expect(childPos?.x).toBe(300);
		expect(childPos?.y).toBe(420 + CARD_HEIGHT + DAGRE_RANKSEP);
	});
});
