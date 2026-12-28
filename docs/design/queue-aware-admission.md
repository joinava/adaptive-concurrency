# Design: adaptive concurrency on `@zingage/scheduling`

Status: draft, for discussion. Not implemented.

Checked against joinava/sensitive-packages#17 at commit `d3246a7`
(2026-11-29).

## Summary

`@zingage/scheduling` (joinava/sensitive-packages#17, a prototype) splits
scheduled work into three parts:

- **Items** and **waiting sets** hold work that waits, decide when it wants
  a call, and which items share a call.
- An **admitter** decides when a call may start. It holds only requests for
  a permit, never the work.
- A **dispatcher** connects the two, and releases each permit with the
  call's outcome.

This design rebuilds `adaptive-concurrency` on that split. Today's `Limiter`
becomes an admitter. To get there, the admitter is built from three smaller
parts:

1. **Capacities.** A capacity is one limit on calls: for example "at most
   N calls run at once", or "at most N calls start per second". A capacity
   has one or more *cells*, such as one partition of a concurrency limit,
   or one tenant's token bucket. It gives each request its cell, from the
   request's context. A cell answers one question, synchronously: may one
   more call start now? A cell *has room* when the answer is "yes".
2. **One queue per admitter.** The admitter takes a list of capacities. A
   call starts only when every capacity's cell has room. Requests that
   can't start wait in the admitter. When anything changes, the admitter
   grants, in the same synchronous step, the waiting request with the
   smallest rank among those whose cells all have room.
3. **Two small policies.** A *rank* gives each request a number, and the
   smallest goes first. A *wait policy* decides whether a request may wait,
   and until when.

An option, `reservations`, bounds how often a request that needs several
cells can be passed. Every check is synchronous. A remote resource, such as
a Redis bucket, keeps a local lease of tokens and refills it in the
background.

`adaptive-concurrency` keeps its limit algorithms, and supplies the adaptive
concurrency capacity and the `Limiter` API. The Redis package supplies a
bucket capacity.

## Goals

The design must express all of the following, with no special cases in the
admitter:

- **Concurrency limits**, fixed or adaptive. An adaptive limit learns from
  each call's latency and drops, as today.
- **Time-based limits**, such as a local or a Redis token bucket. A request
  that a bucket blocks is tried again when the bucket signals that it has
  tokens, not on unrelated releases.
- **Composition.** A call is admitted only when several capacities all have
  room, for example an adaptive limit, a fleet-wide bucket, and a
  per-tenant bucket. No capacity wraps another.
- **No head-of-line blocking.** A request whose capacity is full never
  blocks a request whose capacity has room.
- **No starvation by new requests.** Capacity freed by a release or a limit
  increase goes to a waiting request that can use it. A new request never
  takes it first.
- **No passing without a bound.** A request that needs several capacities
  is not passed again and again by requests that need fewer of them. The
  `reservations` option gives the bound.
- **Many scheduling policies.** Priority between partitions or tenants,
  guaranteed shares with bursting, and backlog limits and timeouts.
- **Batching.** The admitter works with the dispatcher's late binding: work
  that waits for a permit can still join a batch, be expedited, or be
  cancelled.
- **A high performance ceiling.** When capacity is free and nothing waits,
  an acquire makes no promise and needs no allocation beyond its permit.
  The interfaces must not rule out later optimizations. See "What the
  interfaces leave room for".
- **One term for each thing.** No term has two meanings, and no two terms
  name the same thing, across this package and `@zingage/scheduling`.

## Non-goals

- **Fairness across processes.** Processes that share a Redis bucket still
  race for tokens. Each process is fair only among its own requests.
- **"OR" composition between capacities.** A partition's "guaranteed share,
  or global slack" rule is an OR, but it stays inside one capacity, which
  knows which side to charge.
- **Reservations by default.** A request that needs several contended cells
  can wait until its timeout unless the `reservations` option is set. See
  "Reservations".

## Problems this design fixes

In today's `adaptive-concurrency`:

1. **Head-of-line blocking.** The backlog drain only learned that a retry
   failed, not why. With `PartitionedStrategy`, a full partition at the head
   of the queue stopped the drain, and waiters from partitions with room
   timed out. PR #25 patches this with a `capacityGroup` option that
   repeats the partition resolver.
2. **Starvation by new requests.** `Limiter.acquire()` tries the strategy
   first and never checks the queue. The drain runs only after several
   awaits, so a new request can take a released slot first.
3. **The drain is O(n) per release.**
4. **Time-based capacity is retried on release.** A waiter that the Redis
   bucket refused is retried only when some unrelated slot is released,
   which costs a network call and usually fails.
5. **A release works out again what to release.**
   `onAllotmentReleased(context)` runs the partition resolver again. If the
   answer changed while the call ran, the counts drift.
6. **Two methods named `onAllotmentReleased` mean different things.**
7. **Composition by wrapping.** `RedisTokenBucketStrategy` wraps an inner
   strategy. It forwards releases and limit changes, can't say which of the
   two refused, and holds a local slot during each Redis round trip.

In combining the scheduling prototype with today's `Limiter`:

8. **Two queues.** A `Limiter` behind an adapter would keep its own backlog
   behind the dispatcher's waiting set. A request that waits in one queue
   and then another holds the first capacity while it waits for the second,
   or gives it back and loses its place.
9. **`tryAcquire` blocks on any waiter.** The prototype's contract says
   `tryAcquire` must return `undefined` while other requests wait. With
   partitions, a waiter for a full partition then blocks a new request for
   a partition with room.

## Terms

| Term | Meaning | Replaces |
| --- | --- | --- |
| call | One run of the caller's work. It starts when its request gets a permit, and ends when the permit is released. | |
| request | One ask for a permit, made with a context. It waits in the admitter until it gets a permit, is refused, or is withdrawn. A granted request becomes one call. A request that waits is a *waiter*. | |
| admitter | Decides when a call may start. From PR #17. | `Limiter` is one. |
| permit | The right to run one call. Released once, with the outcome. PR #17's `CallPermit`. The caller holds the admitter's permit, and the admitter holds a permit from each cell. | `LimitAllotment` |
| capacity | A model of one resource. No queue. | `AcquireStrategy` |
| cell | The part of a capacity that a request draws from. Its answer to "may one more call start now?" does not depend on which request asks. | `capacityGroup`, `groupOf`, refusal scopes |
| room | A cell has room when one more call may start now. | |
| line | The requests in one admitter that have the same cells. | |
| rank | A request's number in the order. Smallest first. | priority and enqueue direction |
| refusal | A final "no" for a request. From PR #17. | "allotment unavailable" |
| reservation | Room in a cell that the admitter has taken for a waiting request, whose call has not started. The request *has a reservation on* the cell. See "Reservations". | |
| waiting count | For one cell: the number of calls for which the admitter is about to call `takeRoom`, or would if the cell were not blocked. | `waitingCount()` |

A cell that has no room is *blocked*. That is "not now", never a refusal.
This design does not use "lane" or "eligible", which PR #17 uses for
waiting sets and for items.

## Design

### Overview

```
dispatcher, or a direct caller          admitter
  asks for a permit ───────────►  lines of requests, by rank
  gets a permit ◄──────────────   wait policy
  releases the permit ─────────►        │ hasRoom / takeRoom
                                        ▼ ▲ handleCellsChanged
                         capacities: [
                           adaptiveConcurrency(...),
                           redisBucket({ bucket: fleet }),
                           redisBucket({ bucket: bulk, appliesTo: isBulk }),
                         ]
```

### 1. Capacities and cells

```ts
/**
 * Makes a capacity for one admitter. The admitter calls it once, with the
 * function that the capacity calls to signal room.
 *
 * The capacity calls `handleCellsChanged` once per event, with every cell
 * that may have got room: after a release, a limit increase, or new
 * tokens.
 */
type MakeCapacity<Context> = (
  handleCellsChanged: (cells: readonly Cell<Context>[]) => void,
) => Capacity<Context>;

type Capacity<Context> = {
  /**
   * The cell that this context belongs to, or `undefined` when this
   * capacity does not apply to the context. Must be cheap. The same cell
   * object comes back for every context of the cell.
   */
  cellOf(context: Context): Cell<Context> | undefined;
};

type Cell<Context> = {
  /**
   * May one more call start now? Synchronous, and changes nothing.
   *
   * While a request waits on the cell, the answer goes from `false` to
   * `true` only at a moment when the capacity signals, and names the
   * cell. See "Room appears only with a signal".
   */
  hasRoom(): boolean;

  /**
   * Counts one more call against the cell, and returns the permit that
   * gives the room back. The caller must have got `true` from `hasRoom`
   * in the same synchronous step. Otherwise `takeRoom` throws a contract
   * error.
   *
   * The caller must release the returned permit exactly once. The cell
   * may rely on that, and need not guard against a second release.
   *
   * The call starts at `now`. A cell may measure the call's latency from
   * it.
   */
  takeRoom(context: Context, now: number): CallPermit;

  /**
   * Optional. Takes room for a call that has not started, so that the
   * admitter can reserve it for a request. The caller must have got
   * `true` from `hasRoom` in the same synchronous step. The caller then
   * calls exactly one of the two functions, once:
   * - `start(now)`: the call starts now. It returns the call's permit,
   *   as `takeRoom` would.
   * - `release()`: the call never started. The room is free again, and
   *   the cell records no call. The capacity signals, as it does after a
   *   permit's release.
   *
   * A cell without this method can't be reserved. See "Reservations".
   */
  reserveRoom?(context: Context): {
    start(now: number): CallPermit;
    release(): void;
  };

  /**
   * Optional. Tells the cell that its waiting count went up or down by
   * `delta`. See "The waiting count" below.
   */
  recordWaitingCountChange?(delta: number): void;
};
```

**What a cell is.** A cell is the part of a capacity that a request draws
from. Each request has at most one cell per capacity. `cellOf` only looks
the cell up from the context. It does not move or order requests, and a
cell holds no requests.

- A plain concurrency limit has one cell.
- A partitioned limit has one cell per partition, plus one for requests
  with no partition.
- A per-tenant bucket has one cell per bucket key.

**A cell's answer does not depend on which request asks.** It depends only
on the cell's own state, and that state changes with each `takeRoom` and
each release. For example, a cell that allows 9 calls answers `true` to nine
requests in a row, with a `takeRoom` after each, and `false` to the tenth,
whichever request that is. If a capacity's answer depends on something else,
for example a priority that may use reserved room, that thing is part of its
cell.

That is what lets the admitter skip work: while a cell is blocked, it is
blocked for every request that draws from it, so the admitter asks once
and doesn't try the others.

**The cell holds its own state.** The admitter keeps no copy of a cell's
answer. It asks the cell, so the state lives in one place.

**Room appears only with a signal.** While a request waits on a cell, the
cell goes from blocked to having room only at a moment when its capacity
signals, and names the cell. This is what lets the admitter work from
signals alone, with no timer and no polling. With nobody waiting, a cell
may get room silently: nothing is waiting to be told.

- A concurrency limit follows this with no effort. Its room comes back
  through a release or a limit increase, and it signals on both.
- A capacity whose room comes back with time, such as a token bucket, has
  to work for it. See `tokenBucket` in "The built-in capacities".
- The model-based test catches a capacity that breaks this (see the plan):
  the admitter would grant a new request where the rule grants a waiting
  one.

**Why the answer is a boolean, and not a time.** An earlier draft had
`blockedUntil(now)`, which could answer "ask again at T". Then the
admitter needed a timer, a list of cells by time, a check of that list at
the start of every change, and a second way for a request to arrive. All
of that served one capacity, the local token bucket. A capacity that knows
when its room comes back can set its own timer and signal.

**Check, then take.** The admitter asks every cell that a request needs, and
calls `takeRoom` on each only when all of them have room. It does both in
one synchronous step, so no other code runs in between and no answer can
change. So nothing is taken that may have to be given back, and there is
nothing to undo. The one exception is a reservation, which only the
`reservations` option adds (see "Reservations").

**Why not one `tryTake` that returns a permit or nothing.** With one cell,
that would be simpler. With several cells it is worse. When `tryTake`
works on cell A and fails on cell B, the admitter must give A's room back.
That is the undo that "check, then take" removes, with its costs: A's
permit is made and thrown away, A's give-back signals a change, so the
admitter serves A again for nothing, and A's metrics see a call that never
ran. `PartitionedStrategy` uses today's `AllotmentReservation`, with its
`commit` and `cancel`, for this reason.

The admitter also needs the answer with no take, to choose the cell that a
line waits on. So `hasRoom` would stay, and `tryTake` would be a second way
to ask.

**`takeRoom` returns a permit**, the same type that the admitter grants.
Only the admitter holds it. See "Permits and release".

#### The two signals

A capacity and the users of its cells signal each other, in opposite
directions. The two signals are separate, and neither needs the other:

- **Room, from the capacity to its admitter:** `handleCellsChanged`.
- **Waiting count, from a user to a cell:** `recordWaitingCountChange`.

**The room signal names every cell, in one call.** One event can give room
to several cells. For example, a release in a partitioned limit can open
global slack that several partitions may burst into. The capacity names
all of them in one call, so that the admitter can give the room out in
rank order across them. If the capacity made one call per cell, the first
cell named would take the room, whatever the ranks.

- A capacity whose cells don't affect each other, such as a bucket per
  tenant, names one cell per call.
- The capacity doesn't know which cells have requests waiting, and doesn't
  need to. It names every cell that may have room, and the admitter skips
  the cells that no line waits on.

**When a capacity may signal.** The admitter may call `hasRoom` and
`takeRoom` on the cells before `handleCellsChanged` returns. So the capacity
calls it last, after its own state is up to date. This differs from PR
#17's waiting-set listeners, which must not call the set back
synchronously. The admitter needs the synchronous call for its handoff
(see "Serving cells").

**A capacity is given as a maker.** `createAdmitter` takes a list of
`MakeCapacity` functions, and not capacities. Each built-in, such as
`concurrency(5)`, returns a maker. The admitter calls each maker once, and
is then the only code that has the capacity and its cells. PR #17 gives a
waiting set to a dispatcher in the same way, as a `MakeWaitingSet`.

- **No other code can call `hasRoom`, `takeRoom`, or `reserveRoom`.** These
  methods have rules: check and take in one step, release each permit once,
  start or release each reservation once. Only the admitter follows them,
  and only the admitter can reach them.
- **One capacity has one admitter**, with no check at run time. The signal
  is an argument of the maker, so a capacity has no method that takes a
  listener, and a second admitter has nothing to call.
- **A maker that is used twice makes two capacities.** `const limit =
  concurrency(5)`, given to two admitters, gives each admitter its own
  five slots. A maker whose state must not be made twice throws on its
  second call: for example `adaptiveConcurrency`, which wraps one limit
  algorithm.
- **A built-in may return more than the maker.** Some capacities have
  operations of their own, such as reading an adaptive limit, or pausing
  a bucket after a vendor refuses a call. The value that the built-in
  returns carries those methods next to the maker. They are safe for any
  code to call.

**Why one capacity has one admitter.** One pool of room needs one queue.
The rule (section 2) orders requests by rank, and a rank means something
only inside one admitter. With two admitters on one capacity, nothing
could order their requests against each other, and the one that the
capacity signalled first would be offered all new room first. That is
problem 8, two queues for one resource, in another form.

- **What looks like a need for two admitters** is usually a need for
  different treatment by context, which one admitter gives:
  - different capacities for different requests: `cellOf` may return
    `undefined`;
  - a different rank, timeout, or refusal delay for different requests:
    each may be a function of the context.
- **If two admitters must draw on one resource**, the resource has to say
  how its room is split between them. That is what cells are for. A later
  helper could give each admitter its own capacity over one pool, with a
  share rule between them, as partitions have today. A Redis bucket
  shared by several processes already works this way: each process has
  its own leased cell, and the bucket splits tokens between them, first
  come, first served. Nothing in `Capacity` or `Cell` has to change for
  this, and this design does not include it.

**The waiting count.** A cell's waiting count is the number of calls for
which the admitter is about to call `takeRoom`, or would call it if the
cell were not blocked.

- **Who reports.** The admitter adds one for each of its requests that
  waits on the cell, and takes one away when that request is granted,
  leaves, or moves to wait on another cell. A request that the fast path
  grants is never counted.
- **What it leaves out.** A request counts only on the cell that blocks
  it. A request that needs a limit and a bucket, and waits on the limit,
  is not in the bucket's count: it would not take room from the bucket even
  if the bucket had room.
- **Why a `delta`.** A serve that grants or moves many requests reports
  once, and the cell keeps one number.
- **Who listens.** Only a cell that has a use for the count has the
  method. A remote cell fetches tokens by its count (see "Remote
  capacities: leases"). A plain or partitioned limit has no method, and
  pays nothing.
- **Why a push.** PR #17 moved from a push to a pull between its waiting
  set and its dispatcher, because the push cost work on every submit.
  Here the push happens only when a request waits, and only on a cell
  that has the method. The fast path never makes it. A pull would need
  the cell to hold a callback into each admitter, which ties the two
  signals together.

### 2. The admitter

```ts
const admitter = createAdmitter<Ctx>({
  capacities: [
    adaptiveConcurrency({ limit, partitions }),
    redisBucket({ bucket, keyOf }),
  ],
  rank: priority({ priorityOf: (c) => c.priority, agingMs: 2_000 }),
  waitPolicy: { maxWaiting: { perLine: 1_000 }, timeoutMs: 5_000 },
  reservations: { maxRankGap: 1_000 },
  now: performance.now,
});
```

`createAdmitter` returns PR #17's `Admitter`. This is the whole of what a
caller of an admitter sees. The shapes are PR #17's, with the changes that
"Changes to the scheduling abstractions" lists:

```ts
type Admitter<Context> = {
  /**
   * Gives a permit at once, or returns `undefined` when the request can't
   * start now, or may not pass a request that waits. Then the caller
   * calls `acquire`. It makes no promise, so it is the fast path.
   */
  tryAcquire(context: Context): CallPermit | undefined;

  /**
   * Resolves with a permit when a call of `context` may start, or with a
   * refusal from the wait policy. When `signal` aborts first, the request
   * leaves, and the promise rejects with the signal's reason.
   */
  acquire(context: Context, signal: AbortSignal): Promise<AdmissionResult>;
};

type AdmissionResult =
  | { readonly ok: true; readonly value: CallPermit }
  | { readonly ok: false; readonly error: Error };

/**
 * The right to run one call. The call has started when the caller gets
 * it. The caller calls exactly one method, once, when the call ends. The
 * methods never throw. A second call does nothing, and is reported.
 */
type CallPermit = {
  /** The call completed. Its latency is a sample of normal load. */
  releaseAndRecordSuccess(weight?: number): void;
  /** The call failed in a way that signals overload. */
  releaseAndRecordDropped(weight?: number): void;
  /** The call's latency says nothing about load, or no call ran. */
  releaseAndIgnore(): void;
};
```

`weight` is the amount of work in the call, for example its number of
items. A `Limiter` is an `Admitter`, and its `LimitAllotment` is
`CallPermit` (see section 5). The options of `createAdmitter` are
`capacities` (this section and section 1), `rank` ("Rank"), `waitPolicy`
("Wait policy"), `reservations` ("Reservations"), and `now`.

**Composition is the list.** A call starts when every capacity's cell for
the context has room. The admitter then calls `takeRoom` on each, and
grants its own permit (see "Permits and release"). No capacity wraps
another.

With no cell, the call starts at once. The admitter's permit then has no
cell permit to release. So a capacity can leave a request alone: its
`cellOf` returns `undefined`. A capacity with a `keyOf` option does this
when `keyOf` returns `undefined`.

#### The rule

The admitter's behavior is one rule. The subsections after this one
describe how the admitter follows the rule without a scan.

> **Rule.** Whenever something changes, the admitter grants a permit to the
> waiting request with the smallest rank, among those whose cells all
> have room. It repeats this until no waiting request can start. All of
> it happens in the same synchronous step as the change.

Two things are a change:

- **A request arrives.** For this step it counts as a waiting request. If
  it still waits when the step ends, the wait policy decides whether it
  may stay.
- **A capacity signals**, through `handleCellsChanged`.

A request that leaves (abort, deadline, refusal) is not a change, because
it gives no room back. The one exception is a request with reservations:
it releases them when it leaves, and the capacity then signals. When two requests have the same rank, the one that
arrived first goes first.

The goals follow from the rule:

- **No head-of-line blocking.** A request with a blocked cell is not a
  candidate, so it can't be in the way of one that can start.
- **No starvation by new requests.** Room appears only through a change,
  and the rule runs in the same step. So when a new request arrives, no
  waiting request can start, and the new request takes nothing that a
  waiting request could have used.
- **Room is never left unused** for a request that can't start yet. The
  cost is that a request that needs several cells can be passed again
  and again. The `reservations` option bounds that, and gives up a little of
  this point to do it. See "Reservations".

**The reference implementation is a scan.** Keep every waiting request in
one list, in rank order. On each change, walk the list from the front, and
grant each request whose cells all have room. That is O(n) per change,
which is problem 3, so the admitter doesn't work this way. But it is a
dozen lines, it is the rule as written, and the tests use it as the oracle
(see the plan).

**With the `reservations` option, the rule has a second part.** Before a
request takes a cell's room, a request far enough ahead of it that needs the
same cell may reserve the cell's room. "Reservations" gives that part, and
the scan's form of it. The subsections before "Reservations" describe the
admitter without the option.

#### Following the rule without a scan: lines

Requests with the same cells form a *line*, in rank order. The admitter
keeps:

- **For each line:** its cells, its requests, and the one cell that it
  waits on now. A line with no requests is dropped.
- **For each cell that lines wait on:** those lines, ordered by the rank of
  each line's first request.

**A line waits on one cell at a time, and keeps nothing while it waits.**
(With the `reservations` option, its first request may have reservations on
cells that come before the one it waits on.) This is an index, and not part
of the rule. A line with a blocked cell can't start, whatever its other
cells answer. So the admitter records one cell that blocks the line:
the cell that the line *waits on*. It does not look at the line again
until that cell changes. The list of
capacities is checked in order, and the first blocked cell is the one the
line waits on.

**The order of the list.** As a default, put the capacity that blocks most
often first, so that a line rarely has to move. The order also decides which
cell hears of a request (see "The waiting count"). A remote bucket that
comes after a limit does not hear of a request while the limit blocks it,
and starts to fetch only when the request reaches it. With the
`reservations` option, the order also decides what a request may reserve:
see "The order of the list, with reservations".

For the index to give the rule's answer, the admitter keeps this true at
all times:

> At the end of every change, every line waits on exactly one of its
> cells, and that cell is blocked.

A cell that a line waits on gets room only with a signal that names it
(see "Room appears only with a signal"), and the admitter serves every
cell that a signal names. So no line can miss room. Its other cells may
fill and empty while it waits, and the admitter ignores that: it asks
them again when the cell that the line waits on changes.

What the index saves, compared with the scan:

- **Work per change.** Take one shared limit and a bucket per tenant, with
  1,000 lines that each wait on their own bucket. The scan would ask 1,000
  buckets on every release of the limit. With the index, none of those
  lines waits on the limit's cell, so a release looks only at lines that
  may start.
- **A true waiting count.** A cell hears only of the requests that it
  blocks (see "The waiting count").
- **A cheap fast path.** A cell that a line waits on is blocked. So a
  request whose cells all have room competes with no line, and the
  admitter needs no lookup to know it.

#### When a request arrives

The admitter looks up the request's cells with `cellOf`. Then:

1. **Fast path.** If every one of the request's cells has room: call
   `takeRoom` on each cell and grant the permit. The request never joins a
   line. `tryAcquire` does only this step, and returns `undefined` if it
   fails.
2. **Otherwise a cell is blocked.** The wait policy is checked, and may
   refuse the request. If not, the request joins its line, at its place
   by rank. A new line waits on the first of its cells that is blocked,
   in list order. Nothing is served.

**Why the fast path follows the rule.** It is the rule's "a request
arrives" case, without the scan. At the end of every change, no waiting
request can start, and every line waits on a blocked cell. Room appears
after that only with a signal, which is a change of its own. So when the
request's cells all have room, no line waits on any of them, the request
is the only candidate, and it is granted. This synchronous handoff is
what fixes starvation (problem 2).

**When the wait policy is checked.** The rule says: when the request still
waits at the end of the step. Step 2 checks before the request joins,
which is the same thing, because a request with a blocked cell can't be
granted in that step.

**The fast path looks only at the request's own cells.** PR #17's contract
says that `tryAcquire` must return `undefined` while any request waits in
the admitter, so that a new request can't pass a waiting one. That is too
broad once an admitter has more than one cell (problem 9): a request that
waits on partition `a` would make every new request for partition `b` take
the slow path, though the two don't compete.

#### Serving cells

To serve cells is to give their room to the lines that wait on them, in
rank order.

**One set of cells to serve.** The admitter keeps a set of cells to serve.
A signal adds every cell that it names, and nothing else adds to the set.

The admitter serves the whole set once, at the end of its outermost entry:
a release, or a signal from outside a release. So the cells of one event
are always served together, however many signals the event causes:

- A permit for several cells releases every cell's permit first. Each
  release may signal. The cells are served once, after the last release.
  Otherwise a line that needs two of those cells would be served after
  the first release, find the second cell still blocked, and might be
  passed.
- A signal that arrives during a serve adds its cells to the set that is
  being served.

The steps of a serve:

1. **Pick a line.** Among the lines that wait on the cells being served,
   take the line whose first request has the smallest rank. If no line
   waits, stop.
2. **Ask the cell that the line waits on:** `hasRoom()`.
   - No room: this cell is no longer being served. Go to 1.
3. **Ask the line's other cells**, in list order.
   - **One of them is blocked.** The line stops waiting on its cell and
     waits on that one. Nothing is taken. Go to 1.
   - **None is blocked.** Call `takeRoom` on each of the line's cells, and
     grant the permit to the line's first request. If the line has more
     requests, it keeps waiting on its cell, at the place of its new first
     request. Go to 1.

Why each step is as it is:

- **Step 1 picks across all the cells being served**, because one event
  may have given room to several of them, and the rule says the smallest
  rank goes first. Inside a line the first request has the smallest rank,
  so the pick is the smallest rank among all requests that wait on those
  cells. With a small heap of the cells, keyed by the rank of each cell's
  first line, the pick costs O(log k) for k cells.
- **Step 2 asks before every grant**, because a signal only says that the
  cell may have got room, and because an earlier `takeRoom` in this serve
  may have used the room. That `takeRoom` may have been on another cell:
  when two partitions burst into the same slack, the first grant leaves the
  second partition blocked.
- **Step 3 moves a line that can't start**, so that the next line can use
  the room. This is what prevents head-of-line blocking. The moved line
  takes nothing with it, so there is nothing to undo, and no deadlock.
  (For a line whose first request has reservations, see "Reservations".)
- **The loop ends.** Each pass grants a permit, moves a line to a blocked
  cell, or stops serving a cell. A blocked cell can't get room back during
  the serve, because a serve only takes room, and a `takeRoom` never gives a
  cell room.

With one cell, this is a plain queue: grant in rank order until the cell is
blocked again. The cost of a serve grows with the number of cells named,
so a capacity whose cells don't affect each other costs the same as it
would with one call per cell.

**Handoff is synchronous.** A permit's release updates the capacity, the
capacity signals, and the admitter serves the cells, all before the release
returns. No new request can run in between. PR #17's `ConcurrencyLimit`
already grants inside its release.

A grant resolves a promise, so the caller's code runs later, and not
inside the serve.

#### Permits and release

There are two permits for each call, of the same type:

- **A cell's permit** comes from `takeRoom`. It keeps what its release
  needs, for example its partition and start time, so a release never runs a
  resolver again (problem 5). Only `takeRoom` makes a permit, so nothing can
  release room that was never taken. Both `onAllotmentReleased` methods go
  away (problem 6).
- **The admitter's permit** is the one the caller gets. The admitter
  always grants its own permit, whatever the number of cells, and keeps
  the cell permits.

**A permit means that the call has started.** A cell counts the call, and
may measure its latency, from the `takeRoom`. So whoever gets a permit
starts the call at once. If it will start nothing after all, it releases the
permit at once with `releaseAndIgnore`. Room for a call that has not started
is a reservation, and only the admitter makes one (see "Reservations").

**A second release.** The rule differs between the two permits:

- **The admitter's permit ignores it.** The first release counts, and
  releases each cell's permit with the same outcome. Any later release
  changes nothing, touches no cell, and is reported as a caller's bug. A
  release that counts twice would let the limit admit more calls than it
  allows, with no sign of it, so this is enforced in code, in one place.
- **A cell's permit never sees one.** The admitter releases it exactly
  once, so no capacity has to guard against a second release. Anything
  else that uses a cell directly takes on the admitter's duty: it
  releases each cell permit exactly once.

**The admitter's permit does not expose the cell permits.** It keeps them
in a closure or a `#private` field: there is no property and no getter
that gives them out. A TypeScript `private` field is not enough, because
it is still there at run time. Otherwise a caller could release a cell's
permit directly, and go around the guard.

A permit for several cells is released as one event: see "One set of
cells to serve".

#### A worked example

Cells A and B each allow one call. Line X's requests draw from A and B.
Line Y's requests draw from A only. A is free, and B is full. The
admitter has no `reservations` option.

| Event | What the admitter does | After |
| --- | --- | --- |
| Request 1 arrives for X. | B is blocked. Request 1 joins X. X waits on B, its first blocked cell. | X waits on B. A is still free, and X has taken none of it. |
| Request 2 arrives for Y, with a larger rank than request 1. | Fast path: A has room. Call `takeRoom` on A, and grant. | Request 2 runs. A is full. Request 2 passed request 1. |
| B's call ends. Its capacity signals B. | Serve B. Step 1: X. Step 2: B has room. Step 3: A is blocked, so X moves to A. Step 1: no line. Stop. | X waits on A. B is free, and X has taken none of it. |
| Request 3 arrives for Y, with the largest rank. | A is blocked. Request 3 joins Y, and Y waits on A. | X and Y wait on A. |
| Request 2's call ends. Its capacity signals A. | Serve A. Step 1: X, because request 1 has a smaller rank than request 3. Step 2: A has room. Step 3: B has room, so call `takeRoom` on A and B, and grant request 1. Step 1: Y. Step 2: A is blocked. Stop. | Request 1 runs. Y waits on A. |

If B had filled again before the last row, step 3 would move X back to B,
and the next pass would grant request 3. So request 1 can be passed more
than once, and nothing bounds it. The `reservations` option does: see
"Reservations".

**Why request 2 may pass request 1.** The other choice is to make new
requests for A wait behind X while X waits on B. Then A's room stays unused
for as long as B is full, which is head-of-line blocking. The rule never
leaves room unused for a request that can't start. With `reservations`,
request 2 may still pass request 1 here, as long as request 1 is not first
for B, or request 2 is at most `maxRankGap` behind it.

#### Rank

`rank(context, info)` returns a number when the request joins. The smallest
number goes first, inside a line and between the lines of a cell. `info`
has the clock time and a sequence number. Every built-in rank is in
milliseconds, so a difference of two ranks is a time.

The built-in ranks:

- **`fifo()`** (the default): the join time.
- **`lifo()`**: the join time, negated.
- **`priority({ priorityOf, agingMs })`**: the join time, minus
  `priority × agingMs`. So each level of priority is worth a head start
  of `agingMs`. A request goes before a request one level below it,
  unless that one joined more than `agingMs` earlier. A request that has
  waited longer than its gap in levels times `agingMs` can no longer be
  passed by a new arrival, so low priority work is never starved forever.
  The rank is fixed when the request joins, and nothing is sorted again.
  `agingMs` must be finite. The larger it is, the closer the order is to
  strict priority, where a higher level always goes first.

**Not included: weighted fairness.** A rank that gives each flow, for
example each tenant, grants in proportion to a weight is left out for now.
It can't be a plain function of the request: it must know when a request
is granted, and when one leaves without a grant. It could be added later
by letting a rank be an object with a hook for each of those two events.
Nothing else in the design would change.

**Rank and capacity are separate tools.** A partition's guaranteed share and
burst cap are capacity rules: hard limits, however requests are ordered.
Rank decides who goes first among requests that capacity would admit. For
example, partitions keep bulk work to 20% at saturation, and `priority()`
orders the requests inside that share.

#### Wait policy

The wait policy says whether a request that can't start at once may wait,
for how long, and how it is refused. It replaces
`AllotmentUnavailableStrategy`. It is a config object:

```ts
waitPolicy: {
  /** How many requests may wait. At least one of the two is required. */
  maxWaiting:
    | { perLine: number; total?: number }
    | { perLine?: number; total: number };

  /** How long a request may wait. Default: `Infinity`. */
  timeoutMs?: number | ((context: Context) => number);

  /** Hold back a refusal that is made on arrival. Default: no delay. */
  delayedRefusals?: {
    delayMs: number | ((context: Context) => number);
    /** Default: 100. Past it, a refusal is not delayed. */
    maxConcurrentDelays?: number;
  };
};
```

**`maxWaiting`.**

- `perLine` is a limit for each line. A request is refused when its own
  line is full. With only a total, the waiters of one full partition would
  fill the backlog, and requests for partitions with room would be
  refused: head-of-line blocking again, one level up.
- `total` is a limit for the whole admitter. Use it when there may be many
  lines, for example one per tenant, to bound memory.
- At least one of the two is required. A limit that is left out is
  `Infinity`. A request is refused when either limit is reached. So
  `{ total: 100 }` means "100 in all, in any lines", and no combination
  is an error.
- With a plain limit there is one line, so `perLine` is today's
  `backlogSize`. With partitions it is a limit for each partition.

**`timeoutMs`.** A request that still waits after this long is refused. A
function of the context gives each request its own timeout, as today's
`backlogTimeout` does.

**Refusals.** A request is refused in two ways:

- **On arrival**, when it can't start and may not wait: its line is full,
  or the admitter is full.
- **After a wait**, when its timeout passes.

The admitter makes the refusal's error, which says which of these it was.
A refused request resolves `acquire` with `{ ok: false, error }`. For a
dispatcher, that is PR #17's refusal: the waiting set cancels one call's
items.

A cell plays no part in a refusal. A cell says only whether it has room,
and not when it will. So a request that a cell blocks waits, and is
refused only when its timeout passes. A refusal on arrival with a
`retryAfter` is left out. Even a cell that knew when it next has room
could not say when this request would get it, so with requests ahead in
the line the check would be wrong.

**`delayedRefusals`** holds back a refusal on arrival for `delayMs`, as
backpressure on a caller that would retry at once. It is today's
`DelayedRejectStrategy`.

- It applies only to a refusal on arrival. A request that timed out has
  already waited.
- A delayed request is not waiting. It takes no place in a line, and gets
  no permit if room appears during the delay.
- `maxConcurrentDelays` bounds the number of delays that run at once.
  Refusals pile up under overload, and each delay is a pending promise.
  It sits inside `delayedRefusals`, so it can't be given without a delay.

**Today's strategies, as configs:**

| Today | `waitPolicy` |
| --- | --- |
| No strategy (a `Limiter`'s default): refuse at once | `{ maxWaiting: { perLine: 0 } }` |
| `DelayedRejectStrategy` | `{ maxWaiting: { perLine: 0 }, delayedRefusals: { delayMs } }` |
| `BlockingBacklogRejection` | `{ maxWaiting: { perLine: n }, timeoutMs }` |
| Wait forever (`ConcurrencyLimit`) | `{ maxWaiting: { perLine: Infinity } }` |

A backlog with a delayed refusal for a request that finds its line full is
new: `{ maxWaiting: { perLine: n }, timeoutMs, delayedRefusals }`.
`DelayedThenBlockingRejection` has no direct replacement. Its delay
existed to put low priority partitions behind others, which `priority()`
now does.

**No default in `createAdmitter`.** `waitPolicy` is required, and so is
`maxWaiting` in it. So the code that makes an admitter always says how
many requests may wait. A queue with no limit has to be asked for:
`maxWaiting: { perLine: Infinity }`, which is what `ConcurrencyLimit`
passes. A `Limiter` has a default of its own: with no `waitPolicy`, it
refuses at once, as today.

**Why a config, and not a function.** One object covers every policy that
this design needs, with less public surface than a function and a factory
for each policy. The config also lets the model-based test generate
policies as numbers. If a policy is needed that the config can't express,
`waitPolicy` can later take a function as well, with no breaking change.

**Deadlines and dispatchers.** A dispatcher's request stands for whichever
items bind when the permit arrives, so a timeout on the request can cancel
items that only just arrived. Behind a dispatcher, leave `timeoutMs` out,
and give each item its own deadline through `submit`'s `signal`. Timeouts
in the wait policy are for direct callers.

#### Reservations: requests that need several contended cells

**The problem.** A request that needs cells A and B starts only when both
have room in the same step. Without reservations, it keeps neither while it
waits. So it can wait until its timeout when two things stay true together:
requests that don't need B keep A full, and requests that don't need A take
B's room as it appears.

This hits two splits that cross. Take a limit with a partition per
priority, and a bucket per site, which is what the monorepo's EMR clients
use. A bulk request for site `s` needs the bulk partition and the bucket
of `s`. Other sites keep the bulk partition full. Interactive requests for
`s` take the bucket's tokens as they arrive. The bulk requests for `s`
are passed again and again, while every other request flows.

Batch schedulers have the same problem, with jobs that need many nodes.
Their fix is called *backfilling with reservations*: the job at the head
of the queue gets a reservation, and other jobs may go first only when
they don't delay it. This design does the same, without run times.

**The option.**

```ts
reservations?: {
  /** How far ahead, in rank, a request must be to stop another. */
  maxRankGap: number;
  /** How much of one cell may be reserved at once. Default: 1. */
  maxReservedPerCell?: number;
};
```

Without the option, the admitter makes no reservation, and the problem
stays.

**Words.**

- A waiting request *has a reservation on* a cell when the admitter has
  taken the cell's room for it, and its call has not started.
- A request *can start* when each of its cells has room, or has a
  reservation for it.
- The *blocking cell* of a request that can't start is its first cell, in
  the order of the capacity list, that is blocked and that it has no
  reservation on.
- A request is *first for* a cell when the cell is its blocking cell, and
  no waiting request with the same blocking cell has a smaller rank.
- A request that is first for its blocking cell has a *claim* on each of
  its cells that comes before the blocking cell, and that it has no
  reservation on.

**The rule for reservations.**

> A request may take a cell's room only if no claim on that cell belongs
> to a request that is more than `maxRankGap` ahead of it in rank. When
> there is such a claim, its owner first reserves the cells that it has a
> claim on, in the order of the capacity list. A reservation ends only
> when its request starts or leaves.

Then the request that was stopped takes the room that is left, if any.

The details that make the result exact:

- **In list order, and no further than the first cell that can't be
  reserved.** The owner reserves its claimed cells one by one, in the
  order of the capacity list. It stops at the first one that it can't
  reserve: the cell has `maxReservedPerCell` reservations already, or it
  has no `reserveRoom`. Its claims on that cell and on the later ones
  stop no one. So a request's reservations are always the first of its
  cells, with no gap, and "No deadlock" below depends on that.
- **A reservation is a take.** So the rule applies to it too: a request
  may not reserve a cell that a request more than `maxRankGap` ahead of
  it has a claim on. That request reserves first.
- **Several claims.** When the claims of several requests stop one
  request, their owners reserve in rank order.
- **Equal ranks** go by arrival, here as everywhere. So at most one
  request is first for a cell.

Why each part is as it is:

- **Only a request that is first for its blocking cell may reserve.** A
  request with others ahead of it for B could not use A yet. If it reserved
  A, A would stand unused for as long as those others take. So a pass by a
  request that needs A is harmless until the request is next for B.
- **`maxRankGap` says which passes are allowed.** A request a little
  behind may still go first. A request far behind may not. The gap is in
  the rank's own terms, so it follows the order that the rank gives.
- **The check is made on every take**, on the fast path too. A request
  that arrives when A has room would otherwise take it with no look at
  the requests that wait on B.
- **A reservation never ends early.** If it did, its request would be an
  ordinary waiter again, and could be passed again in the same way.
- **`maxReservedPerCell` bounds the unused room.** When a cell already has
  that many reservations, a claim on it stops nothing. Without the bound,
  many requests that each wait on a different blocked cell could reserve all
  of one shared cell between them, and block requests that can start.

**What bounds a reservation.** A request reserves only when it is first
for its blocking cell B. So it waits for about one release of B, plus one
for each request that goes ahead of it on B after that. A reservation is
kept when its request stops being first. This is expected: the rank says
that those requests go first, and the reservation only keeps requests far
behind from taking A.

- **Under `fifo()`** no later request has a smaller rank, so nothing goes
  ahead.
- **Under `priority()`** a request of a higher level that joins within
  the aging time has a smaller rank. So a reservation can last for about
  the aging time, while such requests keep arriving for B.
- **Under `lifo()`** every newer request has a smaller rank. So nothing
  bounds a reservation but its request's timeout.
- **A request that leaves** (timeout, abort) ends its reservations.

**No deadlock.** A request reserves only cells that come before the cell it
waits on, in the order of the capacity list. A deadlock needs a ring of
requests, each of which waits on a capacity that the next one has reserved.
Along such a ring the capacities would come later and later in the list, and
a ring can't do that.

**An example.** Cells A and B each allow one call, and the list is [A, B].
Ranks are join times in milliseconds, and `maxRankGap` is 100. R1 needs A
and B. Requests named S need A. Requests named U need B. At the start,
A is free, B runs a call until 300, and U1 (rank -10) waits on B.

| Time | Event | What the admitter does |
| --- | --- | --- |
| 0 | R1 arrives. | A has room, and B is blocked. R1 waits on B. |
| 200 | S2 arrives. | U1 is ahead of R1 for B, so R1 has no claim on A. S2 takes A. |
| 300 | B's call ends. | U1 starts on B. Now R1 is first for B. A is full, so R1 has no claim on it yet. |
| 350 | S2's call ends. | A is free, and no request takes it. Now R1 has a claim on A. |
| 400 | S3 arrives. | S3 is 400 behind R1, which is more than 100. R1 reserves A. S3 waits on A. |
| 500 | U1's call ends. | R1 can start: B has room, and R1 has a reservation on A. R1 starts. |

The reservation lasts 100 ms. Without reservations, S3 would take A at 400,
B's room at 500 would stand unused or go to the next request for B, and
nothing would bound how often that repeats.

**In the scan.** The reference implementation walks the waiting requests
in rank order. For each request that can start:

1. For each cell that the request would take, find the claims that stop
   it. Their owners reserve, in rank order, as "The rule for
   reservations" says.
2. A reservation changes which requests are first for a cell, so it can
   make new claims. Repeat step 1 until no claim stops the request, or
   the request can no longer start.
3. If the request can still start, grant it.

**In the index.** At most one request has claims because of a given blocked
cell: the first request of the first line that waits on it. So the admitter
keeps, for each cell, the ranks of the claims on it, and changes them only
when the first line on a blocked cell changes. Before any take, on the fast
path and in a serve, it compares the request's rank with the smallest claim
on each cell: one comparison for each cell. Only when a claim stops the
request does it do more work. A line whose first request has reservations
waits on its blocking cell like any other line, and step 3 of a serve skips
the cells that the request has reserved. `tryAcquire` returns `undefined`
when a claim stops its request.

**How a cell is reserved.** `takeRoom` means that a call starts now. A
reservation is room for a call that may never start, so it has its own
method, the optional `Cell.reserveRoom`:

- The admitter calls `reserveRoom` to take the room. The reserved room
  counts against the cell's room, as a running call does.
- When the request starts, the admitter calls `start(now)`, and gets the
  call's permit. A cell that measures latency counts from here, and not
  from the start of the reservation.
- When the request leaves, the admitter calls the reservation's
  `release()`. The cell records no call, so a reservation that ends this
  way leaves no trace in its metrics. The capacity signals, so the room goes
  to the requests that wait. This is the one undo in the design.
- A request that has reservations and waits on B is in B's waiting count, as
  any request that waits on B is.
- A cell without `reserveRoom` can't be reserved. If a request has a claim
  on such a cell, it reserves nothing, and its claims stop no one.
  Every built-in capacity has the method. A remote bucket reserves a
  token that it has locally (see "Remote capacities: leases").

This is a small form of today's `AllotmentReservation`, with `start` for
`commit` and `release` for `cancel`. Today every acquire goes through a
reservation. Here only a waiting request gets one: a request that starts at
once is checked first and then taken, with nothing to cancel.

**The order of the list, with reservations.** A request reserves the earlier
cells of the list while it waits on a later one. So put first the cells that
cost least to leave unused, and last the ones that are shared most widely. A
local limit comes before a remote bucket. Then a request reserves a local
slot while it waits for a token, and does not keep a token while it waits
for a slot.

With two remote buckets, the first is not last, so a request can reserve
one of its tokens while it waits on the second. A reserved token stands
outside its bucket, and the bucket refills behind it. So more calls can
start at once than the bucket's size, by the number of reserved tokens.
`maxReservedPerCell` bounds that: with the default of 1, it is one token
for each cell, in each process. Put first the bucket whose tokens cost
least to keep.

**What remains.**

- Without the option, the problem stays as described.
- A claim on a cell that already has `maxReservedPerCell` reservations stops
  nothing, so a request can still be passed until a reservation on that
  cell ends.
- With a very large `agingMs`, a request of low priority is passed by
  design, for as long as requests of higher priority arrive.
- Reservations leave room unused: up to `maxReservedPerCell` for each cell,
  for the time that "What bounds a reservation" gives.

### 3. Remote capacities: leases

A remote resource can't answer synchronously, so its capacity keeps tokens
locally:

- The cell has room when it has a local token.
- With no token, the cell is blocked. `hasRoom` starts nothing. The cell
  starts a fetch, in the background, when its waiting count leaves zero
  (`recordWaitingCountChange`). It fetches as many tokens as the count says,
  in one round trip.
- When tokens arrive, the capacity signals. The admitter gives each token to
  the request that ranks first at that time. A request keeps a local slot
  during the round trip only when it has a reservation on it (problem
  7).
- When the remote says "none until T", the cell stays blocked, and
  fetches again at T with its own timer.
- When the remote doesn't answer, the cell's own fetch timeout ends the
  fetch. The Redis bucket then fails open, as today: the capacity signals,
  and the cell has room for a short time. Then it tries the remote again.
- A token with no taker stays for the next request of the cell. Tokens
  that nobody uses for a while are given back.
- A leased cell has `reserveRoom`. It sets aside one token that the cell
  has locally, and never starts a fetch: the admitter reserves only a
  cell that has room. `start` uses the token for the call. `release` puts
  it back with the cell's local tokens. A reserved token is not given
  back to the remote while it is reserved.

A wait on a remote cell never fails a request. Only the wait policy's
timeout and the caller's signal end a wait.

**No fetching ahead, for now.** A cell fetches only what its waiting count
says, so the behavior across processes matches today's: one token per
call, taken from Redis before the call starts. The interface does not
stop a capacity from fetching ahead by a rule of its own, for example
from its recent rate of takes, so that a busy cell admits without a round
trip. That leaves tokens in idle processes for a while. The built-in
capacities have no such option yet.

A helper, `leased({ fetch, giveBack })`, holds this logic, so each remote
capacity only supplies its two remote calls.

### 4. The built-in capacities

Each of these returns a `MakeCapacity`.

**`concurrency(n)`** (scheduling): one cell. It returns its
`runningCount` next to its maker. `ConcurrencyLimit` is built on
`createAdmitter` with `concurrency(n)` as its one capacity, and a wait
policy with no limit and no timeout. It keeps its public shape (see
"Changes to the scheduling abstractions").

**`tokenBucket({ size, refillPerSecond, keyOf? })`** (scheduling): local.
One cell per key. Its room comes back with time, so it does the work that
"Room appears only with a signal" asks for:

- **With nobody waiting**, it works out its tokens from the clock when it
  is asked. It needs no timer.
- **While a request waits** (its waiting count is above zero, so it has
  `recordWaitingCountChange`), it sets a timer for its next token. It
  adds tokens only when the timer fires, and then signals. So a late
  timer can't give room to a new request ahead of the ones that wait.
- It takes a clock and a timer as options, for tests.

**`adaptiveConcurrency({ limit, partitions?, operationNameFor?, ... })`**
(`adaptive-concurrency`):

- **Cells:** one, or one per partition.
- **`hasRoom`:** by today's rules: in-flight below the limit, or the
  partition's guaranteed share and burst rules.
- **`takeRoom`:** counts the call, and returns a permit with the start time,
  the in-flight count at the start, the operation name, and the partition.
- **Release:** lowers in-flight, and gives the limit its sample: RTT, the
  drop flag, and the weight. Stall detection works as today. Then it
  signals once, with each cell that may now have room: the permit's own
  partition, and, when global in-flight falls below the limit, every
  partition that may burst.
- **Limit changes:** a higher limit signals once, with every cell.
- **Recovery probe:** the probe timer lives in the capacity. Raising the
  limit from 0 is a limit change.
- **Made once.** It wraps one limit algorithm, so its maker throws on a
  second call.

**`redisBucket({ bucket, keyOf?, appliesTo? })`** (Redis package): built on
`leased`. One cell per key. The bucket script changes to grant up to `n`
tokens in one call. Today it grants one.

**Not included: `keyed`, and dropping idle cells.** A `keyed(keyOf,
make)` helper would make one inner capacity per key, for example one
adaptive limit per tenant inside one admitter. No goal needs it, and
nothing has a limit per key today, so it is left out.

**Cells are kept.** A capacity never drops a cell that it has made. This
is a tentative decision (see open question 3).

- **Why dropping is not simple.** The admitter finds its lines by cell
  object. If a capacity dropped a cell and later made a new one for the
  same key, it would signal the new object, and a line that includes the
  old one would never be served. So a capacity may drop a cell only when
  no line includes it. The waiting count does not tell it that: a line
  that waits on another cell still includes this one.
- **What this asks of a caller.** The keys of a capacity must be bounded.
  A bucket for each site or tenant is fine: that is thousands of small
  objects at most. A bucket for each end user or each IP address is not.
- **How to see a problem.** Each capacity that has a cell for each key
  gives its number of cells, next to its maker, so that growth can be
  watched.
- **If a consumer needs keys without a bound,** add an optional
  `Cell.recordLineCountChange(delta)`. The admitter calls it when a line
  that includes the cell is made or dropped. A capacity then drops a cell
  when that count is zero and the cell's state is what a new cell's would
  be. It checks this in a sweep from time to time, for example when its
  number of cells doubles, because a cell can become idle with no event,
  as a bucket does when it refills. The method is optional, so adding it
  breaks nothing.

### 5. `Limiter`

`Limiter` stays as the main API of `adaptive-concurrency`. It is an
admitter: `createAdmitter` with `adaptiveConcurrency`, any extra capacities,
and a default wait policy that refuses at once:
`{ maxWaiting: { perLine: 0 } }`.

- `LimitAllotment` is `CallPermit`. One type, with one name exported from
  each package.
- `Result<LimitAllotment>` is PR #17's `AdmissionResult`.
- `withLimiter` and `makeLimitedFunction` are the way to use a `Limiter`
  directly. They get the permit, start the call in the same step, and
  release the permit with the call's outcome, so a caller can't keep a
  permit without a running call. `acquire` is the low-level form, for a
  dispatcher or for a wrapper of that kind. Code that calls it takes on
  the duty in "A permit means that the call has started".
- `acquire` takes `(context, signal)`, as every admitter does. Today's
  `acquire({ context, signal })` goes away in the same breaking release.
  There is no second form.
- `bypassResolver` goes away, with its special permit and the `bypassed`
  metric status. To skip the limiter for a request, don't call it. The
  HTTP builder keeps `bypassResolver`, `bypassLimitByHeader`, and
  `bypassLimitByMethod`, and its middleware does exactly that.
- `withLimiter`, `makeLimitedFunction`, the HTTP middleware, and the
  factories keep their shapes.

### 6. Batching through a dispatcher

The dispatcher keeps one request at the admitter for each call that a
context wants. It reads those numbers from the waiting set with
`takeChanges`. Work waits in the waiting set until a permit arrives, then
binds into the call. This design doesn't change that. A dispatcher's
request keeps its rank while it waits, so a group that has waited longest
goes first under `fifo()`.

## What the interfaces leave room for

Not decided now, but none of these needs an interface change later:

- **Shared cell permits.** The admitter releases each cell permit exactly
  once, so `concurrency(n)` can return the same permit object from every
  `takeRoom`. A call on a plain limit then costs one object, the admitter's
  permit.
- **An optional `Cell.tryTake`**, as a fast path for an admitter with one
  capacity, if a benchmark shows that the second call costs enough to
  matter.
- **No allocation to ask.** `hasRoom` returns a boolean.
- **No promise on the fast path.** `tryAcquire` is synchronous end to end,
  for every capacity, because every check is.
- **No state lookups.** The admitter can keep its lines on the cell objects,
  not in maps.
- **Rank structures.** A rank is a number, so a line can be a list, a heap,
  or buckets, by policy.
- **Ranks with state**, such as weighted fairness. See "Rank".
- **Passing by expected time.** A capacity that knows how long its calls
  take, and when a blocked cell expects room, could let a request pass a
  claim when the request should end before the claim's owner can start.
  That is what batch schedulers do with run times. It would be two
  optional methods on a cell, and one more condition in the check before
  a take.
- **A handle for one context.** A dispatcher asks again and again for the
  same context. A later `admitter.open(context)` could return a handle
  that looks its cells up once. The handle could also have
  `withdrawLast()`, which withdraws the handle's request that would be
  granted last. Then the dispatcher needs no `AbortController` for each
  request that waits, and keeps only a count for each context. This is
  left out for now: it adds to the seam, the gain is only on the path
  where a request waits, and it is not measured. `acquire` keeps its
  signal in any case, for a direct caller.

The core is checked against PR #17's benchmark (plan step 1), so each of these can be
judged with numbers.

## Changes to the scheduling abstractions

`@zingage/scheduling` needs two kinds of change. PR #17 is not merged, so
both can be made with no breaking release.

**Changes to what PR #17 defines.** These go into PR #17 itself, and are
built first (plan step 1):

1. **`CallPermit` releases return nothing, and take a weight.** The three
   methods stay: `releaseAndRecordSuccess(weight?)`,
   `releaseAndRecordDropped(weight?)`, and `releaseAndIgnore()`. Today they
   return a promise that is always settled, and take `{ itemCount }`. The
   weight is a plain number, so a release needs no object. The dispatcher
   passes its number of items as the weight. A release must update its
   capacity before it returns, because the handoff depends on it.
2. **A narrower `tryAcquire` rule.** `tryAcquire` is the synchronous fast
   path: it returns a permit, or `undefined` to say "call `acquire`". PR
   #17 says it must return `undefined` whenever any request waits in the
   admitter. The new wording: it returns `undefined` when the request
   can't start now, or when it may not pass a request that waits. For
   `ConcurrencyLimit`, which has one cell, the behavior does not change.
   See "When a request arrives" and "Reservations".
3. **A permit means that the call has started.** This goes into
   `CallPermit`'s documentation. See "Permits and release".
4. **`keyOf(context)`.** A waiting set's `groupOf` returns the context, and
   a new `keyOf` gives the value that the lanes and the dispatcher's
   request counts compare by. Today the group is both the context and the
   `Map` key, so a context can't be an object with a partition, a tenant,
   and a priority. PR #17's plan lists this as later work.
5. **The five review fixes**, from the branch
   `claude/scheduling-pr17-review-fixes`: a cancelled item that is still
   in its lane while its listeners run, a throw in a reconcile that
   stalls a context, `close()` that is memoized for good, `flush()` that
   drops a custom schedule, and the Node 26 requirement that the package
   did not declare.

**What is new**, next to `Admitter` and `CallPermit`, which stay as the
seam. The core of it, items 6 and 7 without `tokenBucket`, `leased`,
`lifo`, `priority`, `delayedRefusals`, and the `reservations` option, goes
into PR #17 too (plan step 1). The rest follows in later steps (plan steps
4, 5, and 6):

6. **`createAdmitter`, `MakeCapacity`, `Capacity`, `Cell`, `concurrency`,
   `tokenBucket`, `leased`, the ranks, the wait policy config, and the
   `reservations` option.**
7. **`ConcurrencyLimit` is rebuilt on them, and keeps its public shape.**
   It stays a class that is an admitter, with `runningCount` and
   `waitingCount`. `waitingCount` comes from the admitter, which knows how
   many requests wait. `runningCount` comes from `concurrency(n)`, which
   returns it next to its maker (see "A built-in may return more than the
   maker"). The monorepo reads the running count of a `p-limit` in one
   place, to wait until a limit is idle, so a `ConcurrencyLimit` that
   replaces it needs the getter. Its fast path is checked against the
   PR's benchmark.

What stays as PR #17 has it:

- **"Not now" never reaches the dispatcher.** A blocked cell makes a
  request wait in the admitter. Only the wait policy refuses. This keeps
  PR #17's rule that the dispatcher never retries.
- **The dispatcher asks twice for a request that waits**: `tryAcquire`,
  then `acquire`. So the admitter looks up the request's cells twice.
  This is accepted for now (see "A handle for one context").
- **The dispatcher withdraws its newest request** when a context wants
  fewer calls. Under `fifo()` and `priority()` that is the request with
  the largest rank. Under `lifo()` it is the one with the smallest. This
  is accepted: the requests of one context are alike.
- **The item, waiting-set, and sharing parts.**

**Names.** The admitter's parts follow PR #17's naming rule: a function
that responds to an event is named `handleX`, and a function that stores a
listener is named `onX`. So the function that a capacity maker gets is
`handleCellsChanged`, as a `MakeWaitingSet` gets `handleChanged`, and the
wait policy option is `waitPolicy`, not `onWait`. A cell is given no
listener, so its method is `recordWaitingCountChange`, not `handleX`. For
the terms that are not reused, see "Terms".

**Node 26.** `@zingage/scheduling` needs Node 26, and now says so in its
`engines`. `adaptive-concurrency` takes it as a peer dependency, so 0.15.0
needs Node 26 too, and declares it.

## Where the code lives

**Decided (2026-11-29):** the generic parts go in `@zingage/scheduling`,
and `adaptive-concurrency` takes it as a peer dependency.

- **`@zingage/scheduling`**: items, waiting sets, the dispatcher, sharing,
  `Admitter`, `CallPermit`, `createAdmitter`, `MakeCapacity`, `Capacity`,
  `Cell`, `concurrency`, `tokenBucket`, `leased`, the ranks, the wait
  policy config, and the `reservations` option.
- **`adaptive-concurrency`**: the limit algorithms, `adaptiveConcurrency`,
  `Limiter`, metrics, and the factories.
- **`@adaptive-concurrency/redis`**: `RedisTokenBucket` and `redisBucket`.
- **`@adaptive-concurrency/http`**: unchanged, on top of `Limiter`.

Why: the dependency follows the layering. Nothing in the generic parts is
adaptive. `@zingage/scheduling` is already public on npm (1.2.0), and
`adaptive-concurrency` already peer-depends on `@zingage/errors` from the
same repo.

- **Rejected:** the core in `adaptive-concurrency`, with scheduling
  depending on it. That reverses the layering.
- **Deferred:** a separate admission package. The core can move there later
  without type changes.
- **Costs accepted:** a change to `Capacity` ships in scheduling first. The
  scheduling source repo is private, though its npm tarball includes `src`.

## Edge cases

- **Limit decrease.** Nothing to serve. In-flight calls drain the excess.
- **A release that throws.** The admitter catches it, reports it, and still
  serves. A permit's release never throws to its caller.
- **A second release of the same permit.** Ignored, and reported the same
  way. See "Permits and release".
- **A cell method that throws.** The admitter refuses that request with the
  error, and keeps serving, so one fault doesn't stall a line. When
  `takeRoom` throws for a request's later cell, the admitter has taken the
  earlier ones already. It releases their permits with `releaseAndIgnore`
  before it refuses the request. The same goes for `reserveRoom` and for
  a reservation's `start`: the admitter releases what the request has
  reserved or taken, and refuses it.
- **Code in a cell runs in another call's async context.** A serve runs
  inside the release that freed the room. So `takeRoom`, for a request
  that waited, runs in the async context of the call that ended, and not
  of the request. A capacity must take what it needs from the `context`
  argument, and must not read async-local state.
- **A request that leaves a line** (abort, deadline): removed in constant
  time, and taken off the waiting count of the cell that it waited on.
- **A request that leaves while it has reservations.** The admitter calls
  `release` on each of them, and serves the cells that the capacities then
  name.
- **A context whose cells change.** `cellOf` runs once, when the request
  joins. A permit keeps its own state, so its release is unaffected.
- **Many cells.** A line and its place on a cell are dropped when empty.
  A capacity keeps its cells (see "Cells are kept").

## Compatibility and migration

`adaptive-concurrency` is pre-1.0, so this is one breaking release.

| Today | After |
| --- | --- |
| `Limiter`, `LimitAllotment` | Kept. `Limiter` is an admitter, and `LimitAllotment` is `CallPermit`. `acquire({ context, signal })` becomes `acquire(context, signal)`. `bypassResolver` is removed: don't call the limiter for such a request. The three release methods return nothing, where they returned a promise. `await` on them still works, and `.then` does not. 0.15.0 needs Node 26. |
| `AcquireStrategy`, `AllotmentReservation` | Replaced by `MakeCapacity`, `Capacity`, and `Cell`. There is no adapter: a custom strategy is rewritten as a capacity maker. The monorepo's `PriorityRedisTokenBucketStrategy` is one. |
| `SemaphoreStrategy`, `PartitionedStrategy` | `adaptiveConcurrency()`, without and with `partitions`. |
| `RedisTokenBucketStrategy` (`inner`, `appliesTo`) | `redisBucket()` in the `capacities` list. |
| `AllotmentUnavailableStrategy` and the built-in ones | The `waitPolicy` config. See the table in "Wait policy". `backlogSize` becomes `maxWaiting.perLine`, so with partitions it is now per partition. `delayMsForContext` becomes `delayedRefusals.delayMs`. A custom strategy has no replacement yet. |
| `WaiterQueue`, `LinkedWaiterQueue`, `capacityGroup`, `peekNext` | Removed. |
| Factories | Same signatures. |

## Plan

**Release (decided 2026-11-29).** 0.15.0 is held until
joinava/sensitive-packages#17 is merged and `adaptive-concurrency` is
rebuilt on it. 0.15.0 then ships the rebuild with the fixes already on main
(#23, #24, #26, #27). PR #25 does not ship. Its tests carry forward. Until
then, npm users stay on 0.14.0, which still has the head-of-line blocking
and starvation bugs.

1. **PR #17.** Everything in this step goes into PR #17 itself, in this
   order. Then PR #17 can merge.
   - **Its own changes:** the `CallPermit` release shape, the
     `tryAcquire` wording, the "permit means started" rule, `keyOf`, and
     the five review fixes. See "Changes to the scheduling abstractions".
   - **The core:** `MakeCapacity`, `Capacity`, `Cell`, `createAdmitter`,
     `concurrency`, `fifo`, and the `waitPolicy` config's `maxWaiting` and
     `timeoutMs`. Test the admitter against a model, as PR #17 does (see
     "The model-based test" below).
   - **`ConcurrencyLimit`, rebuilt on the core.** Check its fast path
     against the benchmark that PR #17 has.
2. **Benchmarks** in `adaptive-concurrency`: acquire and release with free
   capacity, and with a queue, for a plain limit, partitions, and a fake
   remote bucket. Also one case for two splits that cross, under load:
   how long the crossing requests wait, and how many time out. Record
   today's numbers. This step does not depend on step 1.
3. **Adaptive capacity.** `adaptiveConcurrency` with partitions, and
   `Limiter` on `createAdmitter`. Bring the tests forward.
4. **Reservations.** The `reservations` option, in the admitter and in the
   model. Run the crossing-splits benchmark with and without it, and
   choose the defaults from the numbers.
5. **Time and leases.** `tokenBucket`, `leased`, and `redisBucket` with
   the changed script.
6. **Policies.** `lifo`, `priority`, and `delayedRefusals`.

**The model-based test.** The model is the reference implementation from
"The rule". It shares no code with the admitter's lines.

- **Inputs.** A property test generates the capacities, the rank, the
  wait policy, and a sequence of events: a request arrives with a context, a
  permit is released, a limit goes up or down, a request is aborted.
- **Check.** The same events go to the model and to the admitter. After
  each event, both must have granted the same requests in the same order,
  and must hold the same waiting requests.
- **The match is exact.** Any difference is a bug, in the admitter or in
  a capacity that gave a waiting request room with no signal.
- **Time.** The test uses a fake clock for timeouts, ranks, and the
  timers of time-based capacities. A late timer is one of its events.

The model test comes with step 1. There its capacities are plain limits
and a test capacity whose cells share room, several to a list. It grows
with each later step: partitions with shares and bursting, the
`reservations` option, time-based cells, and new ranks are added to its
generators as they are built.

Tests to bring forward:

- head-of-line blocking: the PR #25 tests for both partitioned factories,
  and the order within a partition;
- starvation by new requests: the test on
  `claude/backlog-fairness-gate-d8f0fe`;
- RTT start time, and the wakeup after a cancel (PR #26);
- every `BlockingBacklogRejection` test for timeout, abort, and expiry;
- new: a second release of a permit changes nothing and is reported; the
  admitter's permit gives no way to reach a cell's permit;
- new: a release goes to the partition that admitted the call even when the
  resolver's answer changes; a bucket waiter is tried when its bucket
  signals, and not on unrelated releases; a token bucket with a waiter gets
  room only when it signals, even when its timer fires late; a request waits
  through a slow or failed fetch and is never refused by it; a capacity
  names, in one call, every cell that may have got room; partitions that
  burst into the same slack are served in rank order; a line that needs two
  cells of one permit is served once, after both are released;
- new, for reservations: the example in "Reservations", step by step; a
  request that is not first for its blocking cell reserves nothing; a
  request that leaves releases its reservations, and the room goes to the
  next request; a cell with `maxReservedPerCell` reservations takes no more;
  a reserved cell's latency counts from `start`, and a reservation that is
  released records no call; a claim on a cell without `reserveRoom` stops no
  one; with two splits that cross, no request is passed by a request more
  than `maxRankGap` behind it once it is first for its blocking cell.

## Design history

Earlier drafts had these parts. All were dropped:

- **Async reserves.** A capacity's check could return a promise. That
  needed a pending state per request, "one async capacity, tried last",
  and one reserve in flight per line, which admits queued requests one
  round trip at a time. Leases replace it.
- **Reservations with `commit` and `cancel`.** Needed only so that a later,
  async, check could undo an earlier one. The reservations of this design
  are only for waiting requests: see "Reservations".
- **`all()` and `when()`.** Replaced by the list of capacities, and a
  `cellOf` that may return `undefined`.
- **Cell states in the admitter**, and a "denied since my last report" flag
  in each capacity. The cell now answers for itself.
- **`watch(changed)` and `want(count)`.** The admitter pushed the total
  number of waiting requests to the cell on every change.
- **`addWaiters`, `removeWaiters`, and a `CellWaiters` object.** An
  admitter registered on each cell, and the cell called back into it, both
  to signal room and to read the waiting count. That tied the two signals
  to one object, and signalled one cell at a time. See "The two signals".
- **`blockedUntil(now)`, and a timer in the admitter.** A cell could answer
  "ask again at T". See "Why the answer is a boolean" in section 1.
- **`appliesTo` on `createAdmitter` and on every capacity.** `cellOf`
  returning `undefined` does the same. Only `redisBucket` keeps the
  option, which `RedisTokenBucketStrategy` has today.
- **`Capacity.onCellsChanged(listener)`**, which threw on a second
  listener. A capacity is now made by its admitter, and gets its signal
  function as the maker's argument.
- **A single `tryTake`.** See "Why not one `tryTake`" in section 1.
- **A set of eligible lines across all cells.** A line now waits on one
  cell.
- **No reservations in the admitter.** Earlier drafts accepted that a
  request for several contended cells could be passed without a bound.
- **Other rules for when a reservation starts:** after a number of passes,
  after a time, at the first pass, and a rank gap that is checked only in a
  serve. The last one misses a request that takes room on the fast path.
- **A time limit on a reservation.** See "A reservation never ends early" in
  "Reservations".
- **A ranking policy with four hooks.** A rank is now a number.
- **A wait policy function**, `waitPolicy(context, info)`, with built-in
  `backlog`, `refuseAtOnce`, `delayedRefuse`, and `waitForever`. One
  config object covers all four.
- **`notBefore`.** It only rebuilt the delay of
  `DelayedThenBlockingRejection`.
- **A queue inside today's `Limiter`**, with refusal scopes and `groupOf`.
  The first draft.

## Open questions

1. **Leases.** How long an unused token stays before it is given back. How
   long the bucket fails open, and how it tries again. With reservations,
   and the bucket after the limit in the list, a token that no waiting
   request can use may be given back at once. Is there a reason to keep it
   longer? Whether the Redis bucket should get an option to fetch ahead (see
   "Remote capacities: leases").
2. **The Redis script.** Granting up to `n` tokens changes the script that
   running processes share. Is a rolling deploy with both scripts safe? Not
   checked yet.
3. **Dropping idle cells.** Tentative: cells are kept, and the keys of a
   capacity must be bounded (see "Cells are kept"). Open: does any
   consumer need keys without a bound? If one does, add the line count
   that the same paragraph gives. Two other ways were set aside: weak
   references to idle cells in the capacity, and a cell cache that the
   admitter owns. The second changes `Capacity`, so it must be chosen
   before the core is built, or not at all.
4. **Per-item cost.** A capacity that charges per item can't know a call's
   size when the permit is granted. It could take room for a full batch and
   give back the rest when the call binds, through an optional
   `CallPermit.bound?(itemCount)`. Wait for a consumer?
5. **Reservations: the defaults.** What `maxRankGap` and
   `maxReservedPerCell` should a `Limiter` have, and should a `Limiter` make
   reservations unless the caller turns them off? The crossing-splits
   benchmark should answer this. Should `maxReservedPerCell` be a number, or
   a share of the cell's limit?
6. **Reservations: the order of two local cells.** "Put first the cells that
   cost least to leave unused" is clear for a limit and a bucket. It is
   not clear for two concurrency limits.
