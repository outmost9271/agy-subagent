import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agyBinary } from "./process.js";
import type { AgyUsage } from "./types.js";

const POOLS = [
	{ label: "G", ids: ["gemini-weekly", "gemini-5h"] },
	{ label: "3P", ids: ["3p-weekly", "3p-5h"] },
] as const;
const WINDOWS = ["7d", "5h"] as const;
const CADENCE_MS = 60_000;
const STALE_AFTER_MS = 90_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const QUERY_TIMEOUT_MS = 15_000;
const USED_POOL = "agy-subagent.quota-pool.v1";

type Pool = (typeof POOLS)[number]["label"];
type BucketId = (typeof POOLS)[number]["ids"][number];
type Bucket = { remaining: number; resetAt?: number };
type Buckets = Map<BucketId, Bucket>;
type Query = (cwd: string, signal: AbortSignal) => Promise<Buckets>;
type Group = { badges: { text: string; fg: string }[][] };

function isBucketId(id: unknown): id is BucketId {
	return id === "gemini-5h" || id === "gemini-weekly" || id === "3p-5h" || id === "3p-weekly";
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function parseAgyQuota(value: unknown): Buckets {
	const groups = object(object(object(value)?.command)?.data)?.groups;
	const buckets: Buckets = new Map();
	if (!Array.isArray(groups)) {
		throw new Error("Invalid agy usage data");
	}
	for (const group of groups as unknown[]) {
		const entries = object(group)?.buckets;
		if (!Array.isArray(entries)) continue;
		for (const entry of entries as unknown[]) {
			const bucket = object(entry);
			if (!bucket || !isBucketId(bucket.id)) continue;
			const remaining = bucket.remainingFraction ?? bucket.remaining_fraction ?? bucket.remaining;
			if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
			const reset = bucket.resetTime ?? bucket.reset_time ?? bucket.resetAt ?? bucket.reset_at;
			const resetAt =
				typeof reset === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(reset)
					? Date.parse(reset)
					: NaN;
			buckets.set(bucket.id, Number.isFinite(resetAt) ? { remaining, resetAt } : { remaining });
		}
	}
	return buckets;
}

export function queryAgyQuota(cwd: string, signal: AbortSignal, timeout = QUERY_TIMEOUT_MS): Promise<Buckets> {
	return new Promise((resolve, reject) => {
		// Inherit the same environment and AGY_BIN selection as agy_run. Never
		// forward execFile errors, stdout, or stderr to Pi (they can contain credentials).
		const fail = () => reject(new Error("agy usage query failed"));
		if (signal.aborted) return fail();
		try {
			execFile(
				agyBinary(),
				["usage", "--json"],
				{ cwd, signal, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true },
				(error, stdout) => {
					if (error) return fail();
					try {
						resolve(parseAgyQuota(JSON.parse(stdout)));
					} catch {
						fail();
					}
				},
			);
		} catch {
			fail();
		}
	});
}

function poolFor(model: unknown): Pool | undefined {
	if (typeof model !== "string") return undefined;
	if (/^gemini-.+/i.test(model)) return "G";
	if (/^(?:claude|gpt)-.+/i.test(model)) return "3P";
	return undefined;
}

function usedPools(entries: readonly unknown[]): Set<Pool> {
	const pools = new Set<Pool>();
	for (const value of entries) {
		const entry = object(value);
		if (entry?.type === "custom" && entry.customType === USED_POOL) {
			const pool = object(entry.data)?.pool;
			if (pool === "G" || pool === "3P") pools.add(pool);
			continue;
		}
		// Older versions already recorded the model for completed tool runs.
		if (entry?.type !== "message") continue;
		const message = object(entry.message);
		if (message?.role !== "toolResult" || message.toolName !== "agy_run" || message.isError === true) continue;
		const details = object(message.details);
		if (details?.status !== "SUCCESS" || typeof details.numTurns !== "number" || !(details.numTurns > 0)) continue;
		const pool = poolFor(details.resolvedModel);
		if (pool) pools.add(pool);
	}
	return pools;
}

function countdown(resetAt: number, now: number): string {
	const minutes = Math.max(0, Math.ceil((resetAt - now) / 60_000));
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
	if (hours > 0) return `${hours}h${minutes % 60}m`;
	return `${minutes}m`;
}

class QuotaSession {
	private readonly pools = new Set<Pool>();
	private readonly abort = new AbortController();
	private cwd?: string;
	private timer?: ReturnType<typeof setInterval>;
	private inFlight = false;
	private failures = 0;
	private nextQuery = 0;
	private sample?: { buckets: Buckets; at: number; startedAt: number };
	private lastUpdate?: string;

	constructor(
		private readonly emit: (groups: Group[]) => void,
		private readonly query: Query,
	) {}

	activate(cwd: string, pools: Iterable<Pool>): boolean {
		if (this.abort.signal.aborted) return false;
		const previousCount = this.pools.size;
		for (const pool of pools) this.pools.add(pool);
		if (previousCount === this.pools.size) return false;
		this.cwd ??= cwd;
		this.timer ??= setInterval(() => this.tick(), 1000).unref();
		this.tick();
		return true;
	}

	stop(): void {
		clearInterval(this.timer);
		this.abort.abort();
	}

	publish(force = false): void {
		if (this.abort.signal.aborted) return;
		const now = Date.now();
		const groups = POOLS.filter(({ label }) => this.pools.has(label)).map(({ label, ids }) => ({
			badges: ids.map((id, index) => [
				{ text: `[AGY-${label} ${WINDOWS[index]} ${this.field(id, now)}]`, fg: "#94b8c4" },
			]),
		}));
		const update = JSON.stringify(groups);
		if (force || update !== this.lastUpdate) {
			this.lastUpdate = update;
			this.emit(groups);
		}
	}

	private field(id: BucketId, now: number): string {
		const bucket = this.sample?.buckets.get(id);
		if (this.failures > 0) return "?";
		if (!bucket) return this.sample ? "—" : "⋯";
		const stale = this.inFlight && this.sample && now - this.sample.at > STALE_AFTER_MS;
		const reset = bucket.resetAt === undefined ? "—" : countdown(bucket.resetAt, now);
		return `${stale ? "~" : ""}${Math.round(bucket.remaining * 100)}% ${reset}`;
	}

	private tick(): void {
		const now = Date.now();
		if (this.cwd !== undefined && !this.inFlight && (now >= this.nextQuery || (!this.failures && this.resetDue(now)))) {
			void this.refresh(this.cwd, now);
		}
		this.publish();
	}

	private resetDue(now: number): boolean {
		const sample = this.sample;
		return (
			sample !== undefined &&
			POOLS.some(
				({ label, ids }) =>
					this.pools.has(label) &&
					ids.some((id) => {
						const resetAt = sample.buckets.get(id)?.resetAt;
						// A request started after this reset already tried to refresh it.
						return resetAt !== undefined && resetAt > sample.startedAt && resetAt <= now;
					}),
			)
		);
	}

	private async refresh(cwd: string, startedAt: number): Promise<void> {
		this.inFlight = true;
		try {
			const buckets = await this.query(cwd, this.abort.signal);
			if (this.abort.signal.aborted) return;
			this.sample = { buckets, at: Date.now(), startedAt };
			this.failures = 0;
			this.nextQuery = startedAt + CADENCE_MS;
		} catch {
			if (this.abort.signal.aborted) return;
			const delay = Math.min(MAX_BACKOFF_MS, CADENCE_MS * 2 ** Math.min(this.failures++, 4));
			this.nextQuery = Date.now() + Math.min(MAX_BACKOFF_MS, delay * (0.75 + Math.random() * 0.5));
		} finally {
			this.inFlight = false;
			this.publish();
		}
	}
}

export function registerAgyQuota(
	pi: Pick<ExtensionAPI, "on" | "events" | "appendEntry">,
	query: Query = queryAgyQuota,
) {
	let session: QuotaSession | undefined;
	let unsubscribe: (() => void) | undefined;
	const emit = (groups: Group[]) => pi.events.emit("pi-footer:v1:update", { source: "agy", groups });
	function stop() {
		session?.stop();
		session = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
	}
	pi.on("session_start", (_event, ctx) => {
		stop();
		if (ctx.mode !== "tui") return;
		session = new QuotaSession(emit, query);
		unsubscribe = pi.events.on("pi-footer:v1:request", () => session?.publish(true));
		// Quota values stay in memory; reload only restores which pools to query.
		if (!session.activate(ctx.cwd, usedPools(ctx.sessionManager.getEntries()))) session.publish(true);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		stop();
		if (ctx.mode === "tui") emit([]);
	});

	return {
		trackRun() {
			const current = session;
			if (!current) return undefined;
			let runtimeReported = false;
			const activate = (cwd: string, model: unknown) => {
				const pool = poolFor(model);
				if (pool && current.activate(cwd, [pool])) pi.appendEntry(USED_POOL, { pool });
			};
			const onInit = (cwd: string, model: unknown) => {
				if (typeof model !== "string" || !model.trim()) return;
				runtimeReported = true;
				activate(cwd, model);
			};
			return {
				onInit,
				onSuccess(cwd: string, pinnedModel: string | undefined, usage: AgyUsage | undefined) {
					if (runtimeReported || !pinnedModel) return;
					const counts = [
						usage?.total_tokens,
						usage?.input_tokens,
						usage?.output_tokens,
						usage?.thinking_tokens,
						usage?.cache_read_tokens,
					];
					if (counts.some((n) => typeof n === "number" && Number.isFinite(n) && n > 0)) {
						activate(cwd, pinnedModel);
					}
				},
			};
		},
	};
}
