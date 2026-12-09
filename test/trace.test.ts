import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { formatTrace, RunTrace } from "../.pi/extensions/agy-subagent/lib/trace.js";
import type { AgyEvent } from "../.pi/extensions/agy-subagent/lib/types.js";

function update(index: number, state: string, output?: string): AgyEvent {
	return {
		event: "step_update",
		step_update: {
			conversation_id: "test",
			step_index: index,
			step_type: "tool",
			state,
			tool_name: "run_command",
			tool_info: {
				name: "run_command",
				parameters: { CommandLine: "printf line" },
				...(output ? { output } : {}),
				...(state === "ERROR" ? { error: { type: "test", message: "command failed" } } : {}),
			},
		},
	};
}

function withTrace(options: { maxBytes?: number; showToolOutput?: boolean }, test: (trace: RunTrace) => void) {
	const directory = mkdtempSync(join(tmpdir(), "agy-trace-test-"));
	const trace = new RunTrace({ showToolOutput: true, directory, ...options });
	try {
		test(trace);
	} finally {
		trace.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

it("records live parameters, output and errors while keeping raw events separate", () => {
	withTrace({}, (trace) => {
		const events = [update(0, "ACTIVE"), update(0, "DONE", "\x1b[31mline\x1b[0m\nnext"), update(1, "ERROR")];
		trace.add(events[0]!);
		const before = trace.snapshot();
		for (const event of events.slice(1)) trace.add(event);
		const after = trace.snapshot();
		expect(formatTrace(before)).toContain('"CommandLine": "printf line"');
		expect(formatTrace(before)).not.toContain("command failed");
		expect(formatTrace(after)).toContain("line\nnext");
		expect(formatTrace(after)).toContain("Error: command failed");
		expect(formatTrace(after)).not.toContain("\x1b");
		expect(
			readFileSync(after.path!, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual(events);
		if (process.platform !== "win32") expect(statSync(after.path!).mode & 0o777).toBe(0o600);
	});
});

it("bounds the inline tail independently from the multi-line archive", () => {
	withTrace({}, (trace) => {
		trace.add(update(0, "DONE", "first\n" + "line\n".repeat(150) + "last"));
		const snapshot = trace.snapshot();
		expect(snapshot.omitted).toBe(true);
		expect(snapshot.lines.length).toBeLessThanOrEqual(80);
		expect(snapshot.lines.at(-1)).toBe("last");
		expect(readFileSync(snapshot.path!, "utf8")).toContain("first");
	});
});

it("reports the archive limit and still shows later operations", () => {
	withTrace({ maxBytes: 1 }, (trace) => {
		trace.add(update(0, "DONE", "kept in the interface"));
		const snapshot = trace.snapshot();
		expect(snapshot.warning).toContain("size limit");
		expect(formatTrace(snapshot)).toContain("kept in the interface");
		expect(readFileSync(snapshot.path!, "utf8")).toBe("");
	});
});

it("does not retain operations when tool output is disabled", () => {
	withTrace({ showToolOutput: false }, (trace) => {
		trace.add(update(0, "DONE", "private"));
		expect(trace.snapshot()).toEqual({ lines: [], omitted: false });
	});
});
