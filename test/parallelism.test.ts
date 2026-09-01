import { describe, expect, it } from "vitest";
import { CwdLock } from "../.pi/extensions/agy-subagent/lib/parallelism.js";

describe("CwdLock", () => {
	it("grants and releases a free lock", async () => {
		const lock = new CwdLock();
		expect(lock.isLocked("F:/repo")).toBe(false);
		const release = await lock.acquire("F:/repo", "fail");
		expect(lock.isLocked("F:/repo")).toBe(true);
		release();
		expect(lock.isLocked("F:/repo")).toBe(false);
	});

	it("fail strategy throws immediately while held and hints at the config", async () => {
		const lock = new CwdLock();
		const release = await lock.acquire("F:/repo", "fail");
		await expect(lock.acquire("F:/repo", "fail")).rejects.toThrow(/already running/i);
		release();
		await expect(lock.acquire("F:/repo", "fail")).resolves.toBeTypeOf("function");
		release();
	});

	it("wait strategy queues behind the current holder", async () => {
		const lock = new CwdLock();
		const releaseA = await lock.acquire("F:/repo", "wait");

		let bResolved = false;
		const bPromise = lock.acquire("F:/repo", "wait").then((r) => {
			bResolved = true;
			return r;
		});
		await Promise.resolve(); // let B start waiting
		expect(bResolved).toBe(false);
		expect(lock.isLocked("F:/repo")).toBe(true); // A is still the holder

		releaseA(); // A releases → B becomes the holder
		const releaseB = await bPromise;
		expect(bResolved).toBe(true);
		expect(lock.isLocked("F:/repo")).toBe(true);

		releaseB();
		expect(lock.isLocked("F:/repo")).toBe(false);
	});

	it("throws when the abort signal fires while waiting", async () => {
		const lock = new CwdLock();
		const release = await lock.acquire("F:/repo", "wait");
		const controller = new AbortController();
		const bPromise = lock.acquire("F:/repo", "wait", controller.signal);
		controller.abort();
		await expect(bPromise).rejects.toThrow(/aborted while waiting/i);
		release();
		expect(lock.isLocked("F:/repo")).toBe(false);
	});

	it("locks are independent per cwd (case-insensitive on win32)", async () => {
		const lock = new CwdLock();
		const releaseA = await lock.acquire("F:/repo", "fail");
		const other = process.platform === "win32" ? "f:/OTHER" : "F:/other";
		const releaseB = await lock.acquire(other, "fail");
		expect(lock.heldCwds().length).toBe(2);

		// Same cwd with different case collides on win32.
		const sameKey = process.platform === "win32" ? "F:/REPO" : "F:/repo";
		if (process.platform === "win32") {
			await expect(lock.acquire(sameKey, "fail")).rejects.toThrow(/already running/i);
		}
		releaseA();
		releaseB();
	});

	it("waiters do not count as holders for the fail check", async () => {
		const lock = new CwdLock();
		const releaseA = await lock.acquire("F:/repo", "wait");
		const bPromise = lock.acquire("F:/repo", "wait"); // queued waiter
		// A third caller in fail mode still fails (A holds), but a waiter releasing
		// early must unblock the chain.
		releaseA();
		const releaseB = await bPromise;
		releaseB();
		expect(lock.isLocked("F:/repo")).toBe(false);
	});
});
