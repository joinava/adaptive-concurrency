import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { AllotmentReservation } from "../../AllotmentReservation.js";
import { FixedLimit } from "../../limit/FixedLimit.js";
import { Limiter } from "../../Limiter.js";
import { LinkedWaiterQueue } from "../../utils/LinkedWaiterQueue.js";
import { BlockingBacklogRejection } from "../allocation-unavailable-strategies/BlockingBacklogRejection.js";
import {
  PartitionedStrategy,
  type PartitionConfig,
} from "./PartitionedStrategy.js";

type Name = "a" | "b" | "c";
/** `unknown` is not configured, so it resolves to the unknown partition. */
type Context = { partition: Name | "unknown" };

const NAMES = ["a", "b", "c"] as const;

const burstMode: fc.Arbitrary<PartitionConfig["burstMode"]> = fc.oneof(
  fc.constant({ kind: "unbounded" as const }),
  fc.constant({ kind: "none" as const }),
  fc.integer({ min: 1, max: 4 }).map((maxBurstMultiplier) => ({
    kind: "capped" as const,
    maxBurstMultiplier,
  })),
);

/** Three partitions whose percents sum to at most 1. */
const partitions = (minTenths: number) =>
  fc
    .tuple(
      fc.integer({ min: minTenths, max: 6 }),
      fc.integer({ min: minTenths, max: 2 }),
      fc.integer({ min: minTenths, max: 2 }),
      burstMode,
      burstMode,
      burstMode,
    )
    .map(
      ([a, b, c, burstA, burstB, burstC]): Record<Name, PartitionConfig> => ({
        a: { percent: a / 10, burstMode: burstA },
        b: { percent: b / 10, burstMode: burstB },
        c: { percent: c / 10, burstMode: burstC },
      }),
    );

const partitionName = fc.constantFrom(...NAMES, "unknown" as const);

function makeStrategy(
  configs: Record<Name, PartitionConfig>,
  initialLimit: number,
) {
  return new PartitionedStrategy<Context, Name>({
    initialLimit,
    partitions: configs,
    partitionResolver: ({ partition }) =>
      partition === "unknown" ? undefined : partition,
  });
}

const shareOf = (
  strategy: PartitionedStrategy<Context, Name>,
  name: Context["partition"],
) =>
  name === "unknown" ? 0 : strategy.getPartition(name)!.limitAtGlobalSaturation;

describe("PartitionedStrategy limit enforcement (properties)", () => {
  /**
   * The rule: an admission may pass the global limit only when it leaves its
   * partition within that partition's guaranteed share. The test counts slots
   * itself, and gives the strategy the state that `Limiter` gives it, where
   * `inflight` leaves out reservations that are not yet committed.
   */
  it("passes the global limit only to give a partition its share", () => {
    const command = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          kind: fc.constant("reserve" as const),
          partition: partitionName,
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
        partitions(0),
        fc.integer({ min: 0, max: 20 }),
        // The default size gives sequences too short to reach the limit.
        fc.array(command, { maxLength: 150, size: "max" }),
        (configs, initialLimit, commands) => {
          const strategy = makeStrategy(configs, initialLimit);
          let limit = initialLimit;
          const reserved: Array<{
            context: Context;
            reservation: AllotmentReservation;
          }> = [];
          const committed: Context[] = [];
          const occupiedBy = (name: Context["partition"]) =>
            reserved.filter((it) => it.context.partition === name).length +
            committed.filter((it) => it.partition === name).length;

          for (const cmd of commands) {
            switch (cmd.kind) {
              case "reserve": {
                const context = { partition: cmd.partition };
                const reservation = strategy.tryReserveAllotment(context, {
                  limit,
                  inflight: committed.length,
                });
                if (!reservation) break;
                reserved.push({ context, reservation });

                const total = reserved.length + committed.length;
                const own = occupiedBy(cmd.partition);
                const share = shareOf(strategy, cmd.partition);
                assert.ok(
                  total <= limit || own <= share,
                  `${total} slots at limit ${limit}, and ${cmd.partition} has ${own} at share ${share}`,
                );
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
   * The same rule from the outside: calls that overlap, a blocking backlog,
   * and an async gate over the strategy, as a Redis token bucket is. At a
   * fixed limit, the rule means that the partitions above their share never
   * run more calls together than the limit. So one partition alone never
   * passes the limit.
   *
   * It also checks that every call runs in the end, so that the limit is not
   * held by leaving a call in the backlog.
   */
  it("holds the limit for overlapping calls, and runs every call", async () => {
    const ticks = fc.integer({ min: 0, max: 4 });
    const call = fc.record({
      partition: fc.constantFrom(...NAMES),
      ticksBeforeArrival: fc.constantFrom(0, 0, 0, 1, 2),
      gateTicks: ticks,
      gateRefusals: fc.constantFrom(0, 0, 1, 2),
      runTicks: ticks,
    });

    await fc.assert(
      fc.asyncProperty(
        partitions(1),
        fc.integer({ min: 1, max: 12 }),
        fc.array(call, { minLength: 1, maxLength: 40, size: "max" }),
        async (configs, limit, calls) => {
          type GatedContext = Context & {
            gateTicks: number;
            refusalsLeft: number;
          };
          const inner = makeStrategy(configs, limit);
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
                await waitTicks(context.gateTicks);
                if (context.refusalsLeft === 0) return reservation;
                context.refusalsLeft--;
                await reservation.cancel();
                // A bucket wakes the backlog when it expects a refill.
                setImmediate(() => void backlog.onAllotmentReleased());
                return undefined;
              },
              onAllotmentReleased: (context) =>
                inner.onAllotmentReleased(context),
            },
          });

          const running = { a: 0, b: 0, c: 0 };
          const violations: string[] = [];
          let finished = 0;
          const run = async (it: (typeof calls)[number]) => {
            const result = await limiter.acquire({
              context: {
                partition: it.partition,
                gateTicks: it.gateTicks,
                refusalsLeft: it.gateRefusals,
              },
            });
            assert.ok(result.ok);
            running[it.partition]++;
            const aboveShare = NAMES.filter(
              (name) => running[name] > shareOf(inner, name),
            ).reduce((sum, name) => sum + running[name], 0);
            if (aboveShare > limit) violations.push(JSON.stringify(running));
            await waitTicks(it.runTicks);
            running[it.partition]--;
            await result.value.releaseAndIgnore();
            finished++;
          };

          const pending: Promise<void>[] = [];
          for (const it of calls) {
            await waitTicks(it.ticksBeforeArrival);
            pending.push(run(it));
          }
          const outcome = Promise.all(pending);
          // Fail on a stranded call now, not after the backlog timeout.
          await Promise.race([outcome, waitTicks(2_000)]);
          assert.equal(finished, calls.length, "a call never ran");
          await outcome;
          assert.deepEqual(violations, [], `ran above the limit of ${limit}`);
        },
      ),
      { numRuns: 200 },
    );
  });
});

async function waitTicks(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
