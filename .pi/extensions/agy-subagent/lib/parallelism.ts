/**
 * Per-cwd mutex for agy runs.
 *
 * agy writes directly into the shared workspace, so two concurrent
 * agy_run tasks on the same directory can overwrite each other's files.
 * This lock serializes runs per resolved cwd (case-insensitive on Windows).
 *
 * Strategies:
 *   - "fail": acquire() throws immediately when the cwd is busy (default).
 *   - "wait": acquire() queues behind the current holder and resolves when
 *     the lock is free (or throws when the abort signal fires first).
 */

import { normalizeCwdKey } from "./conversations.js";

export type SameCwdStrategy = "fail" | "wait";

export class CwdLock {
	/** Queue tail per normalized cwd: resolves when this holder releases. */
	private tails = new Map<string, Promise<void>>();
	/** Keys currently held (granted) — queued waiters are NOT holders. */
	private holders = new Set<string>();

	isLocked(cwd: string): boolean {
		return this.holders.has(normalizeCwdKey(cwd));
	}

	heldCwds(): string[] {
		return [...this.holders];
	}

	/**
	 * Acquire the lock for a cwd. Returns the release function; call it when
	 * the critical section ends. With strategy "fail" it throws immediately
	 * when the cwd is busy. With "wait" it queues behind current work.
	 */
	async acquire(cwd: string, strategy: SameCwdStrategy, signal?: AbortSignal): Promise<() => void> {
		const key = normalizeCwdKey(cwd);
		const prev = this.tails.get(key);

		if (prev && this.holders.has(key)) {
			if (strategy === "fail") {
				throw new Error(
					"agy_run: another agy task is already running in this working directory. " +
						"Wait for it to finish before starting another run on the same cwd, or set " +
						'`"parallelism": { "sameCwd": "wait" }` in .pi/antigravity.json to queue instead of failing.',
				);
			}
			if (signal?.aborted) {
				throw new Error("agy_run: aborted while waiting for the previous agy task on this cwd to finish.");
			}
		}

		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		// Serialize future acquirers behind our gate (even while we wait).
		this.tails.set(
			key,
			(prev ?? Promise.resolve()).then(() => gate),
		);

		if (prev && this.holders.has(key)) {
			// "wait" strategy: block until the current holder releases, unless
			// the abort signal fires first.
			const abortError = () =>
				new Error("agy_run: aborted while waiting for the previous agy task on this cwd to finish.");
			const abortPromise = signal
				? new Promise<never>((_, reject) => {
						if (signal.aborted) {
							reject(abortError());
						} else {
							signal.addEventListener("abort", () => reject(abortError()), { once: true });
						}
					})
				: null;
			try {
				await (abortPromise ? Promise.race([prev, abortPromise]) : prev);
			} catch (e) {
				release(); // unblock the queue before bailing out
				throw e;
			}
		}

		this.holders.add(key);
		return () => {
			this.holders.delete(key);
			release();
		};
	}
}
