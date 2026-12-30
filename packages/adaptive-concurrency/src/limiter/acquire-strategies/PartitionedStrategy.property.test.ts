import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import type { AllotmentReservation } from "../../AllotmentReservation.js";
import { FixedLimit } from "../../limit/FixedLimit.js";
import { Limiter } from "../../Limiter.js";
import { LinkedWaiterQueue } from "../../utils/LinkedWaiterQueue.js";
import { BlockingBacklogRejection } from "../allocation-unavailable-strategies/BlockingBacklogRejection.js";
import {
  PartitionedStrategy,
  type PartitionConfig,
} from "./PartitionedStrategy.js";

const NAMES = ["a", "b", "c"] as const;
type Name = (typeof NAMES)[number];

/** `unknown` is not configured, so it resolves to the unknown partition. */
const CONTEXT_NAMES = [...NAMES, "unknown"] as const;
type ContextName = (typeof CONTEXT_NAMES)[number];
type Context = { partition: ContextName };

/** Percents are whole tenths, so the test can compute shares exactly. */
type PartitionSpec = {
  tenths: number;
  burstMode: PartitionConfig["burstMode"];
};
type PartitionSpecs = Record<Name, PartitionSpec>;

const burstMode: fc.Arbitrary<PartitionConfig["burstMode"]> = fc.oneof(
  fc.constant({ kind: "unbounded" as const }),
  fc.constant({ kind: "none" as const }),
  fc.integer({ min: 1, max: 4 }).map((maxBurstMultiplier) => ({
    kind: "capped" as const,
    maxBurstMultiplier,
  })),
);

/**
 * Three partitions whose percents sum to at most 1.
 *
 * Not generated: percents that are not whole tenths, percents that sum to more
 * than 1, and other partition counts. `PartitionedStrategy.test.ts` has
 * examples for the split of the limit.
 */
const partitionSpecs = (minTenths: number): fc.Arbitrary<PartitionSpecs> => {
  const spec = (maxTenths: number): fc.Arbitrary<PartitionSpec> =>
    fc.record({
      tenths: fc.integer({ min: minTenths, max: maxTenths }),
      burstMode,
    });
  return fc.record({ a: spec(6), b: spec(2), c: spec(2) });
};

function makeStrategy(specs: PartitionSpecs, initialLimit: number) {
  const config = ({ tenths, burstMode }: PartitionSpec): PartitionConfig => ({
    percent: tenths / 10,
    burstMode,
  });
  return new PartitionedStrategy<Context, Name>({
    initialLimit,
    partitions: {
      a: config(specs.a),
      b: config(specs.b),
      c: config(specs.c),
    },
    partitionResolver: ({ partition }) =>
      partition === "unknown" ? undefined : partition,
  });
}

/**
 * The guaranteed share of each partition, from the documented rule (largest
 * remainder; a tie goes to the earlier partition). It uses whole numbers and
 * does not read the strategy, so a wrong share there fails the properties.
 */
function expectedShares(
  specs: PartitionSpecs,
  limit: number,
): Record<ContextName, number> {
  const quotas = NAMES.map((name) => limit * specs[name].tenths);
  const whole = quotas.map((quota) => Math.floor(quota / 10));
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const leftover = Math.floor(sum(quotas) / 10) - sum(whole);
  const share = (index: number) => {
    const remainder = quotas[index]! % 10;
    const ahead = quotas.filter(
      (quota, other) =>
        quota % 10 > remainder || (quota % 10 === remainder && other < index),
    ).length;
    return whole[index]! + (ahead < leftover ? 1 : 0);
  };
  return { a: share(0), b: share(1), c: share(2), unknown: 0 };
}

