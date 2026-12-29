import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AllotmentReservation } from "./AllotmentReservation.js";
import {
  allotmentUnavailableError,
  isAllotmentUnavailableError,
} from "./errors.js";
import { AIMDLimit } from "./limit/AIMDLimit.js";
import { FixedLimit } from "./limit/FixedLimit.js";
import { SettableLimit } from "./limit/SettableLimit.js";
import type { AdaptiveLimit } from "./limit/StreamingLimit.js";
import type {
  AcquireOptions,
  AcquireStrategy,
  AllotmentUnavailableStrategy,
  LimitAllotment,
  Result,
} from "./types/Strategy.js";
import { Limiter, sharedStallLogs } from "./Limiter.js";
import {
  BlockingBacklogRejection,
  MAX_TIMEOUT,
  type BlockingBacklogRejectionOptions,
} from "./limiter/allocation-unavailable-strategies/BlockingBacklogRejection.js";
import type {
  Counter,
  DistributionMetric,
  Gauge,
  MetricRegistry,
} from "./MetricRegistry.js";
import { MetricIds } from "./MetricRegistry.js";
import { AdaptiveTimeoutError, isAdaptiveTimeoutError } from "./RunResult.js";
import { LinkedWaiterQueue } from "./utils/LinkedWaiterQueue.js";
import { SemaphoreStrategy } from "./limiter/acquire-strategies/SemaphoreStrategy.js";

/** Acquires, and asserts that the limiter gave an allotment. */
async function acquireOk<ContextT>(
  limiter: Limiter<ContextT>,
  options?: AcquireOptions<ContextT>,
): Promise<LimitAllotment> {
  const result = await limiter.acquire(options);
  assert.ok(result.ok, "expected an allotment");
  return result.value;
}

/** Asserts that an acquire resolved without an allotment. */
async function assertUnavailable(
  pending: Promise<Result<LimitAllotment>>,
  message = "expected no allotment",
): Promise<void> {
  const result = await pending;
  assert.equal(result.ok, false, message);
  assert.ok(isAllotmentUnavailableError(result.error));
}

type BlockingOptions<ContextT> = Partial<
  Pick<
    BlockingBacklogRejectionOptions<ContextT, object>,
    "backlogSize" | "backlogTimeout"
  >
>;

function makeFifoBlockingRejection<ContextT>(
  options: BlockingOptions<ContextT> = {},
): BlockingBacklogRejection<ContextT, object> {
  return new BlockingBacklogRejection<ContextT, object>({
    backlogSize: options.backlogSize ?? Number.POSITIVE_INFINITY,
    backlogTimeout: options.backlogTimeout ?? MAX_TIMEOUT,
    enqueueOptions: { direction: "back" },
    queue: new LinkedWaiterQueue(),
  });
}

