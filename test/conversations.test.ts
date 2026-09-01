import { describe, expect, it } from "vitest";
import {
	formatConversationList,
	latestForCwd,
	type ConversationRecord,
	normalizeCwdKey,
	recordConversation,
	recordsFromBranch,
} from "../.pi/extensions/agy-subagent/lib/conversations.js";

function rec(partial: Partial<ConversationRecord>): ConversationRecord {
	return {
		conversationId: "conv-1",
		cwd: "F:/repo",
		model: "m1",
		status: "SUCCESS",
		numTurns: 2,
		...partial,
	};
}

function agyRunEntry(details: Record<string, unknown>): unknown {
	return { type: "message", message: { role: "toolResult", toolName: "agy_run", details } };
}

describe("normalizeCwdKey", () => {
	it("is case-insensitive on win32 and keeps case elsewhere", () => {
		if (process.platform === "win32") {
			expect(normalizeCwdKey("F:/Repo")).toBe(normalizeCwdKey("f:/repo"));
		} else {
			expect(normalizeCwdKey("F:/Repo")).not.toBe(normalizeCwdKey("f:/repo"));
		}
	});

	it("resolves relative paths against process cwd (absolute key)", () => {
		expect(normalizeCwdKey("rel")).not.toBe("rel");
	});
});

describe("recordsFromBranch", () => {
	it("extracts agy_run tool results with cwd, in chronological order", () => {
		const entries = [
			{ type: "model_change", provider: "x" },
			agyRunEntry({ conversationId: "a", cwd: "F:/repo", resolvedModel: "m1", status: "SUCCESS", numTurns: 3 }),
			{ type: "message", message: { role: "assistant", content: [] } },
			agyRunEntry({ conversationId: "b", cwd: "F:/other", resolvedModel: "m2", status: "SUCCESS", numTurns: 1 }),
		];
		const records = recordsFromBranch(entries);
		expect(records.map((r) => r.conversationId)).toEqual(["a", "b"]);
		expect(records[0]).toMatchObject({ cwd: "F:/repo", numTurns: 3 });
	});

	it("skips other tools, non-message entries and details without cwd", () => {
		const entries = [
			{
				type: "message",
				message: { role: "toolResult", toolName: "edit", details: { conversationId: "x", cwd: "F:/repo" } },
			},
			{ type: "label", label: "v1" },
			agyRunEntry({ conversationId: "legacy" }), // old details without cwd
			{ type: "message", message: { role: "toolResult", toolName: "agy_run", details: undefined } },
		];
		expect(recordsFromBranch(entries)).toEqual([]);
	});
});

describe("latestForCwd", () => {
	it("returns the most recent record per cwd (case-insensitive on win32)", () => {
		const records: ConversationRecord[] = [];
		recordConversation(records, rec({ conversationId: "a", cwd: "F:/repo" }));
		recordConversation(records, rec({ conversationId: "b", cwd: "F:/other" }));
		recordConversation(
			records,
			rec({ conversationId: "c", cwd: process.platform === "win32" ? "f:/REPO" : "F:/repo" }),
		);

		expect(latestForCwd(records, "F:/repo")?.conversationId).toBe("c");
		expect(latestForCwd(records, "F:/other")?.conversationId).toBe("b");
	});

	it("returns undefined for unknown cwds or empty stores", () => {
		expect(latestForCwd([], "F:/repo")).toBeUndefined();
		expect(latestForCwd([rec({ cwd: "F:/repo" })], "F:/elsewhere")).toBeUndefined();
	});
});

describe("formatConversationList", () => {
	it("lists most recent first with cwd, status and model", () => {
		const records: ConversationRecord[] = [];
		recordConversation(records, rec({ conversationId: "a", cwd: "F:/repo", numTurns: 3 }));
		recordConversation(records, rec({ conversationId: "b", cwd: "F:/other", numTurns: 1, model: "m9" }));
		const text = formatConversationList(records);
		const lines = text.split("\n");
		expect(lines[0]).toContain("conv b");
		expect(lines[1]).toContain("conv a");
		expect(lines[1]).toContain("F:/repo");
		expect(lines[1]).toContain("model m1");
	});

	it("is explicit when empty", () => {
		expect(formatConversationList([])).toMatch(/no agy conversations/i);
	});
});
