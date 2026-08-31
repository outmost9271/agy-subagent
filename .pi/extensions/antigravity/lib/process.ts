/**
 * Process runner for the Antigravity CLI (`agy`).
 *
 * Spawns `agy` with `--output-format stream-json`, parses the NDJSON event
 * stream, and handles abort/timeout by killing the whole process tree.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgyEvent, AgyResult } from "./types.js";

const STDERR_TAIL_LINES = 40;

export interface RunAgyOptions {
	/** Full argument list, e.g. ["-p", prompt, "--output-format", "stream-json", ...] */
	args: string[];
	/** Working directory for the agy process. */
	cwd: string;
	/** Hard wall-clock limit; the process tree is killed when exceeded. */
	timeoutMs: number;
	/** Abort signal (e.g. user pressing Ctrl+C in pi). */
	signal?: AbortSignal | undefined;
	/** Called for every parsed NDJSON event. */
	onEvent?: (event: AgyEvent) => void;
}

export interface RunAgyOutcome {
	result?: AgyResult;
	init?: Extract<AgyEvent, { event: "init" }>["init"];
	exitCode: number | null;
	/** Spawn failure (e.g. ENOENT when the binary is missing); never thrown. */
	spawnError?: NodeJS.ErrnoException;
	/** Last lines written to stderr (diagnostics, permission notices, auth errors). */
	stderrTail: string[];
	timedOut: boolean;
	aborted: boolean;
}

export function agyBinary(): string {
	return process.env.AGY_BIN || "agy";
}

function killTree(child: ChildProcess): void {
	if (child.pid === undefined || child.exitCode !== null) {
		return;
	}
	if (process.platform === "win32") {
		// child.kill() does not kill grandchildren on Windows.
		spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
	} else {
		child.kill("SIGTERM");
		setTimeout(() => {
			if (child.exitCode === null) {
				child.kill("SIGKILL");
			}
		}, 3000).unref();
	}
}

/**
 * Run `agy` once with the given args, streaming NDJSON events to `onEvent`.
 * Resolves when the process exits (never throws for non-zero exit codes).
 */
export async function runAgyStream(opts: RunAgyOptions): Promise<RunAgyOutcome> {
	const child = spawn(agyBinary(), opts.args, {
		cwd: opts.cwd,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
	});

	const stderrTail: string[] = [];
	const outcome: RunAgyOutcome = { exitCode: null, stderrTail, timedOut: false, aborted: false };

	let timedOut = false;
	let aborted = false;
	let spawnError: NodeJS.ErrnoException | undefined;

	const timer = setTimeout(() => {
		timedOut = true;
		killTree(child);
	}, opts.timeoutMs);
	timer.unref();

	const onAbort = () => {
		aborted = true;
		killTree(child);
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	const stdoutDone = (async () => {
		const rl = createInterface({ input: child.stdout! });
		for await (const line of rl) {
			const trimmed = line.trim();
			if (!trimmed) {
				continue;
			}
			let event: AgyEvent;
			try {
				event = JSON.parse(trimmed) as AgyEvent;
			} catch {
				continue; // Non-JSON noise on stdout; ignore.
			}
			if (event?.event === "init") {
				outcome.init = event.init;
			} else if (event?.event === "result") {
				outcome.result = event.result;
			}
			try {
				opts.onEvent?.(event);
			} catch {
				// Never let a consumer error break the stream.
			}
		}
	})();

	const stderrDone = (async () => {
		const rl = createInterface({ input: child.stderr! });
		for await (const line of rl) {
			stderrTail.push(line);
			if (stderrTail.length > STDERR_TAIL_LINES) {
				stderrTail.shift();
			}
		}
	})();

	await new Promise<void>((resolve) => {
		child.once("close", () => resolve());
		child.once("error", (err) => {
			spawnError = err;
			resolve();
		});
	});
	await Promise.allSettled([stdoutDone, stderrDone]);

	clearTimeout(timer);
	opts.signal?.removeEventListener("abort", onAbort);

	outcome.exitCode = child.exitCode;
	if (spawnError !== undefined) {
		outcome.spawnError = spawnError;
	}
	outcome.timedOut = timedOut;
	outcome.aborted = aborted;
	return outcome;
}

/** Run a short-lived `agy` subcommand (e.g. `models`, `agents`) and capture stdout. */
export async function runAgyCommand(args: string[], timeoutMs = 30_000): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(agyBinary(), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const chunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		child.stdout!.on("data", (c: Buffer) => chunks.push(c));
		child.stderr!.on("data", (c: Buffer) => errChunks.push(c));
		const timer = setTimeout(() => {
			killTree(child);
		}, timeoutMs);
		child.once("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			stdout = Buffer.concat(chunks).toString("utf8");
			stderr = Buffer.concat(errChunks).toString("utf8");
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(new Error(`agy ${args.join(" ")} exited with code ${code}: ${stderr.trim().slice(-500)}`));
			}
		});
	});
}