describe("Limiter (default SemaphoreStrategy)", () => {
  it("should use limiter capacity until total limit is reached", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(10),
    });

    for (let i = 0; i < 10; i++) {
      const listener = await acquireOk(limiter, { context: "test" });
      assert.ok(listener, `Should acquire token ${i}`);
    }

    await assertUnavailable(
      limiter.acquire({ context: "test" }),
      "Should give no allotment when at limit",
    );
  });

  it("should release limit when allotment completes", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
    });

    const listener1 = await acquireOk(limiter, { context: "test" });
    assert.ok(listener1);

    await assertUnavailable(limiter.acquire({ context: "test" }));

    await listener1.releaseAndRecordSuccess();
    const listener2 = await acquireOk(limiter, { context: "test" });
    assert.ok(listener2, "Should be able to acquire after release");
  });

  it("should bypass limit when bypass resolver returns true", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
      bypassResolver: (ctx) => ctx === "admin",
    });

    const listener1 = await acquireOk(limiter, { context: "normal" });
    assert.ok(listener1);
    await assertUnavailable(limiter.acquire({ context: "normal" }));

    const bypass = await acquireOk(limiter, { context: "admin" });
    assert.ok(bypass, "Admin should bypass the limit");
  });

  it("should bypass when any bypass resolver matches", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
      bypassResolver: (ctx) => ctx.startsWith("internal-") || ctx === "admin",
    });

    const listener1 = await acquireOk(limiter, { context: "normal" });
    assert.ok(listener1);
    await assertUnavailable(limiter.acquire({ context: "normal" }));

    assert.ok(
      (await limiter.acquire({ context: "internal-health" })).ok,
      "Internal request should bypass",
    );
    assert.ok(
      (await limiter.acquire({ context: "admin" })).ok,
      "Admin should bypass",
    );
  });

  it("should not bypass when no resolver is configured", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
    });

    const listener1 = await acquireOk(limiter, { context: "admin" });
    assert.ok(listener1);

    await assertUnavailable(limiter.acquire({ context: "admin" }));
  });

  it("should track inflight count correctly", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(10),
    });

    assert.equal(limiter.getInflight(), 0);

    const listener = await acquireOk(limiter, { context: "test" });
    assert.equal(limiter.getInflight(), 1);

    await listener.releaseAndRecordSuccess();
    assert.equal(limiter.getInflight(), 0);
  });

  it("should adjust permits when limit changes", async () => {
    const limit = new SettableLimit(5);
    const limiter = new Limiter<string>({ limit });

    for (let i = 0; i < 5; i++) {
      await acquireOk(limiter, { context: "test" });
    }
    await assertUnavailable(limiter.acquire({ context: "test" }));

    limit.setLimit(10);

    const extra = await acquireOk(limiter, { context: "test" });
    assert.ok(extra, "Should acquire after limit increase");
  });

  it("drives a strategy's two-phase API through reserve+commit on success and reserve+release on completion", async () => {
    const reserveCalls: string[] = [];
    const commitCalls: string[] = [];
    const cancelCalls: string[] = [];
    const releasedCalls: string[] = [];
    let permits = 1;

    const acquireStrategy: AcquireStrategy<string> = {
      tryReserveAllotment(ctx) {
        reserveCalls.push(ctx);
        if (permits <= 0) return undefined;
        permits--;
        return new AllotmentReservation(
          () => {
            commitCalls.push(ctx);
          },
          () => {
            cancelCalls.push(ctx);
            permits++;
          },
        );
      },
      onAllotmentReleased(ctx) {
        releasedCalls.push(ctx);
        permits++;
      },
    };

    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
      acquireStrategy,
    });

    const first = await acquireOk(limiter, { context: "a" });
    assert.ok(first, "first acquire is admitted");
    assert.deepEqual(reserveCalls, ["a"]);
    assert.deepEqual(commitCalls, ["a"], "Limiter must commit on success");
    assert.deepEqual(cancelCalls, []);

    await assertUnavailable(
      limiter.acquire({ context: "b" }),
      "no permits left",
    );
    assert.deepEqual(reserveCalls, ["a", "b"]);
    assert.deepEqual(
      cancelCalls,
      [],
      "Limiter must NOT cancel a reservation that was never granted",
    );

    await first.releaseAndRecordSuccess();
    assert.deepEqual(releasedCalls, ["a"]);

    const third = await acquireOk(limiter, { context: "c" });
    assert.ok(third, "permit returned via release; next acquire is admitted");
    assert.deepEqual(commitCalls, ["a", "c"]);
  });

  it("should forward limit changes to rejection strategy", () => {
    const limit = new SettableLimit(2);
    const limitChanges: Array<{ oldLimit: number; newLimit: number }> = [];
    const rejectionStrategy: AllotmentUnavailableStrategy<string> = {
      onAllotmentUnavailable() {
        return Promise.resolve({
          ok: false,
          error: allotmentUnavailableError({ message: "refused" }),
        });
      },
      onAllotmentReleased() {},
      onLimitChanged(oldLimit, newLimit) {
        limitChanges.push({ oldLimit, newLimit });
      },
    };

    new Limiter<string>({
      limit,
      allotmentUnavailableStrategy: rejectionStrategy,
    });
    limit.setLimit(4);

    assert.deepEqual(limitChanges, [{ oldLimit: 2, newLimit: 4 }]);
  });

  it("should release permits on ignore", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
    });

    const listener = await acquireOk(limiter, { context: "test" });
    await listener.releaseAndIgnore();

    const next = await acquireOk(limiter, { context: "test" });
    assert.ok(next, "Should acquire after releaseAndIgnore release");
  });

  it("should release permits on dropped", async () => {
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
    });

    const listener = await acquireOk(limiter, { context: "test" });
    await listener.releaseAndRecordDropped();

    const next = await acquireOk(limiter, { context: "test" });
    assert.ok(next, "Should acquire after releaseAndRecordDropped release");
  });

  it("should measure RTT before awaiting onAllotmentReleased", async () => {
    let now = 100;
    const samples: Array<{
      startTime: number;
      rtt: number;
      inflight: number;
      didDrop: boolean;
    }> = [];

    const limit: AdaptiveLimit = {
      get currentLimit() {
        return 1;
      },
      subscribe() {
        return () => {};
      },
      addSample(startTime, rtt, inflight, didDrop, _operationName) {
        samples.push({ startTime, rtt, inflight, didDrop });
      },
    };

    let resolveRelease: (() => void) | undefined;
    const releaseGate = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    const acquireStrategy: AcquireStrategy<string> = {
      tryReserveAllotment() {
        return new AllotmentReservation(
          () => {},
          () => {},
        );
      },
      async onAllotmentReleased() {
        await releaseGate;
      },
      onLimitChanged() {},
    };

    const limiter = new Limiter<string>({
      limit,
      acquireStrategy,
      clock: () => now,
    });

    const allotment = await acquireOk(limiter, { context: "test" });
    assert.ok(allotment);

    now = 130;
    const releasePromise = allotment.releaseAndRecordSuccess();

    // Advance time while strategy cleanup is still pending; this should not
    // affect the RTT sample.
    now = 1000;
    resolveRelease?.();
    await releasePromise;

    assert.equal(samples.length, 1);
    assert.deepEqual(samples[0], {
      startTime: 100,
      rtt: 30,
      inflight: 1,
      didDrop: false,
    });
  });

  it("leaves the time that reservation.commit() takes out of the RTT", async () => {
    let now = 100;
    const samples: Array<{ startTime: number; rtt: number }> = [];
    const acquireTimes: number[] = [];

    const limit: AdaptiveLimit = {
      get currentLimit() {
        return 1;
      },
      subscribe() {
        return () => {};
      },
      addSample(startTime, rtt) {
        samples.push({ startTime, rtt });
      },
    };

    // An async commit that takes 50ms, as a commit that talks to a remote
    // store might.
    const acquireStrategy: AcquireStrategy<void> = {
      tryReserveAllotment() {
        return new AllotmentReservation(
          async () => {
            await Promise.resolve();
            now += 50;
          },
          () => {},
        );
      },
      onAllotmentReleased() {},
    };

    const limiter = new Limiter<void>({
      limit,
      acquireStrategy,
      clock: () => now,
      metricRegistry: {
        counter: () => ({ add() {} }),
        gauge: () => ({ record() {} }),
        distribution: (id, tags) => ({
          addSample(value) {
            if (
              id === MetricIds.ACQUIRE_TIME_NAME &&
              tags?.status === "success"
            ) {
              acquireTimes.push(value);
            }
          },
        }),
      },
    });

    const allotment = await acquireOk(limiter, {});
    now += 30;
    await allotment.releaseAndRecordSuccess();

    assert.deepEqual(samples, [{ startTime: 150, rtt: 30 }]);
    // The acquire time does include the commit: the caller waited for it.
    assert.deepEqual(acquireTimes, [50]);
  });

  it("records no success sample when the clock throws right after the commit, but still records a drop", async () => {
    let now = 100;
    let throwOnRead: number | undefined;
    let reads = 0;
    const samples: Array<{ startTime: number; rtt: number; didDrop: boolean }> =
      [];
    const acquireTimes: number[] = [];

    const limit: AdaptiveLimit = {
      get currentLimit() {
        return 2;
      },
      subscribe() {
        return () => {};
      },
      addSample(startTime, rtt, _inflight, didDrop) {
        samples.push({ startTime, rtt, didDrop });
      },
    };

    const limiter = new Limiter<void>({
      limit,
      clock: () => {
        reads++;
        if (reads === throwOnRead) throw new Error("clock failed");
        return now;
      },
      metricRegistry: {
        counter: () => ({ add() {} }),
        gauge: () => ({ record() {} }),
        distribution: (id, tags) => ({
          addSample(value) {
            if (
              id === MetricIds.ACQUIRE_TIME_NAME &&
              tags?.status === "success"
            ) {
              acquireTimes.push(value);
            }
          },
        }),
      },
    });

    // Reads per acquire: the acquire start, the read before the commit, then
    // the read after the commit (the 3rd), which throws.
    reads = 0;
    throwOnRead = 3;
    const ok = await acquireOk(limiter, {});
    reads = 0;
    throwOnRead = 3;
    const dropped = await acquireOk(limiter, {});
    throwOnRead = undefined;

    now = 130;
    await ok.releaseAndRecordSuccess();
    await dropped.releaseAndRecordDropped();

    assert.deepEqual(acquireTimes, []);
    assert.deepEqual(samples, [{ startTime: 130, rtt: 0, didDrop: true }]);
  });

  describe("release weight", () => {
    const recordWeights = () => {
      const weights: Array<{ didDrop: boolean; weight: number | undefined }> =
        [];
      const limit: AdaptiveLimit = {
        get currentLimit() {
          return 10;
        },
        subscribe() {
          return () => {};
        },
        addSample(
          _startTime,
          _rtt,
          _inflight,
          didDrop,
          _operationName,
          weight,
        ) {
          weights.push({ didDrop, weight });
        },
      };
      return { limiter: new Limiter<void>({ limit }), weights };
    };

    it("passes the weight of a success to addSample", async () => {
      const { limiter, weights } = recordWeights();
      const allotment = await acquireOk(limiter);
      assert.ok(allotment);

      await allotment.releaseAndRecordSuccess(20);

      assert.deepEqual(weights, [{ didDrop: false, weight: 20 }]);
    });

    it("passes the weight of a drop to addSample", async () => {
      const { limiter, weights } = recordWeights();
      const allotment = await acquireOk(limiter);
      assert.ok(allotment);

      await allotment.releaseAndRecordDropped(3);

      assert.deepEqual(weights, [{ didDrop: true, weight: 3 }]);
    });

    it("passes no weight when the release gives none", async () => {
      const { limiter, weights } = recordWeights();
      const first = await acquireOk(limiter);
      const second = await acquireOk(limiter);
      assert.ok(first);
      assert.ok(second);

      await first.releaseAndRecordSuccess();
      await second.releaseAndRecordDropped();

      assert.deepEqual(weights, [
        { didDrop: false, weight: undefined },
        { didDrop: true, weight: undefined },
      ]);
    });
  });

  describe("idempotent allotment release", () => {
    it("calling releaseAndRecordSuccess twice does not double-decrement inflight", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(2) });
      const a = await acquireOk(limiter, {});
      assert.ok(a);

      assert.equal(limiter.getInflight(), 1);
      await a.releaseAndRecordSuccess();
      assert.equal(limiter.getInflight(), 0);
      await a.releaseAndRecordSuccess();
      assert.equal(limiter.getInflight(), 0, "second call should be a no-op");
    });

    it("calling releaseAndIgnore twice does not double-decrement inflight", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(2) });
      const a = await acquireOk(limiter, {});
      assert.ok(a);

      await a.releaseAndIgnore();
      assert.equal(limiter.getInflight(), 0);
      await a.releaseAndIgnore();
      assert.equal(limiter.getInflight(), 0, "second call should be a no-op");
    });

    it("calling releaseAndRecordDropped twice does not double-decrement inflight", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(2) });
      const a = await acquireOk(limiter, {});
      assert.ok(a);

      await a.releaseAndRecordDropped();
      assert.equal(limiter.getInflight(), 0);
      await a.releaseAndRecordDropped();
      assert.equal(limiter.getInflight(), 0, "second call should be a no-op");
    });

    it("calling different release methods on the same allotment only runs the first", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(2) });
      const a = await acquireOk(limiter, {});
      assert.ok(a);

      assert.equal(limiter.getInflight(), 1);
      await a.releaseAndIgnore();
      assert.equal(limiter.getInflight(), 0);

      await a.releaseAndRecordSuccess();
      assert.equal(limiter.getInflight(), 0, "should not decrement again");

      await a.releaseAndRecordDropped();
      assert.equal(limiter.getInflight(), 0, "should not decrement again");
    });

    it("second release does not produce an unhandled rejection when fire-and-forget", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(2) });
      const a = await acquireOk(limiter, {});
      assert.ok(a);

      await a.releaseAndIgnore();

      let unhandledRejection: unknown;
      const onUnhandled = (reason: unknown) => {
        unhandledRejection = reason;
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        // Intentionally fire-and-forget: do not await
        a.releaseAndIgnore();
        // Allow microtasks and a macrotask tick to settle
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        assert.equal(
          unhandledRejection,
          undefined,
          "duplicate release must not produce an unhandled rejection",
        );
      } finally {
        process.removeListener("unhandledRejection", onUnhandled);
      }
    });

    it("idempotent release does not double-release semaphore permits", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(1) });
      const a = await acquireOk(limiter, {});
      assert.ok(a);

      await a.releaseAndRecordSuccess();
      await a.releaseAndRecordSuccess();

      // Only one slot should be available
      const b = await acquireOk(limiter, {});
      assert.ok(b);
      await assertUnavailable(
        limiter.acquire({}),
        "only 1 slot available, not 2 from double-release",
      );
      await b.releaseAndRecordSuccess();
    });
  });

  describe("release does not wait for the backlog", () => {
    for (const release of [
      "releaseAndRecordSuccess",
      "releaseAndIgnore",
      "releaseAndRecordDropped",
    ] as const) {
      it(`${release} settles while a waiter's retry is still running`, async () => {
        const inner = new SemaphoreStrategy(1);
        const gate = Promise.withResolvers<void>();
        let retries = 0;
        const limiter = new Limiter<string>({
          limit: new FixedLimit(1),
          acquireStrategy: {
            async tryReserveAllotment(context) {
              const reservation = inner.tryReserveAllotment();
              if (reservation && context === "waiter") {
                retries++;
                await gate.promise;
              }
              return reservation;
            },
            onAllotmentReleased: () => inner.onAllotmentReleased(),
          },
          allotmentUnavailableStrategy: new BlockingBacklogRejection({
            backlogSize: 10,
            backlogTimeout: 1_000,
            queue: new LinkedWaiterQueue(),
            enqueueOptions: { direction: "back" },
          }),
        });

        const first = await acquireOk(limiter, { context: "first" });
        const waiter = acquireOk(limiter, { context: "waiter" });
        await new Promise((resolve) => setImmediate(resolve));

        let released = false;
        void first[release]().then(() => {
          released = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(retries, 1, "the release still starts the retry");
        assert.equal(released, true, "the release waited for the retry");

        gate.resolve();
        await (await waiter).releaseAndIgnore();
      });
    }
  });

  describe("abort signal", () => {
    it("rejects with the abort reason when signal is already aborted before acquire", async () => {
      const limiter = new Limiter<void>({ limit: new FixedLimit(10) });
      const ac = new AbortController();
      ac.abort();

      await assert.rejects(
        limiter.acquire({ signal: ac.signal }),
        (error) => error === ac.signal.reason,
      );
      assert.equal(limiter.getInflight(), 0);
    });

    it("cleans up acquired allotment if signal aborts during tryReserveAllotment await", async () => {
      const ac = new AbortController();
      let resolveReserve: ((v: AllotmentReservation) => void) | undefined;

      const acquireStrategy: AcquireStrategy<void> = {
        tryReserveAllotment() {
          return new Promise<AllotmentReservation>((resolve) => {
            resolveReserve = resolve;
          });
        },
        async onAllotmentReleased() {},
      };

      const limiter = new Limiter<void>({
        limit: new FixedLimit(10),
        acquireStrategy,
      });

      const acquirePromise = limiter.acquire({ signal: ac.signal });

      // Abort while tryReserveAllotment is pending
      ac.abort();
      resolveReserve!(
        new AllotmentReservation(
          () => {},
          () => {},
        ),
      );

      await assert.rejects(
        acquirePromise,
        (error) => error === ac.signal.reason,
        "should reject with the abort reason after abort",
      );
      assert.equal(limiter.getInflight(), 0, "inflight should return to 0");
    });

    it("rejects with the abort reason when signal aborts before rejection strategy is entered", async () => {
      const ac = new AbortController();
      let retryCalled = false;

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        allotmentUnavailableStrategy: {
          onAllotmentUnavailable() {
            retryCalled = true;
            return Promise.resolve({
              ok: false,
              error: allotmentUnavailableError({ message: "refused" }),
            });
          },
          onAllotmentReleased() {},
        },
      });

      const holder = await acquireOk(limiter, {});
      assert.ok(holder);

      // Abort after the acquire starts but the reservation will fail.
      // The abort check happens between tryReserveAllotment failing and
      // entering the rejection strategy.
      ac.abort();
      await assert.rejects(
        limiter.acquire({ signal: ac.signal }),
        (error) => error === ac.signal.reason,
      );
      assert.equal(
        retryCalled,
        false,
        "rejection strategy should not be entered",
      );

      await holder!.releaseAndRecordSuccess();
    });

    it("inflight stays consistent through abort+release cycles", async () => {
      const limiter = new Limiter<void>({
        limit: new FixedLimit(2),
        allotmentUnavailableStrategy: makeFifoBlockingRejection({
          backlogTimeout: 5_000,
        }),
      });

      const h1 = await acquireOk(limiter, {});
      const h2 = await acquireOk(limiter, {});
      assert.ok(h1);
      assert.ok(h2);
      assert.equal(limiter.getInflight(), 2);

      const ac = new AbortController();
      const abortedPromise = limiter.acquire({ signal: ac.signal });

      ac.abort();
      await assert.rejects(
        abortedPromise,
        (error) => error === ac.signal.reason,
      );
      assert.equal(
        limiter.getInflight(),
        2,
        "aborted acquire should not affect inflight",
      );

      await h1!.releaseAndRecordSuccess();
      assert.equal(limiter.getInflight(), 1);

      await h2!.releaseAndRecordSuccess();
      assert.equal(limiter.getInflight(), 0);
    });

    it("does not leak permits when abort races with blocking acquire across multiple slots", async () => {
      const limiter = new Limiter<void>({
        limit: new FixedLimit(3),
        allotmentUnavailableStrategy: makeFifoBlockingRejection({
          backlogTimeout: 5_000,
          backlogSize: 10,
        }),
      });

      const holders = await Promise.all([
        acquireOk(limiter, {}),
        acquireOk(limiter, {}),
        acquireOk(limiter, {}),
      ]);
      for (const h of holders) assert.ok(h);
      assert.equal(limiter.getInflight(), 3);

      const controllers = Array.from(
        { length: 5 },
        () => new AbortController(),
      );
      const abortPromises = controllers.map((ac) =>
        limiter.acquire({ signal: ac.signal }),
      );

      for (const ac of controllers) ac.abort();
      for (const [i, p] of abortPromises.entries()) {
        await assert.rejects(
          p,
          (error) => error === controllers[i]!.signal.reason,
        );
      }

      assert.equal(limiter.getInflight(), 3);

      for (const h of holders) await h!.releaseAndRecordSuccess();
      assert.equal(limiter.getInflight(), 0);

      // All 3 slots should be available
      const fresh = await Promise.all([
        acquireOk(limiter, {}),
        acquireOk(limiter, {}),
        acquireOk(limiter, {}),
      ]);
      for (const f of fresh) assert.ok(f);
      assert.equal(limiter.getInflight(), 3);
      for (const f of fresh) await f!.releaseAndRecordSuccess();
    });

    it("abort during blocking wait does not prevent subsequent non-aborted acquires", async () => {
      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        allotmentUnavailableStrategy: makeFifoBlockingRejection({
          backlogTimeout: 5_000,
        }),
      });

      const holder = await acquireOk(limiter, {});
      assert.ok(holder);

      const ac = new AbortController();
      const abortedPromise = limiter.acquire({ signal: ac.signal });

      ac.abort();
      await assert.rejects(
        abortedPromise,
        (error) => error === ac.signal.reason,
      );

      const nextPromise = acquireOk(limiter, {});
      await holder!.releaseAndRecordSuccess();

      const next = await Promise.race([
        nextPromise,
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 500)),
      ]);
      assert.ok(next, "non-aborted acquire should succeed after release");
      await next!.releaseAndRecordSuccess();
    });

    it("cleans up if signal aborts after queued retry acquires an allotment", async () => {
      const ac = new AbortController();
      let resolveRetryStarted: (() => void) | undefined;
      const retryStarted = new Promise<void>((resolve) => {
        resolveRetryStarted = resolve;
      });
      let resolveReturnFromStrategy: (() => void) | undefined;
      const returnFromStrategy = new Promise<void>((resolve) => {
        resolveReturnFromStrategy = resolve;
      });

      const rejectionStrategy: AllotmentUnavailableStrategy<void> = {
        async onAllotmentUnavailable(_ctx, retry) {
          const allotment = await retry(undefined);
          resolveRetryStarted?.();
          await returnFromStrategy;
          assert.ok(allotment);
          return { ok: true, value: allotment };
        },
        onAllotmentReleased() {},
      };

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        allotmentUnavailableStrategy: rejectionStrategy,
      });

      const holder = await acquireOk(limiter, {});
      assert.ok(holder);

      const queued = limiter.acquire({ signal: ac.signal });
      await holder.releaseAndRecordSuccess();
      await retryStarted;

      assert.equal(limiter.getInflight(), 1);
      ac.abort();
      resolveReturnFromStrategy?.();

      await assert.rejects(queued, (error) => error === ac.signal.reason);
      assert.equal(
        limiter.getInflight(),
        0,
        "aborted queued acquire should release the acquired allotment",
      );

      const fresh = await acquireOk(limiter, {});
      assert.ok(fresh, "slot should be available after abort cleanup");
      await fresh.releaseAndRecordSuccess();
    });
  });

  describe("AdaptiveTimeoutError", () => {
    it("provides an error type guard", () => {
      assert.equal(isAdaptiveTimeoutError(new AdaptiveTimeoutError("x")), true);
      assert.equal(isAdaptiveTimeoutError({ code: "ADAPTIVE_TIMEOUT" }), true);
      assert.equal(isAdaptiveTimeoutError(new Error("x")), false);
    });
  });

  describe("recovery probe", () => {
    /**
     * Minimal fake timer used to drive the limiter's probe state machine
     * deterministically. Tasks fire in order of scheduled time when
     * {@link FakeTimer.advance} is called.
     */
    class FakeTimer {
      now = 0;
      private nextHandle = 1;
      private readonly tasks = new Map<
        number,
        { fn: () => void; at: number }
      >();

      readonly setTimeout = (fn: () => void, ms: number): number => {
        const handle = this.nextHandle++;
        this.tasks.set(handle, { fn, at: this.now + ms });
        return handle;
      };

      readonly clearTimeout = (handle: unknown): void => {
        if (typeof handle === "number") this.tasks.delete(handle);
      };

      pendingCount(): number {
        return this.tasks.size;
      }

      pendingMs(): number | undefined {
        let earliest: number | undefined;
        for (const t of this.tasks.values()) {
          if (earliest === undefined || t.at < earliest) earliest = t.at;
        }
        return earliest === undefined ? undefined : earliest - this.now;
      }

      /** Advance time by `ms`, firing any tasks whose deadline has passed. */
      advance(ms: number): number {
        this.now += ms;
        const due = [...this.tasks].filter(([, t]) => t.at <= this.now);
        due.sort((a, b) => a[1].at - b[1].at);
        for (const [h] of due) this.tasks.delete(h);
        for (const [, t] of due) t.fn();
        return due.length;
      }
    }

    /**
     * Helper: build a limiter with AIMD-based probing and a fake timer.
     * AIMD with `initialLimit: 1, minLimit: 0` and no jitter collapses
     * to 0 on a single drop, which makes the test scenarios easy to set up.
     */
    function makeAimdLimiter(opts?: {
      timeout?: number;
      jitter?: number;
      maxMs?: number;
    }) {
      const timer = new FakeTimer();
      const limit = new AIMDLimit({
        initialLimit: 1,
        minLimit: 0,
        maxLimit: 100,
        decrease: { ratio: 0.9, jitter: 0 },
        timeout: opts?.timeout ?? 1_000,
      });
      const limiter = new Limiter<void>({
        limit,
        timer,
        recoveryProbe: {
          jitter: opts?.jitter ?? 0,
          maxMs: opts?.maxMs ?? 60_000,
        },
      });
      return { timer, limit, limiter };
    }

    it("arms a probe when the limit hits 0 with no inflight, and the probe raises the limit to 1", async () => {
      const { timer, limiter } = makeAimdLimiter({ timeout: 500 });

      const a = await acquireOk(limiter, {});
      assert.ok(a);
      assert.equal(limiter.getLimit(), 1);

      await a.releaseAndRecordDropped();

      assert.equal(limiter.getLimit(), 0, "limit should drop to 0");
      assert.equal(limiter.getInflight(), 0);
      assert.equal(timer.pendingCount(), 1, "probe should be armed");
      assert.equal(timer.pendingMs(), 500, "first probe at base = timeout");

      timer.advance(500);

      assert.equal(limiter.getLimit(), 1, "probe should raise limit to 1");
      assert.equal(timer.pendingCount(), 0);

      limiter.dispose();
    });

    it("does not arm a probe while requests are still inflight", async () => {
      const timer = new FakeTimer();
      // Two-shot AIMD: initialLimit 2 takes two drops, from two flights, to
      // reach 0.
      const limit = new AIMDLimit({
        initialLimit: 2,
        minLimit: 0,
        maxLimit: 100,
        decrease: { ratio: 0.5, jitter: 0 },
        timeout: 1_000,
      });
      const limiter = new Limiter<void>({
        limit,
        timer,
        recoveryProbe: { jitter: 0 },
      });

      const a = await acquireOk(limiter, {});
      const b = await acquireOk(limiter, {});
      assert.ok(a);
      assert.ok(b);

      await a.releaseAndRecordDropped();
      assert.equal(limiter.getLimit(), 1);
      assert.equal(limiter.getInflight(), 1);
      assert.equal(timer.pendingCount(), 0, "should not arm: inflight > 0");

      // `b` was admitted before the decrease, so its drop is the same
      // episode and does not cut the limit again. A request admitted after
      // the decrease can.
      await b.releaseAndIgnore();
      assert.equal(limiter.getLimit(), 1);
      assert.equal(timer.pendingCount(), 0, "should not arm: limit > 0");
      const c = await acquireOk(limiter, {});
      assert.ok(c);

      await c.releaseAndRecordDropped();
      assert.equal(limiter.getLimit(), 0);
      assert.equal(limiter.getInflight(), 0);
      assert.equal(
        timer.pendingCount(),
        1,
        "should arm once inflight drains and limit is still 0",
      );

      limiter.dispose();
    });

    it("rearms with exponentially-growing intervals on consecutive failed probes", async () => {
      const { timer, limiter } = makeAimdLimiter({ timeout: 200 });

      const a = await acquireOk(limiter, {});
      assert.ok(a);
      await a.releaseAndRecordDropped();

      assert.equal(timer.pendingMs(), 200, "n=0 → base");

      timer.advance(200);
      assert.equal(limiter.getLimit(), 1);

      // Probe-induced acquire that drops again -> back to 0, n becomes 1.
      const b = await acquireOk(limiter, {});
      assert.ok(b);
      await b.releaseAndRecordDropped();
      assert.equal(limiter.getLimit(), 0);
      assert.equal(timer.pendingMs(), 400, "n=1 → 2 * base");

      timer.advance(400);
      const c = await acquireOk(limiter, {});
      assert.ok(c);
      await c.releaseAndRecordDropped();
      assert.equal(timer.pendingMs(), 800, "n=2 → 4 * base");

      limiter.dispose();
    });

    it("resets the failure counter on a non-drop sample and cancels the pending probe", async () => {
      const { timer, limiter } = makeAimdLimiter({ timeout: 200 });

      // Run the failure ladder up to n=2.
      const a = await acquireOk(limiter, {});
      assert.ok(a);
      await a.releaseAndRecordDropped();
      timer.advance(200);

      const b = await acquireOk(limiter, {});
      assert.ok(b);
      await b.releaseAndRecordDropped();
      assert.equal(timer.pendingMs(), 400);

      // Cancel mid-wait by succeeding a request (e.g. a probe-fired request
      // that completed cleanly): the probe should be cancelled and the
      // counter reset.
      timer.advance(400);
      assert.equal(limiter.getLimit(), 1);

      const c = await acquireOk(limiter, {});
      assert.ok(c);
      await c.releaseAndRecordSuccess();

      assert.equal(
        timer.pendingCount(),
        0,
        "successful sample cancels any pending probe",
      );

      // Drop until we reach 0 again. AIMD increases on success, so the
      // limit climbed past 1 above and we need multiple drops to hit 0.
      while (limiter.getLimit() > 0) {
        const d = await acquireOk(limiter, {});
        assert.ok(d);
        await d.releaseAndRecordDropped();
      }
      assert.equal(timer.pendingMs(), 200, "counter reset → base interval");

      limiter.dispose();
    });

    it("caps a single probe interval at recoveryProbe.maxMs", async () => {
      const { timer, limiter } = makeAimdLimiter({
        timeout: 1_000,
        maxMs: 1_500,
      });

      const a = await acquireOk(limiter, {});
      assert.ok(a);
      await a.releaseAndRecordDropped();
      assert.equal(timer.pendingMs(), 1_000);

      timer.advance(1_000);
      const b = await acquireOk(limiter, {});
      assert.ok(b);
      await b.releaseAndRecordDropped();
      assert.equal(timer.pendingMs(), 1_500, "capped from 2_000 to 1_500");

      timer.advance(1_500);
      const c = await acquireOk(limiter, {});
      assert.ok(c);
      await c.releaseAndRecordDropped();
      assert.equal(timer.pendingMs(), 1_500, "stays capped");

      limiter.dispose();
    });

    it("applies symmetric jitter within the configured band", async () => {
      const observed = new Set<number>();
      for (let trial = 0; trial < 30; trial++) {
        const { timer, limiter } = makeAimdLimiter({
          timeout: 1_000,
          jitter: 0.2,
          maxMs: 10_000,
        });
        const a = await acquireOk(limiter, {});
        assert.ok(a);
        await a.releaseAndRecordDropped();
        const ms = timer.pendingMs()!;
        observed.add(ms);
        assert.ok(
          ms >= 800 && ms <= 1_200,
          `jittered interval out of band: ${ms}`,
        );
        limiter.dispose();
      }
      assert.ok(observed.size > 1, "jitter should produce varying intervals");
    });

    it("arms a probe immediately when constructed with an initial limit of 0", () => {
      const timer = new FakeTimer();
      // Strategy starts at 0 (e.g. a deserialized snapshot). Without
      // construction-time probe arming, the limiter would be permanently
      // stuck: no acquires can land, so no samples can arrive, so no probe
      // would ever be triggered.
      const limit = new AIMDLimit({
        initialLimit: 0,
        minLimit: 0,
        maxLimit: 100,
        decrease: { ratio: 0.9, jitter: 0 },
        timeout: 500,
      });
      const limiter = new Limiter<void>({
        limit,
        timer,
        recoveryProbe: { jitter: 0 },
      });

      assert.equal(limiter.getLimit(), 0);
      assert.equal(timer.pendingCount(), 1, "probe should arm at construction");
      assert.equal(timer.pendingMs(), 500);

      timer.advance(500);
      assert.equal(limiter.getLimit(), 1);

      limiter.dispose();
    });

    it("dispose() unsubscribes from the underlying limit so post-dispose limit changes are ignored", () => {
      const timer = new FakeTimer();
      const inner = new SettableLimit(5);
      const limiter = new Limiter<void>({
        limit: inner,
        timer,
        recoveryProbe: { jitter: 0 },
      });

      assert.equal(limiter.getLimit(), 5);
      limiter.dispose();
      inner.setLimit(42);
      assert.equal(
        limiter.getLimit(),
        5,
        "post-dispose changes to the inner limit must not leak back into the limiter",
      );
    });

    it("Symbol.dispose runs the same cleanup as dispose() (usable with `using`)", () => {
      const timer = new FakeTimer();
      const inner = new SettableLimit(5);

      {
        using limiter = new Limiter<void>({
          limit: inner,
          timer,
          recoveryProbe: { jitter: 0 },
        });
        assert.equal(limiter.getLimit(), 5);
      }

      // After the `using` block, the limiter should have unsubscribed from
      // `inner`, so further changes to `inner` would no longer propagate.
      // We can't observe the disposed limiter here since it's out of scope,
      // but we can at least confirm `inner.setLimit` doesn't throw and that
      // no listeners are still attached (changing `inner` would have thrown
      // had the listener captured a now-disposed `Limiter` whose state
      // accesses misbehaved).
      inner.setLimit(99);
    });

    it("dispose() is safe to call multiple times (idempotent)", () => {
      let unsubscribeCallCount = 0;
      const inner = new SettableLimit(5);
      const originalSubscribe = inner.subscribe.bind(inner);
      inner.subscribe = (listener) => {
        const unsub = originalSubscribe(listener);
        return () => {
          unsubscribeCallCount++;
          unsub();
        };
      };

      const limiter = new Limiter<void>({
        limit: inner,
        recoveryProbe: { jitter: 0 },
      });

      limiter.dispose();
      limiter.dispose();
      limiter.dispose();

      assert.equal(
        unsubscribeCallCount,
        1,
        "unsubscribeFromLimit must be called exactly once even with multiple dispose() calls",
      );
    });

    it("does not arm a new probe when an outstanding allotment releases after dispose()", async () => {
      const timer = new FakeTimer();
      const limit = new AIMDLimit({
        initialLimit: 1,
        minLimit: 0,
        maxLimit: 100,
        decrease: { ratio: 0.9, jitter: 0 },
        timeout: 500,
      });
      const limiter = new Limiter<void>({
        limit,
        timer,
        recoveryProbe: { jitter: 0 },
      });

      const allotment = await acquireOk(limiter, {});
      assert.ok(allotment);

      limiter.dispose();
      await allotment.releaseAndRecordDropped();

      assert.equal(
        timer.pendingCount(),
        0,
        "disposed limiter must not schedule a new recovery probe",
      );
    });

    it("does not arm a probe for limits that lack probe support (FixedLimit)", async () => {
      const timer = new FakeTimer();
      const limiter = new Limiter<void>({
        limit: new FixedLimit(0),
        timer,
        recoveryProbe: { jitter: 0 },
      });

      // Acquire is rejected since limit is 0; nothing inflight, nothing to
      // do. Confirm no probe is armed.
      await assertUnavailable(limiter.acquire({}));
      assert.equal(timer.pendingCount(), 0);

      limiter.dispose();
    });

    it("rejects invalid recoveryProbe options", () => {
      assert.throws(
        () =>
          new Limiter<void>({
            limit: new FixedLimit(1),
            recoveryProbe: { maxMs: 0 },
          }),
        /recoveryProbe\.maxMs must be a finite number > 0/,
      );
      assert.throws(
        () =>
          new Limiter<void>({
            limit: new FixedLimit(1),
            recoveryProbe: { jitter: 0.5 },
          }),
        /recoveryProbe\.jitter must be a finite number in/,
      );
      assert.throws(
        () =>
          new Limiter<void>({
            limit: new FixedLimit(1),
            recoveryProbe: { jitter: -0.1 },
          }),
        /recoveryProbe\.jitter must be a finite number in/,
      );
      assert.throws(
        () =>
          new Limiter<void>({
            limit: new FixedLimit(1),
            recoveryProbe: { jitter: Number.NaN },
          }),
        /recoveryProbe\.jitter must be a finite number in/,
      );
    });

    // `NaN <= 0` is `false`, so a NaN slips past the basic positivity check
    // unless we also test for finiteness. Without rejection, `Math.min(NaN,
    // base)` is NaN and `setTimeout(fn, NaN)` is coerced to ~1ms in Node,
    // silently turning a misconfiguration into a near-busy-loop probe.
    it("rejects NaN for recoveryProbe.maxMs", () => {
      assert.throws(
        () =>
          new Limiter<void>({
            limit: new FixedLimit(1),
            recoveryProbe: { maxMs: Number.NaN },
          }),
        /recoveryProbe\.maxMs must be a finite number > 0/,
      );
    });

    // Infinity passes a `> 0` check and would work downstream (`Math.min(Infinity,
    // base) === base`), but it's almost always a misconfiguration when it shows
    // up — usually from `maxMs: someBudget / 0` or similar. Reject it for
    // symmetry with NaN.
    it("rejects Infinity for recoveryProbe.maxMs", () => {
      assert.throws(
        () =>
          new Limiter<void>({
            limit: new FixedLimit(1),
            recoveryProbe: { maxMs: Number.POSITIVE_INFINITY },
          }),
        /recoveryProbe\.maxMs must be a finite number > 0/,
      );
    });
  });

  describe("acquire metrics semantics", () => {
    it("counts each failed tryReserveAllotment, including from retries", async () => {
      // Documents the current contract: `acquire_attempt{status=failed}`
      // tracks every `tryReserveAllotment` that returned `undefined`, NOT
      // the number of logical `acquire()` calls that ended up rejected. A
      // single logical acquire that is woken N-1 times before finally
      // landing therefore emits N failures + 1 success.
      const events: Array<{ id: string; status: string; delta: number }> = [];
      const collectingRegistry = makeRecordingMetricRegistry(events);

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: collectingRegistry,
        // Custom rejection strategy that retries N times before succeeding.
        allotmentUnavailableStrategy: {
          async onAllotmentUnavailable(_ctx, retry) {
            for (let attempt = 0; attempt < 3; attempt++) {
              const r = await retry(undefined);
              if (r) return { ok: true, value: r };
            }
            return {
              ok: false,
              error: allotmentUnavailableError({
                message: "retries exhausted",
              }),
            };
          },
          onAllotmentReleased() {},
        },
      });

      // Hold the only slot so all retries fail.
      const holder = await acquireOk(limiter, {});
      assert.ok(holder);

      // Issue an acquire that will retry 3 times and ultimately fail.
      await assertUnavailable(limiter.acquire({}));

      const failed = events.filter(
        (e) => e.id === MetricIds.ACQUIRE_ATTEMPT_NAME && e.status === "failed",
      );
      // 1 (initial) + 3 (retries) = 4 fails for one logical acquire.
      assert.equal(
        failed.length,
        4,
        "each tryReserveAllotment failure is counted",
      );

      await holder.releaseAndRecordSuccess();
    });

    it("counts retry that finally succeeds as one succeeded + N-1 failed", async () => {
      const events: Array<{ id: string; status: string; delta: number }> = [];
      const collectingRegistry = makeRecordingMetricRegistry(events);

      let releaseHolder: () => Promise<void> = async () => {};
      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: collectingRegistry,
        allotmentUnavailableStrategy: {
          async onAllotmentUnavailable(_ctx, retry) {
            // First retry will fail (slot still held). After we release the
            // holder, the second retry succeeds.
            const first = await retry(undefined);
            if (first) return { ok: true, value: first };
            await releaseHolder();
            const second = await retry(undefined);
            assert.ok(second);
            return { ok: true, value: second };
          },
          onAllotmentReleased() {},
        },
      });

      const holder = await acquireOk(limiter, {});
      assert.ok(holder);
      releaseHolder = async () => {
        await holder.releaseAndRecordSuccess();
      };

      const result = await acquireOk(limiter, {});
      assert.ok(result, "second retry should succeed after holder released");

      const failed = events.filter(
        (e) => e.id === MetricIds.ACQUIRE_ATTEMPT_NAME && e.status === "failed",
      ).length;
      const succeeded = events.filter(
        (e) =>
          e.id === MetricIds.ACQUIRE_ATTEMPT_NAME && e.status === "succeeded",
      ).length;

      assert.equal(failed, 2, "initial + first retry both counted as failed");
      assert.equal(
        succeeded,
        2,
        "holder-acquire + retry-acquire both counted as succeeded",
      );

      await result.releaseAndRecordSuccess();
    });
  });

  describe("bypass allotment", () => {
    it("counts a bypass acquire on the bypassed counter", async () => {
      const events: Array<{ id: string; status: string; delta: number }> = [];
      const limiter = new Limiter<string>({
        limit: new FixedLimit(0),
        bypassResolver: (ctx) => ctx === "vip",
        metricRegistry: makeRecordingMetricRegistry(events),
      });

      const allotment = await acquireOk(limiter, { context: "vip" });
      assert.ok(allotment);
      const bypassed = events.filter(
        (e) =>
          e.id === MetricIds.ACQUIRE_ATTEMPT_NAME && e.status === "bypassed",
      );
      assert.equal(bypassed.length, 1);
    });

    // Non-bypassed allotments are one-shot via `releaseStarted` (see the
    // `idempotent allotment release` suite). Bypassed allotments must
    // behave the same way so accidental double-release in user `finally`
    // blocks doesn't double-count metrics.
    it("is one-shot: double-release does not double-count metrics", async () => {
      const events: Array<{ id: string; status: string; delta: number }> = [];
      const limiter = new Limiter<string>({
        limit: new FixedLimit(0),
        bypassResolver: () => true,
        metricRegistry: makeRecordingMetricRegistry(events),
      });

      const a = await acquireOk(limiter, { context: "x" });
      assert.ok(a);
      await a.releaseAndRecordSuccess();
      await a.releaseAndRecordSuccess();
      await a.releaseAndIgnore();

      const successCount = events.filter(
        (e) => e.id === MetricIds.CALL_NAME && e.status === "success",
      ).length;
      const ignoredCount = events.filter(
        (e) => e.id === MetricIds.CALL_NAME && e.status === "ignored",
      ).length;
      assert.equal(
        successCount,
        1,
        "second releaseAndRecordSuccess should be a no-op",
      );
      assert.equal(
        ignoredCount,
        0,
        "subsequent releaseAndIgnore on already-released allotment should be a no-op",
      );
    });

    // Non-bypassed allotments tag their CALL_NAME counters with the
    // operation name (via `operationNameFor`). Bypassed allotments must
    // do the same so per-operation dashboards include bypassed traffic.
    it("tags success/ignored/dropped counters with operationNameFor when bypassing", async () => {
      const events: Array<{
        id: string;
        status: string;
        tags: Record<string, string>;
      }> = [];
      const recording: MetricRegistry = {
        counter(id, attrs) {
          return {
            add(_n, addTags) {
              events.push({
                id,
                status: attrs?.status ?? "",
                tags: { ...(attrs ?? {}), ...(addTags ?? {}) },
              });
            },
          };
        },
        gauge: () => ({ record() {} }),
        distribution: () => ({ addSample() {} }),
      };

      const limiter = new Limiter<string>({
        limit: new FixedLimit(0),
        bypassResolver: () => true,
        operationNameFor: (ctx) => ctx,
        metricRegistry: recording,
      });

      const a = await acquireOk(limiter, { context: "list-things" });
      assert.ok(a);
      await a.releaseAndRecordSuccess();

      const successEvent = events.find(
        (e) => e.id === MetricIds.CALL_NAME && e.status === "success",
      );
      assert.ok(successEvent);
      assert.equal(
        successEvent.tags[MetricIds.OPERATION_NAME_TAG],
        "list-things",
        "bypassed success should carry the operation tag",
      );
    });
  });

  describe("release-path resilience to user-supplied throws", () => {
    // The release methods wrap every interaction with user-supplied code
    // (metrics, clock, the limit algorithm, the strategies) in try/catch
    // so that a single misbehaving collaborator can't leave the strategy
    // with a leaked permit or stall queued waiters in a blocking rejection
    // strategy. If we didn't, a metric exporter that throws on
    // `successCounter.add` would skip the `try { onAllotmentReleased }`
    // block entirely.
    it("throwing successCounter does not leak strategy permits", async () => {
      let throwOnSuccess = true;
      const throwingRegistry: MetricRegistry = {
        counter(_id, attrs) {
          return {
            add() {
              if (throwOnSuccess && attrs?.status === "success") {
                throw new Error("metric exporter unavailable");
              }
            },
          };
        },
        gauge: () => ({ record() {} }),
        distribution: () => ({ addSample() {} }),
      };

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: throwingRegistry,
      });

      const a = await acquireOk(limiter, {});
      assert.ok(a);

      await a.releaseAndRecordSuccess();
      throwOnSuccess = false;

      const next = await acquireOk(limiter, {});
      assert.ok(
        next,
        "permit should be returned to the strategy even if a metric throws",
      );
      await next.releaseAndRecordSuccess();
    });

    // Same shape as above but exercising the rejection-strategy
    // notification path: if the success counter throws, `onAllotmentReleased`
    // must still fire on the rejection strategy, otherwise its waiters
    // can stall.
    it("throwing successCounter still notifies rejection strategy onAllotmentReleased", async () => {
      let throwOnSuccess = true;
      const throwingRegistry: MetricRegistry = {
        counter(_id, attrs) {
          return {
            add() {
              if (throwOnSuccess && attrs?.status === "success") {
                throw new Error("boom");
              }
            },
          };
        },
        gauge: () => ({ record() {} }),
        distribution: () => ({ addSample() {} }),
      };

      let releasedNotifications = 0;
      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: throwingRegistry,
        allotmentUnavailableStrategy: {
          onAllotmentUnavailable: () =>
            Promise.resolve({
              ok: false,
              error: allotmentUnavailableError({ message: "refused" }),
            }),
          onAllotmentReleased() {
            releasedNotifications++;
          },
        },
      });

      const a = await acquireOk(limiter, {});
      assert.ok(a);
      await a.releaseAndRecordSuccess();
      throwOnSuccess = false;

      assert.equal(
        releasedNotifications,
        1,
        "rejection strategy must learn about the released allotment",
      );
    });

    // `createAllotment` calls `this.clock()` and `this.operationNameFor?.(ctx)`
    // *after* the strategy has handed back a reservation but *before*
    // committing it. If either throws, the reservation must be cancelled
    // so the strategy permit isn't permanently leaked. (Cancelling rather
    // than releasing also means composers like `RedisTokenBucketStrategy`
    // can roll back side effects taken during reserve, e.g. refund the
    // bucket token, that `onAllotmentReleased` can't undo.)
    //
    // `acquire()` itself also calls `this.clock()` at the start (for the
    // acquire-time distribution). We arrange for the *second* call (the
    // one inside `createAllotment`, which runs after a reservation has
    // been taken) to throw so we exercise the rollback path.
    it("throwing clock during createAllotment does not leak strategy permits", async () => {
      let calls = 0;
      let armed = false;
      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        clock: () => {
          calls++;
          if (armed && calls === 2) {
            throw new Error("monotonic clock failed");
          }
          return performance.now();
        },
      });

      armed = true;
      calls = 0;
      await assert.rejects(() => limiter.acquire({}), /monotonic clock failed/);
      armed = false;

      const next = await acquireOk(limiter, {});
      assert.ok(
        next,
        "permit must be returned to the strategy when createAllotment throws",
      );
      await next.releaseAndRecordSuccess();
    });

    // Same as above but for `operationNameFor`.
    it("throwing operationNameFor during createAllotment does not leak strategy permits", async () => {
      let throwOnNextName = false;
      const limiter = new Limiter<string>({
        limit: new FixedLimit(1),
        operationNameFor: (ctx) => {
          if (throwOnNextName) {
            throwOnNextName = false;
            throw new Error("bad context");
          }
          return ctx;
        },
      });

      throwOnNextName = true;
      await assert.rejects(
        () => limiter.acquire({ context: "boom" }),
        /bad context/,
      );

      const next = await acquireOk(limiter, { context: "ok" });
      assert.ok(next);
      await next.releaseAndRecordSuccess();
    });

    // After `createAllotment` succeeds the slot is already reserved.
    // If the post-acquire metrics bookkeeping throws, `acquire()` must
    // still return the allotment so the caller can release it. Without
    // protection the permit would be permanently leaked.
    it("throwing acquireSucceededCounter does not leak permits after successful acquire", async () => {
      let throwOnAcquireSucceed = false;
      const throwingRegistry: MetricRegistry = {
        counter(_id, attrs) {
          return {
            add() {
              if (throwOnAcquireSucceed && attrs?.status === "succeeded") {
                throw new Error("counter unavailable");
              }
            },
          };
        },
        gauge: () => ({ record() {} }),
        distribution: () => ({ addSample() {} }),
      };

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: throwingRegistry,
      });

      throwOnAcquireSucceed = true;
      const a = await acquireOk(limiter, {});
      assert.ok(
        a,
        "acquire() must return the allotment even when acquireSucceededCounter throws",
      );
      throwOnAcquireSucceed = false;
      await a.releaseAndRecordSuccess();

      // Permit was properly returned, so the next acquire should succeed.
      const next = await acquireOk(limiter, {});
      assert.ok(
        next,
        "permit must not be leaked when acquireSucceededCounter throws",
      );
      await next.releaseAndRecordSuccess();
    });

    it("throwing acquireTimeOnSuccessDistribution does not leak permits after successful acquire", async () => {
      let throwOnSample = false;
      const throwingRegistry: MetricRegistry = {
        counter: () => ({ add() {} }),
        gauge: () => ({ record() {} }),
        distribution(_id) {
          return {
            addSample() {
              if (throwOnSample) {
                throw new Error("distribution unavailable");
              }
            },
          };
        },
      };

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: throwingRegistry,
      });

      throwOnSample = true;
      const a = await acquireOk(limiter, {});
      assert.ok(
        a,
        "acquire() must return the allotment even when distribution.addSample throws",
      );
      throwOnSample = false;
      await a.releaseAndRecordSuccess();

      const next = await acquireOk(limiter, {});
      assert.ok(
        next,
        "permit must not be leaked when acquireTimeOnSuccessDistribution throws",
      );
      await next.releaseAndRecordSuccess();
    });
  });

  describe("limit subscription error handling", () => {
    // `acquireStrategy.onLimitChanged` runs synchronously inside the
    // subscribe callback the limiter registers with the underlying
    // `AdaptiveLimit`. If it throws we deliberately do NOT try to "roll
    // back" any state we'd already updated — instead, the strategy is
    // notified BEFORE `_limit` / the gauge / rejection strategy / probe
    // are touched. An atomic refusal therefore leaves the limiter pinned
    // to the old limit (no partial-commit to clean up); a non-atomic
    // throw still propagates so the user can fix the underlying bug.
    it("propagates synchronous throws and leaves _limit pinned to oldLimit", () => {
      const settable = new SettableLimit(2);
      const gaugeRecords: number[] = [];
      const recordingRegistry: MetricRegistry = {
        counter: () => ({ add() {} }),
        distribution: () => ({ addSample() {} }),
        gauge: (id) => ({
          record(v) {
            if (id === MetricIds.LIMIT_NAME) gaugeRecords.push(v);
          },
        }),
      };

      let rejectionStrategyNotified = false;
      const limiter = new Limiter<void>({
        limit: settable,
        metricRegistry: recordingRegistry,
        acquireStrategy: {
          tryReserveAllotment: () =>
            new AllotmentReservation(
              () => {},
              () => {},
            ),
          onAllotmentReleased() {},
          onLimitChanged(oldLimit, newLimit) {
            throw new Error(
              `strategy refused limit change ${oldLimit}->${newLimit}`,
            );
          },
        },
        allotmentUnavailableStrategy: {
          onAllotmentUnavailable: () =>
            Promise.resolve({
              ok: false,
              error: allotmentUnavailableError({ message: "refused" }),
            }),
          onAllotmentReleased() {},
          onLimitChanged() {
            rejectionStrategyNotified = true;
          },
        },
      });

      // Constructor recorded the initial limit on the gauge.
      assert.deepEqual(gaugeRecords, [2]);

      assert.throws(
        () => settable.setLimit(5),
        /strategy refused limit change 2->5/,
      );

      assert.equal(
        limiter.getLimit(),
        2,
        "_limit should not advance past an atomic strategy refusal",
      );
      assert.deepEqual(
        gaugeRecords,
        [2],
        "gauge should not record the rejected limit",
      );
      assert.equal(
        rejectionStrategyNotified,
        false,
        "rejection strategy should not be notified of a refused change",
      );

      limiter.dispose();
    });

    // The release path swallows errors from `addSample` for liveness, so
    // a strategy that throws on `onLimitChanged` while a release-path
    // `addSample` is the trigger does NOT crash the release. This pins
    // down the asymmetry between caller-driven `setLimit` (which sees
    // the throw) and release-driven `addSample` (which doesn't).
    it("release-path addSample swallows subscribe-callback throws", async () => {
      let releasePathLimitChanges = 0;

      class ThrowOnceLimit implements AdaptiveLimit {
        private subscriber?: (n: number) => void;
        get currentLimit() {
          return 5;
        }
        subscribe(consumer: (n: number) => void) {
          this.subscriber = consumer;
          return () => {
            this.subscriber = undefined;
          };
        }
        addSample() {
          // Synthesize a limit change from inside `addSample`, like a
          // real adaptive limit would.
          this.subscriber?.(6);
        }
      }

      const limiter = new Limiter<void>({
        limit: new ThrowOnceLimit(),
        acquireStrategy: {
          tryReserveAllotment: () =>
            new AllotmentReservation(
              () => {},
              () => {},
            ),
          onAllotmentReleased() {},
          onLimitChanged() {
            releasePathLimitChanges++;
            throw new Error("strategy choked on limit change");
          },
        },
      });

      const a = await acquireOk(limiter, {});
      assert.ok(a);
      // Should not throw or reject — the release path's try/catch around
      // `addSample` keeps liveness even when the subscribe callback throws.
      await a.releaseAndRecordSuccess();
      assert.equal(releasePathLimitChanges, 1);
      limiter.dispose();
    });
  });

  describe("signal abort during rejection-strategy retry", () => {
    // Complements the existing "cleans up if signal aborts after queued
    // retry acquires an allotment" test by also checking metrics: the
    // aborted-but-acquired-then-released attempt should still register a
    // CALL_NAME=ignored entry from the cleanup release, and an
    // ACQUIRE_ATTEMPT_NAME=succeeded entry from the retry that did acquire.
    it("records ignored CALL_NAME when signal aborts after retry acquires", async () => {
      const events: Array<{ id: string; status: string; delta: number }> = [];
      const ac = new AbortController();

      let resolveRetryStarted: (() => void) | undefined;
      const retryStarted = new Promise<void>((resolve) => {
        resolveRetryStarted = resolve;
      });
      let resolveReturnFromStrategy: (() => void) | undefined;
      const returnFromStrategy = new Promise<void>((resolve) => {
        resolveReturnFromStrategy = resolve;
      });

      const limiter = new Limiter<void>({
        limit: new FixedLimit(1),
        metricRegistry: makeRecordingMetricRegistry(events),
        allotmentUnavailableStrategy: {
          async onAllotmentUnavailable(_ctx, retry) {
            const allotment = await retry(undefined);
            resolveRetryStarted?.();
            await returnFromStrategy;
            assert.ok(allotment);
            return { ok: true, value: allotment };
          },
          onAllotmentReleased() {},
        },
      });

      const holder = await acquireOk(limiter, {});
      assert.ok(holder);

      const queued = limiter.acquire({ signal: ac.signal });
      await holder.releaseAndRecordSuccess();
      await retryStarted;

      ac.abort();
      resolveReturnFromStrategy?.();

      await assert.rejects(queued, (error) => error === ac.signal.reason);
      assert.equal(limiter.getInflight(), 0);

      // The retry's tryReserveAllotment did succeed, so we expect an
      // ACQUIRE_ATTEMPT_NAME=succeeded for it. The aborted cleanup should
      // record an ignored CALL_NAME.
      const ignored = events.filter(
        (e) => e.id === MetricIds.CALL_NAME && e.status === "ignored",
      ).length;
      assert.ok(
        ignored >= 1,
        "abort-after-retry-acquired should record an ignored call",
      );
    });
  });
});

