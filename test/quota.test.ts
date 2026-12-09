import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgyQuota, queryAgyQuota, registerAgyQuota } from "../.pi/extensions/agy-subagent/lib/quota.js";

const fixturePath = new URL("./fixtures/agy-usage.json", import.meta.url);
const fixture = () => JSON.parse(readFileSync(fixturePath, "utf8"));
const fixtureBuckets = () => parseAgyQuota(fixture());
const epoch = Date.parse("2026-01-01T00:00:00Z");
const request = "pi-footer:v1:request";
const update = "pi-footer:v1:update";
const tokens = { total_tokens: 3, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 };

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: () => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function harness(mode = "tui") {
	const bus = new EventEmitter();
	const lifecycle = new EventEmitter();
	const updates: { source: string; groups: { badges: { text: string; fg: string }[][] }[] }[] = [];
	const persisted: unknown[] = [];
	bus.on(update, (data) => updates.push(data));
	const pi = {
		on: lifecycle.on.bind(lifecycle),
		appendEntry: (customType: string, data: unknown) => persisted.push({ type: "custom", customType, data }),
		events: {
			emit: bus.emit.bind(bus),
			on(channel: string, handler: () => void) {
				bus.on(channel, handler);
				return () => bus.off(channel, handler);
			},
		},
	} as unknown as Pick<ExtensionAPI, "events" | "on" | "appendEntry">;
	const query = vi.fn<(cwd: string, signal: AbortSignal) => Promise<ReturnType<typeof fixtureBuckets>>>(async () =>
		fixtureBuckets(),
	);
	const quota = registerAgyQuota(pi, query);
	const start = (entries: unknown[] = []) =>
		lifecycle.emit("session_start", {}, { mode, cwd: "/session", sessionManager: { getEntries: () => entries } });
	start();
	return {
		quota,
		query,
		updates,
		persisted,
		latest: () => updates.at(-1),
		text: () => updates.at(-1)?.groups.map((group) => group.badges.map((badge) => badge[0]?.text)),
		request: () => bus.emit(request, {}),
		start,
		stop: () => lifecycle.emit("session_shutdown", {}, { mode }),
	};
}

it("parses only known exact bucket IDs, bounded numeric fractions and optional ISO reset times", () => {
	expect([...fixtureBuckets()]).toEqual([
		["gemini-weekly", { remaining: 0.85, resetAt: epoch + 6 * 86_400_000 + 14 * 3_600_000 }],
		["gemini-5h", { remaining: 0.8, resetAt: epoch + 100 * 60_000 }],
		["3p-weekly", { remaining: 1 }],
		["3p-5h", { remaining: 0 }],
	]);
	const bad = [null, "0.5", -0.1, 1.01, NaN, Infinity];
	expect(
		parseAgyQuota({
			command: { data: { groups: [{ buckets: bad.map((remaining) => ({ id: "gemini-5h", remaining })) }] } },
		}).size,
	).toBe(0);
	expect(() => parseAgyQuota({ groups: [] })).toThrow("Invalid agy usage data");
});

// Exercise real process handling with a local executable instead of authenticated agy.
it.skipIf(process.platform === "win32")(
	"queries the fixture via AGY_BIN with the run cwd/env, bounds runtime and redacts errors",
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "agy-quota-"));
		const bin = join(dir, "fixture-agy");
		try {
			await writeFile(
				bin,
				`#!/bin/sh
			[ "$#" = 2 ] && [ "$1" = usage ] && [ "$2" = --json ] && [ "$PWD" = "$QUOTA_TEST_CWD" ] || exit 3
			case "$QUOTA_TEST_MODE" in
				fail) printf 'fixture-sensitive-stdout'; printf 'fixture-sensitive-stderr' >&2; exit 4;;
				invalid) printf 'fixture-sensitive-invalid-json'; exit 0;;
				hang) exec sleep 60;;
			esac
			exec cat "$QUOTA_TEST_FIXTURE"
`,
				{ mode: 0o700 },
			);
			vi.stubEnv("AGY_BIN", bin);
			vi.stubEnv("QUOTA_TEST_CWD", dir);
			vi.stubEnv("QUOTA_TEST_FIXTURE", decodeURIComponent(fixturePath.pathname));
			const signal = new AbortController().signal;
			await expect(queryAgyQuota(dir, signal)).resolves.toEqual(fixtureBuckets());
			for (const mode of ["fail", "invalid", "hang"]) {
				vi.stubEnv("QUOTA_TEST_MODE", mode);
				await expect(queryAgyQuota(dir, signal, mode === "hang" ? 100 : 3000)).rejects.toEqual(
					new Error("agy usage query failed"),
				);
			}
			const abort = new AbortController();
			const pending = queryAgyQuota(dir, abort.signal);
			abort.abort();
			await expect(pending).rejects.toEqual(new Error("agy usage query failed"));
		} finally {
			vi.unstubAllEnvs();
			await rm(dir, { recursive: true, force: true });
		}
	},
);