describe("PartitionedStrategy limit enforcement (properties)", () => {
  /**
   * Two rules:
   *
   * - An admission may pass the global limit only when it leaves its partition
   *   within that partition's guaranteed share.
   * - A partition below its guaranteed share is never refused.
   *
   * The test counts slots itself, and gives the strategy the state that
   * `Limiter` gives it, where `inflight` leaves out reservations that are not
   * yet committed.
   */
  it("passes the global limit only, and always, to give a partition its share", () => {
    const command = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          kind: fc.constant("reserve" as const),
          partition: fc.constantFrom(...CONTEXT_NAMES),
        }),
      },
      {
        weight: 4,
        arbitrary: fc.record({
          kind: fc.constantFrom(
            "commit" as const,
            "cancel" as const,
            "release" as const,
          ),
          pick: fc.nat(),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("setLimit" as const),
          limit: fc.integer({ min: 0, max: 20 }),
        }),
      },
    );

    fc.assert(
      fc.property(
        partitionSpecs(0),
        fc.integer({ min: 0, max: 20 }),
        // The default size gives sequences too short to reach the limit.
        fc.array(command, { maxLength: 150, size: "max" }),
        (specs, initialLimit, commands) => {
          const strategy = makeStrategy(specs, initialLimit);
          let limit = initialLimit;
          const reserved: Array<{
            context: Context;
            reservation: AllotmentReservation;
          }> = [];
          const committed: Context[] = [];
          const occupiedBy = (name: ContextName) =>
            reserved.filter((it) => it.context.partition === name).length +
            committed.filter((it) => it.partition === name).length;

          for (const cmd of commands) {
            switch (cmd.kind) {
              case "reserve": {
                const context = { partition: cmd.partition };
                const own = occupiedBy(cmd.partition);
                const total = reserved.length + committed.length;
                const share = expectedShares(specs, limit)[cmd.partition];
                const state = `${total} slots at limit ${limit}, and ${cmd.partition} has ${own} at share ${share}`;

                const reservation = strategy.tryReserveAllotment(context, {
                  limit,
                  inflight: committed.length,
                });
                if (reservation) {
                  reserved.push({ context, reservation });
                  assert.ok(total < limit || own < share, `admitted: ${state}`);
                } else {
                  assert.ok(own >= share, `refused: ${state}`);
                }
                break;
              }
              case "commit":
              case "cancel": {
                if (reserved.length === 0) break;
                const [entry] = reserved.splice(cmd.pick % reserved.length, 1);
                void entry!.reservation[cmd.kind]();
                if (cmd.kind === "commit") committed.push(entry!.context);
                break;
              }
              case "release": {
                if (committed.length === 0) break;
                const [context] = committed.splice(
                  cmd.pick % committed.length,
                  1,
                );
                strategy.onAllotmentReleased(context!);
                break;
              }
              case "setLimit": {
                strategy.onLimitChanged(limit, cmd.limit);
                limit = cmd.limit;
                break;
              }
            }
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  /**
   * The first rule from the outside: calls that overlap, a blocking backlog,
   * and an async gate over the strategy, as a Redis token bucket is. The
   * scheduler picks the order in which arrivals, gate answers, wakeups and
   * call ends happen. At a fixed limit, the rule means that the partitions
   * above their share never run more calls together than the limit. So one
   * partition alone never passes the limit.
   *
   * It also checks that every call runs in the end, so that the limit is not
   * held by leaving a call in the backlog.
   *
   * Not generated here:
   * - A limit of 0, and a percent of 0. Such calls may never run, so the
   *   second check does not apply. The property above covers both.
   * - A limit that changes. The property above covers it for the strategy.
   *   `Limiter.test.ts` has examples for the limiter.
   * - Calls that abort or time out while they wait, and gates that throw.
   *   `Limiter.test.ts` has examples.
   */
  it("holds the limit for overlapping calls, and runs every call", async () => {
    const call = fc.record({
      partition: fc.constantFrom(...CONTEXT_NAMES),
      gateRefusals: fc.constantFrom(0, 0, 1, 2),
      release: fc.constantFrom(
        "releaseAndRecordSuccess" as const,
        "releaseAndIgnore" as const,
        "releaseAndRecordDropped" as const,
      ),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        partitionSpecs(1),
        fc.integer({ min: 1, max: 12 }),
        fc.array(call, { minLength: 1, maxLength: 40, size: "max" }),
        async (s, specs, limit, calls) => {
          type GatedContext = Context & { refusalsLeft: number };
          const step = (label: string) => s.schedule(Promise.resolve(), label);
          const shares = expectedShares(specs, limit);
          const inner = makeStrategy(specs, limit);
          const backlog = new BlockingBacklogRejection<GatedContext, object>({
            backlogSize: Number.POSITIVE_INFINITY,
            backlogTimeout: 60_000,
            queue: new LinkedWaiterQueue(),
            enqueueOptions: { direction: "back" },
          });
          const limiter = new Limiter<GatedContext>({
            limit: new FixedLimit(limit),
            allotmentUnavailableStrategy: backlog,
            acquireStrategy: {
              async tryReserveAllotment(context, state) {
                const reservation = inner.tryReserveAllotment(context, state);
                if (!reservation) return undefined;
                await step("gate");
                if (context.refusalsLeft === 0) return reservation;
                context.refusalsLeft--;
                await reservation.cancel();
                // A bucket wakes the backlog when it expects a refill.
                void step("refill").then(() => backlog.onAllotmentReleased());
                return undefined;
              },
              onAllotmentReleased: (context) =>
                inner.onAllotmentReleased(context),
            },
          });

          const running = { a: 0, b: 0, c: 0, unknown: 0 };
          const violations: string[] = [];
          let finished = 0;
          const cleanup = new AbortController();
          const run = async (it: (typeof calls)[number]) => {
            await step("arrive");
            const result = await limiter.acquire({
              context: {
                partition: it.partition,
                refusalsLeft: it.gateRefusals,
              },
              signal: cleanup.signal,
            });
            assert.ok(result.ok);
            running[it.partition]++;
            const aboveShare = CONTEXT_NAMES.filter(
              (name) => running[name] > shares[name],
            ).reduce((sum, name) => sum + running[name], 0);
            if (aboveShare > limit) violations.push(JSON.stringify(running));
            await step("run");
            running[it.partition]--;
            await result.value[it.release]();
            finished++;
          };

          const outcome = Promise.allSettled(calls.map(run));
          try {
            await s.waitIdle();
            assert.deepEqual(violations, [], `ran above the limit of ${limit}`);
            assert.equal(finished, calls.length, "a call never ran");
          } finally {
            // Clears the backlog timers of stranded calls. Without this, a
            // failure keeps the process open until they fire.
            cleanup.abort();
            await outcome;
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