describe("Limiter wakes queued waiters when a failed attempt frees capacity", () => {
  /**
   * An outer gate over an inner strategy, shaped like
   * `RedisTokenBucketStrategy`: the inner reserves first, then the outer
   * gate decides, and a denial cancels the inner reservation. The test
   * resolves each gate decision by hand.
   */
  function makeGatedStrategy(inner: AcquireStrategy<string>) {
    const pending: Array<(grant: boolean) => void> = [];
    const strategy: AcquireStrategy<string> = {
      async tryReserveAllotment(ctx, state) {
        const reservation = await inner.tryReserveAllotment(ctx, state);
        if (!reservation) return undefined;
        const grant = await new Promise<boolean>((resolve) => {
          pending.push(resolve);
        });
        if (!grant) {
          await reservation.cancel();
          return undefined;
        }
        return reservation;
      },
      onAllotmentReleased: (ctx) => inner.onAllotmentReleased(ctx),
      onLimitChanged: (oldLimit, newLimit) =>
        inner.onLimitChanged?.(oldLimit, newLimit),
    };
    return { strategy, pending };
  }

  async function flush() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  // When the denied caller queues itself, its enqueue starts a drain, which
  // retries the waiter. So the stall shows only when the denied caller does
  // not queue: the backlog is full, or the attempt threw.
  it("retries a queued waiter when an outer gate's denial frees the slot and the backlog is full", async () => {
    const { strategy, pending } = makeGatedStrategy(new SemaphoreStrategy(1));
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
      acquireStrategy: strategy,
      allotmentUnavailableStrategy: makeFifoBlockingRejection({
        backlogSize: 1,
        backlogTimeout: 200,
      }),
    });

    // A takes the only inner slot and waits on the outer gate.
    const a = limiter.acquire({ context: "a" });
    await flush();
    assert.equal(pending.length, 1);

    // B finds the inner slot reserved, fills the backlog, and its first
    // drain retry fails for the same reason.
    const b = limiter.acquire({ context: "b" });
    await flush();

    // The outer gate denies A, which cancels A's inner reservation and frees
    // the slot. The backlog is full, so A does not queue, and nothing is
    // released, so only the limiter can wake B.
    pending.shift()!(false);
    await assertUnavailable(a);
    await flush();

    assert.equal(pending.length, 1, "B was not retried after A freed the slot");
    pending.shift()!(true);
    const result = await b;
    assert.ok(result.ok, "B should get the freed slot");
    await result.value.releaseAndRecordSuccess();
  });

  it("retries a queued waiter when a throwing clock cancels a reservation", async () => {
    const { strategy, pending } = makeGatedStrategy(new SemaphoreStrategy(1));
    let clockThrows = false;
    const limiter = new Limiter<string>({
      limit: new FixedLimit(1),
      acquireStrategy: strategy,
      clock: () => {
        if (clockThrows) {
          clockThrows = false;
          throw new Error("clock failed");
        }
        return performance.now();
      },
      allotmentUnavailableStrategy: makeFifoBlockingRejection({
        backlogTimeout: 200,
      }),
    });

    const a = limiter.acquire({ context: "a" });
    await flush();
    const b = limiter.acquire({ context: "b" });
    await flush();

    // The gate grants A, but the limiter's clock throws before the commit,
    // so the limiter cancels A's reservation. A rejects and never queues.
    clockThrows = true;
    pending.shift()!(true);
    await assert.rejects(a, /clock failed/);
    await flush();

    assert.equal(pending.length, 1, "B was not retried after A freed the slot");
    pending.shift()!(true);
    const result = await b;
    assert.ok(result.ok, "B should get the freed slot");
    await result.value.releaseAndRecordSuccess();
  });

  it("does not loop when failed attempts overlap and nothing frees capacity", async () => {
    let attempts = 0;
    const limiter = new Limiter<void>({
      limit: new FixedLimit(1),
      acquireStrategy: {
        async tryReserveAllotment() {
          attempts++;
          await Promise.resolve();
          return undefined;
        },
        onAllotmentReleased() {},
      },
      allotmentUnavailableStrategy: makeFifoBlockingRejection({
        backlogTimeout: 20,
      }),
    });

    const results = await Promise.all([
      limiter.acquire(),
      limiter.acquire(),
      limiter.acquire(),
    ]);
    for (const result of results) assert.equal(result.ok, false);
    // Each acquire makes a first attempt, and each enqueue or overlapping
    // failure can start a drain retry. The count stays small and fixed.
    assert.ok(
      attempts < 20,
      `expected a bounded number of attempts, saw ${attempts}`,
    );
  });
});