describe("AGY quota TUI provider", () => {
	beforeEach(() => vi.useFakeTimers().setSystemTime(epoch));
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("activates from runtime evidence, reuses one in-flight query, and publishes G then 3P", async () => {
		const { quota, query, text, latest, updates, request, stop } = harness();
		expect(latest()).toEqual({ source: "agy", groups: [] });
		const pending = deferred<ReturnType<typeof fixtureBuckets>>();
		query.mockReturnValueOnce(pending.promise);
		quota.trackRun(); // Merely calling agy_run does not activate anything.
		quota.trackRun()?.onSuccess("/pinned", "gpt-test", { ...tokens, total_tokens: 0 });
		quota.trackRun()?.onSuccess("/automatic", undefined, tokens);
		const unknown = quota.trackRun();
		unknown?.onInit("/unknown", "unrecognized-model");
		unknown?.onSuccess("/unknown", "gemini-pinned", tokens);
		expect(query).not.toHaveBeenCalled();
		const run = quota.trackRun();
		run?.onInit("/actual", "claude-sonnet-test");
		run?.onSuccess("/actual", "gemini-pinned", tokens);
		expect(text()).toEqual([["[AGY-3P 7d ⋯]", "[AGY-3P 5h ⋯]"]]);
		quota.trackRun()?.onInit("/another", "gemini-orchestrator-test");
		quota.trackRun()?.onSuccess("/third", "gpt-test", tokens);
		expect(query).toHaveBeenCalledExactlyOnceWith("/actual", expect.any(AbortSignal));
		pending.resolve(fixtureBuckets());
		await vi.advanceTimersByTimeAsync(0);
		expect(latest()).toEqual({
			source: "agy",
			groups: [
				{
					badges: [
						[{ text: "[AGY-G 7d 85% 6d14h]", fg: "#94b8c4" }],
						[{ text: "[AGY-G 5h 80% 1h40m]", fg: "#94b8c4" }],
					],
				},
				{ badges: [[{ text: "[AGY-3P 7d 100% —]", fg: "#94b8c4" }], [{ text: "[AGY-3P 5h 0% —]", fg: "#94b8c4" }]] },
			],
		});
		const count = updates.length;
		request();
		expect(updates).toHaveLength(count + 1);
		await vi.advanceTimersByTimeAsync(59_000);
		expect(query).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(query).toHaveBeenCalledTimes(2);
		expect(text()?.[0]?.[1]).toBe("[AGY-G 5h 80% 1h39m]");
		stop();
	});

	it("uses a resolved pin only after positive usage and refreshes at reset without making up quota", async () => {
		const { quota, query, text, stop } = harness();
		const buckets = fixtureBuckets();
		buckets.set("3p-5h", { remaining: 0.42, resetAt: epoch + 3000 });
		buckets.delete("3p-weekly");
		const pending = deferred<typeof buckets>();
		query.mockResolvedValueOnce(buckets).mockReturnValueOnce(pending.promise);
		quota.trackRun()?.onSuccess("/resolved-pin", "gpt-test", tokens);
		await vi.advanceTimersByTimeAsync(0);
		expect(text()).toEqual([["[AGY-3P 7d —]", "[AGY-3P 5h 42% 1m]"]]);
		await vi.advanceTimersByTimeAsync(3000);
		expect(text()).toEqual([["[AGY-3P 7d —]", "[AGY-3P 5h 42% 0m]"]]);
		expect(query).toHaveBeenCalledTimes(2);
		pending.resolve(buckets);
		await vi.advanceTimersByTimeAsync(5000);
		expect(query).toHaveBeenCalledTimes(2); // The backend still reports the old reset, so don't loop.
		stop();
	});

	it("marks failed samples, backs off with jitter, and marks only stale in-flight cache with ~", async () => {
		const { quota, query, text, stop } = harness();
		vi.spyOn(Math, "random").mockReturnValue(1);
		const retry = deferred<ReturnType<typeof fixtureBuckets>>();
		query
			.mockResolvedValueOnce(fixtureBuckets())
			.mockRejectedValueOnce(new Error())
			.mockReturnValueOnce(retry.promise)
			.mockRejectedValueOnce(new Error());
		quota.trackRun()?.onInit("/actual", "gemini-test");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(text()?.[0]?.[1]).toBe("[AGY-G 5h ?]");
		await vi.advanceTimersByTimeAsync(74_000);
		expect(query).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1000);
		expect(text()?.[0]?.[1]).toBe("[AGY-G 5h ?]");
		await vi.advanceTimersByTimeAsync(5000);
		expect(query).toHaveBeenCalledTimes(3);
		retry.reject();
		await vi.advanceTimersByTimeAsync(149_000);
		expect(query).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1000);
		expect(query).toHaveBeenCalledTimes(4);
		stop();
	});

	it("marks a sample stale during an unusually delayed refresh", async () => {
		const { quota, query, text, stop } = harness();
		const retry = deferred<ReturnType<typeof fixtureBuckets>>();
		query.mockResolvedValueOnce(fixtureBuckets()).mockReturnValueOnce(retry.promise);
		quota.trackRun()?.onInit("/actual", "gemini-test");
		await vi.advanceTimersByTimeAsync(91_000);
		expect(text()?.[0]?.[1]).toMatch(/^\[AGY-G 5h ~80% /);
		stop();
	});

	it("publishes ? if the initial request fails", async () => {
		const { quota, query, text, stop } = harness();
		query.mockRejectedValueOnce(new Error());
		quota.trackRun()?.onInit("/actual", "gemini-test");
		await vi.advanceTimersByTimeAsync(0);
		expect(text()).toEqual([["[AGY-G 7d ?]", "[AGY-G 5h ?]"]]);
		stop();
	});

	it("restores used pools on reload from earlier tool results and new pool markers without caching quota", async () => {
		const { quota, query, text, start, stop, persisted } = harness();
		const run = quota.trackRun();
		run?.onInit("/original", "claude-sonnet-test");
		run?.onInit("/original", "claude-sonnet-test");
		expect(persisted).toEqual([{ type: "custom", customType: "agy-subagent.quota-pool.v1", data: { pool: "3P" } }]);
		await vi.advanceTimersByTimeAsync(0);
		stop();
		const legacy = (resolvedModel: string, status = "SUCCESS", numTurns = 1, toolName = "agy_run") => ({
			type: "message",
			message: { role: "toolResult", toolName, details: { resolvedModel, status, numTurns } },
		});
		start([
			legacy("claude-test", "ERROR"),
			legacy("claude-test", "SUCCESS", 0),
			legacy("gemini-test", "SUCCESS", 1, "other"),
		]);
		expect(text()).toEqual([]);
		expect(query).toHaveBeenCalledTimes(1);
		start([legacy("gemini-4-neon-low"), legacy("gemini-4-carbon-low"), ...persisted]);
		expect(text()).toEqual([
			["[AGY-G 7d ⋯]", "[AGY-G 5h ⋯]"],
			["[AGY-3P 7d ⋯]", "[AGY-3P 5h ⋯]"],
		]);
		expect(query).toHaveBeenCalledTimes(2);
		expect(query).toHaveBeenLastCalledWith("/session", expect.any(AbortSignal));
		await vi.advanceTimersByTimeAsync(0);
		expect(text()?.[0]?.[1]).toBe("[AGY-G 5h 80% 1h40m]");
		stop();
	});

	it("cancels and clears on session replacement and shutdown, ignoring old runs and late responses", async () => {
		const { quota, query, latest, start, stop, request, updates } = harness();
		const first = deferred<ReturnType<typeof fixtureBuckets>>();
		const second = deferred<ReturnType<typeof fixtureBuckets>>();
		query.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const oldRun = quota.trackRun();
		oldRun?.onInit("/old", "gemini-test");
		start();
		expect(query.mock.calls[0]?.[1].aborted).toBe(true);
		expect(latest()).toEqual({ source: "agy", groups: [] });
		oldRun?.onInit("/old", "claude-test");
		first.resolve(fixtureBuckets());
		await vi.advanceTimersByTimeAsync(120_000);
		expect(query).toHaveBeenCalledTimes(1);
		expect(latest()?.groups).toEqual([]);
		quota.trackRun()?.onInit("/new", "claude-test");
		stop();
		expect(query.mock.calls[1]?.[1].aborted).toBe(true);
		expect(latest()?.groups).toEqual([]);
		const count = updates.length;
		request();
		second.resolve(fixtureBuckets());
		await vi.advanceTimersByTimeAsync(120_000);
		expect(updates).toHaveLength(count);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["print", "json", "rpc"])("does not query or publish in %s mode", (mode) => {
		const { quota, query, updates, request, stop } = harness(mode);
		expect(quota.trackRun()).toBeUndefined();
		request();
		stop();
		expect(updates).toEqual([]);
		expect(query).not.toHaveBeenCalled();
	});
});