/**
 * Build a {@link MetricRegistry} that pushes every counter increment into a
 * shared event log. Useful for asserting metric semantics in tests without
 * coupling to a real backend.
 */
function makeRecordingMetricRegistry(
  events: Array<{ id: string; status: string; delta: number }>,
): MetricRegistry {
  const counter = (id: string, attrs?: Record<string, string>): Counter => ({
    add(value) {
      events.push({ id, status: attrs?.status ?? "", delta: value });
    },
  });
  const gauge = (): Gauge => ({ record() {} });
  const distribution = (): DistributionMetric => ({ addSample() {} });
  return { counter, gauge, distribution };
}

describe("Limiter stall detection", () => {
  /**
   * Fake clock + timer shared by the limiter and its stall log. `advance`
   * fires due timers each at its own scheduled time; `freeze` jumps the
   * clock without firing anything, which is what a stall looks like.
   */
  function fakeTime() {
    let now = 0;
    let nextHandle = 1;
    const tasks = new Map<number, { fn: () => void; at: number }>();
    const timer = {
      setTimeout: (fn: () => void, ms: number): number => {
        const handle = nextHandle++;
        tasks.set(handle, { fn, at: now + ms });
        return handle;
      },
      clearTimeout: (handle: number): void => {
        tasks.delete(handle);
      },
    };
    const advance = (ms: number) => {
      const target = now + ms;
      for (;;) {
        let next: [number, { fn: () => void; at: number }] | undefined;
        for (const entry of tasks) {
          if (entry[1].at <= target && (!next || entry[1].at < next[1].at))
            next = entry;
        }
        if (!next) break;
        tasks.delete(next[0]);
        // A timer never fires early, but a frozen clock (a stall) makes
        // it fire late: at whatever the clock says now.
        now = Math.max(now, next[1].at);
        next[1].fn();
      }
      now = target;
    };
    const freeze = (ms: number) => {
      now += ms;
    };
    return {
      clock: () => now,
      timer,
      advance,
      freeze,
      pending: () => tasks.size,
    };
  }

  function spyLimit() {
    const samples: { startTime: number; rtt: number; didDrop: boolean }[] = [];
    const limit: AdaptiveLimit = {
      get currentLimit() {
        return 10;
      },
      subscribe() {
        return () => {};
      },
      addSample(startTime, rtt, _inflight, didDrop) {
        samples.push({ startTime, rtt, didDrop });
      },
    };
    return { limit, samples };
  }

  function countingRegistry() {
    const counts = new Map<string, number>();
    const registry: MetricRegistry = {
      counter(id) {
        return {
          add(value: number) {
            counts.set(id, (counts.get(id) ?? 0) + value);
          },
        };
      },
      gauge: () => ({ record() {} }),
      distribution: () => ({ addSample() {} }),
    };
    return { registry, counts };
  }

  it("withholds the sample of a request released inside a stall and counts it", async () => {
    const t = fakeTime();
    const { limit, samples } = spyLimit();
    const { registry, counts } = countingRegistry();
    const limiter = new Limiter<string>({
      limit,
      clock: t.clock,
      timer: t.timer,
      metricRegistry: registry,
      stallDetection: {},
    });

    t.advance(100);
    const allotment = await acquireOk(limiter, { context: "x" });
    // The loop stalls for 300ms; the response is released in the burst
    // right after, while the stall log's late tick has opened a stall.
    t.freeze(300);
    t.advance(0);
    await allotment.releaseAndRecordSuccess();

    assert.deepEqual(samples, []);
    assert.equal(counts.get(MetricIds.STALL_IGNORED_SAMPLE_NAME), 1);
    assert.equal(counts.get(MetricIds.CALL_NAME), 1, "still a success");
    limiter.dispose();
  });

  it("samples a request that started before a stall and ended after it", async () => {
    const t = fakeTime();
    const { limit, samples } = spyLimit();
    const limiter = new Limiter<string>({
      limit,
      clock: t.clock,
      timer: t.timer,
      stallDetection: {},
    });

    t.advance(95);
    const allotment = await acquireOk(limiter, { context: "x" });
    t.advance(5); // a tick at 100: the loop was responsive after the acquire
    t.freeze(300);
    t.advance(50); // the stall closes at the first on-time tick
    await allotment.releaseAndRecordSuccess();

    assert.equal(samples.length, 1);
    assert.equal(samples[0]!.startTime, 95);
    limiter.dispose();
  });

  it("withholds the sample of a request that started inside a stall", async () => {
    const t = fakeTime();
    const { limit, samples } = spyLimit();
    const limiter = new Limiter<string>({
      limit,
      clock: t.clock,
      timer: t.timer,
      stallDetection: {},
    });

    t.advance(100);
    t.freeze(150);
    // Acquired while the loop is (as the log will find out) stalled: its
    // write may not have gone out until the stall ended.
    const allotment = await acquireOk(limiter, { context: "x" });
    t.freeze(150);
    t.advance(100);
    await allotment.releaseAndRecordSuccess();

    assert.deepEqual(samples, []);
    limiter.dispose();
  });

  it("always records drops, stall or not", async () => {
    const t = fakeTime();
    const { limit, samples } = spyLimit();
    const limiter = new Limiter<string>({
      limit,
      clock: t.clock,
      timer: t.timer,
      stallDetection: {},
    });

    t.advance(100);
    const allotment = await acquireOk(limiter, { context: "x" });
    t.freeze(300);
    t.advance(0);
    await allotment.releaseAndRecordDropped();

    assert.equal(samples.length, 1);
    assert.equal(samples[0]!.didDrop, true);
    limiter.dispose();
  });

  it("does nothing when stallDetection is omitted", async () => {
    const t = fakeTime();
    const { limit, samples } = spyLimit();
    const limiter = new Limiter<string>({
      limit,
      clock: t.clock,
      timer: t.timer,
    });

    assert.equal(t.pending(), 0, "no stall-log timer");
    const allotment = await acquireOk(limiter, { context: "x" });
    t.freeze(300);
    await allotment.releaseAndRecordSuccess();
    assert.equal(samples.length, 1);
  });

  it("dispose() stops a stall log the limiter owns", () => {
    const t = fakeTime();
    const limiter = new Limiter<string>({
      clock: t.clock,
      timer: t.timer,
      stallDetection: {},
    });
    assert.equal(t.pending(), 1);
    limiter.dispose();
    assert.equal(t.pending(), 0);
  });

  it("limiters on the default clock share one log per configuration and release it on the last dispose", () => {
    const key = "10:20";
    assert.equal(sharedStallLogs.has(key), false, "registry starts empty");

    const a = new Limiter<string>({
      stallDetection: { resolutionMs: 10, floorMs: 20 },
    });
    const b = new Limiter<string>({
      stallDetection: { resolutionMs: 10, floorMs: 20 },
    });
    const other = new Limiter<string>({
      stallDetection: { resolutionMs: 10, floorMs: 40 },
    });

    const entry = sharedStallLogs.get(key)!;
    assert.equal(entry.users, 2, "one entry serves both limiters");
    assert.equal(entry.log.running, true);
    assert.equal(
      sharedStallLogs.size,
      2,
      "a different configuration gets its own",
    );

    a.dispose();
    a.dispose();
    assert.equal(entry.users, 1, "a second dispose does not release twice");
    assert.equal(entry.log.running, true, "still in use by b");

    b.dispose();
    assert.equal(entry.log.running, false, "last user stops the log");
    assert.equal(sharedStallLogs.has(key), false, "and removes the entry");

    other.dispose();
    assert.equal(sharedStallLogs.size, 0);
  });
});
