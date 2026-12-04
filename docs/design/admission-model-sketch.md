# Admission model: a sketch

Status: a sketch for discussion. Nothing here is decided. It records a
reframing of [queue-aware-admission.md](./queue-aware-admission.md), which
stays the plan of record until this sketch replaces parts of it.

## Why reframe

The current design gives each request one number (its rank) and one set of
cells. Three things do not fit that model.

1. **One number has two jobs.** The monorepo's partitions use one label for
   how soon work must start and for how much the work matters. Those two
   properties disagree. Bulk refreshes can wait, but the data matters.
   Interactive reads cannot wait, but we send more of them than the vendor
   allows, so some must be dropped.
2. **Rank arrives too late.** The admitter assigns the rank. The waiting set
   builds batches before that, so it cannot put urgent items into earlier
   batches.
3. **Capacities differ in who sees the demand.** One process sees all the
   demand on a limit that it owns. No process sees all the demand on a
   limit that processes share. The current design treats both the same.

## What an item carries

Most of what decides an item's treatment belongs to its unit of work, not
to the item. A unit of work is the set of calls that must all succeed
together: one background run, or one user request. The code that starts
the unit sets its properties once. Each item of the unit gets them from
the unit. No inner code chooses them.

DAGOR works this way: the entry service sets the business priority of a
request, and every downstream request copies it. The SRE book propagates
deadlines and criticality the same way.

Every item belongs to exactly one unit of work. An item that is not part
of a run or a request gets a unit of its own.

| On the priority | What it is | What uses it |
| --- | --- | --- |
| Tolerance | The fixed wait that this work accepts, in milliseconds. | Order, through the due time. Headroom. Lanes. |
| Importance | A level from a small shared list. | Floors and shedding. Lanes. |

| On the unit of work | What it is | What uses it |
| --- | --- | --- |
| Priority | The one priority of all the unit's items. | As above. |
| Shed key | A number that identifies the unit. | Which work to shed inside one importance level. |
| Reference time | The time from which the tolerance counts. | Order, through the due time. |
| Due time | The reference time plus the tolerance. Set once, when the unit is made. | Order. |

| On the item | What it is | What uses it |
| --- | --- | --- |
| Unit of work | A reference to the unit. | All of the above. |
| Group | Which items can share one vendor call. | Batches. |
| Weight | How heavy the item is. | Batches. |
| Identity | A key for "the same work". | Sharing. |

- **One unit has one importance level.** The pool sheds a unit whole or
  admits it whole. If two calls of one run had different levels, the
  threshold could shed one and admit the other, and the run would fail
  anyway.
- **One unit has one due time.** Every call made for a user request
  shares the user's deadline. Every call of a background run shares the
  run's due time.
- **A lone item has its own unit.** The reference time of that unit is
  the submit time, and the pool sheds it alone.
- **A part with a different priority is a different unit.** A user read
  that also writes an audit record has a part that can wait. The code
  starts a second unit for that part.
- **The due time is the rank.**

  ```
  due time = unit.referenceTime + unit.priority.tolerance
  ```

  So a unit gives all its items one due time. The item with the earliest
  due time goes first. All due times are in milliseconds on one
  clock, so different types of work compare directly. See "The clock".
  Real-time scheduling uses the same primitives: a release time and a
  relative deadline give the absolute deadline.
- **The reference time comes from the unit.** For a user request it is
  the time of the request. For periodic work it is the time of the last
  success, and the tolerance is the freshness target. For a lone item it
  is the submit time.
- **A retry belongs to the same unit.** It keeps the key, the reference
  time and the priority, with no rule of its own.
- **Shared work serves several units.** See open point 1.
- **Periodic work needs the last success time.** With the submit time,
  each firing of a schedule starts a new clock. A refresh that has failed
  for three hours then ranks the same as one that succeeded 15 minutes
  ago. The submitter must keep the last success time for each schedule,
  and use it as the reference time of each run.
- **Tolerance does not change while an item waits.** A refresh that is one
  hour late has an early due time, but its tolerance is still long. That
  is why the tolerance, not the due time, gives access to headroom.
- **Tolerance is only a number.** There are no named classes and no
  shared list of boundaries. See "Lanes".
- **A fixed external deadline needs a unit of work.** For work such as
  "sync before the 9:00 shift", the due time is given. A `UnitOfWork`
  expresses it: the reference time is the deadline minus the tolerance.
  The tolerance still decides access to headroom. No known work needs
  this today.

### The clock

The dispatcher gets its clock by injection. It does not read a global
clock. PR 17's dispatcher takes `now: () => number`, with
`performance.now()` as the default. The monorepo has a `ClockService`
(`packages/utils/src/reliability/clock-service.ts`) with a wall clock, a
monotonic clock, timers, and a fake for tests. It can move into the
scheduling package and replace the `now` option.

Which clock gives the due time is not decided. The facts:

- **Inside one process, items compare with each other all the time.**
  That comparison must be exact for small tolerances. A wall clock has a
  resolution of 1 ms and can step backward, so it is a poor fit.
- **A wall-clock time enters in one place:** the reference time of a
  `UnitOfWork`. A request time or a last success time comes from another
  process or from storage.
- **No pool compares the due times of two processes.** The shed threshold
  is an importance level and a hash, not a time. An earlier version of
  this section said that a shared pool compares due times. That was
  wrong.

A proposal: every time in the scheduling package is a monotonic time, as
in PR 17. The clock converts a wall-clock time to a monotonic time, with
an offset that it reads once. The code that makes a unit converts a
wall-clock reference time before it passes it. Then:

- A unit that is made in the process has an exact due time, for a
  tolerance of 1 ms too. A lone item's unit is such a unit.
- A unit whose reference time comes from another process has the error
  of the conversion: the difference between the clocks of the two
  processes, usually a few milliseconds. This matters only for a unit
  with a tolerance of that size.

### Lanes

Items wait in lanes. A lane is:

- a group;
- a tolerance segment; and
- an importance level.

A lane keeps apart items that a pool treats differently. A pool treats
tolerances differently only at its headroom threshold. So the boundaries
of the tolerance segments are the headroom thresholds of the pools that
the group draws on.

- One pool with a threshold at 16 s gives two segments: below and above.
- Two pools with thresholds at 4 s and 60 s give three.
- A threshold can be any value. No grid of allowed values exists.
- The dispatcher gets the thresholds from the admitter when it is
  constructed. A threshold cannot change later, because the lanes would
  have to be split again.
- A lane is made when its first item arrives and dropped when it is
  empty, as in PR 17. So the cost follows the lanes that hold items.

Importance also splits lanes, because a pool gives room first to waiting
work that is under its floor. The levels are a short fixed list.

Without lanes by tolerance, an overdue long-tolerance item would be first
in its group, and a short-tolerance item behind it could not show the pool
that it qualifies for headroom.

An earlier version of this sketch had three named tolerance classes
(interactive, prompt, background), taken from the monorepo's three
partitions. Lanes at the pools' thresholds replace them.

**The term.** PR 17 has lanes already: a lane is the queue of one group,
and the lane's context is the group. This sketch keeps the term and the
code, with a finer key. So a group has several lanes, and the sketch
says "the lanes of a group" for that level. What the dispatcher passes to
the admitter for a lane is the group, with the lane's tolerance segment
and importance level.

[queue-aware-admission.md](./queue-aware-admission.md) uses "line" for a
different thing: the requests in one admitter that need the same cells.
This sketch does not use "line".

### Importance and the rest

- **Importance has few levels.** The SRE book uses four. DAGOR uses a few
  tens. Each level must mean the same thing in every process.
- **The importance comes from a table.** DAGOR keeps a small table from
  the type of action to a business priority, and gives the lowest
  business priority to an action that is not in it. The monorepo's
  `PRIORITY_BY_WORKLOAD` has the same form.
- **The unit of work is not the identity.** Identity says that two
  submissions are the same work. The unit of work says that different
  calls belong together. The thousand calls of one run have a thousand
  identities and one unit of work. See "Shed whole units of work".
- **There is no free-form class.** A label would be necessary only to
  separate two types of work that have the same tolerance and importance.
  Nothing needs that today. If a fair share for each unit is wanted
  later, the unit's key is the natural label.

## Pools

The group decides which pools a call draws on. The priority decides how
each pool treats the call.

- **A call uses room once, for all its items.** So all the items of a
  call draw on the same pools. That is what a group is: the items that
  can share a call.
- **Each capacity maps a group to a pool.** A capacity takes a function of
  the group, for example `redisBucket({ keyOf: (group) => ... })`. A
  capacity with no key has one pool. A capacity with a key, such as a
  bucket for each vendor site, has one pool for each key. When the
  function returns `undefined`, the capacity does not apply to the group.
- **The priority never selects the pool.** The partition of the older
  design is gone: an item does not select a cell in advance. The pool's
  rules decide which part of its room a call can use.
- **The admitter finds a group's pools once,** when a lane of the group
  is made, and keeps them on the lane.
- **The group carries the data that the functions read,** such as the
  site, in its arguments. See "The group and the unit of work are objects
  on the item".

The monorepo has one case where the priority selects the pool today:
AxisCare's latency-sensitive calls skip the site bucket. The history
shows that this is a workaround, not a fact about the vendor. PR #10122
added it so that the bucket could never refuse interactive work, while
stating that AxisCare counts every call for each site. PR #14782 then
put one operation back under the bucket, after 36 calls that skipped it
caused a vendor 429. With headroom in the bucket, no call needs to skip
it.

A pool reserves room in two ways.

| Reserved room | Purpose | Who can use it |
| --- | --- | --- |
| Headroom | Keeps a unit of room free, so that short-tolerance work does not wait for a long call to end. | Calls with a tolerance up to the pool's threshold. |
| Floor | Guarantees that urgent traffic cannot take all the room from work that must happen. | Work at or above an importance level. |

The floor is replaced. The ideal model needs no floor, and a guarantee
is only a candidate for the simpler scheduler. See "Problem 4: floors".
The text about floors in this section, in "Lanes" and in "What an item
carries" states the earlier model.

Today the monorepo gets both from one label. It configures
`PartitionedStrategy` with three partitions: the 60% share is headroom
for latency-sensitive work, and the two 20% shares are floors.
Burst caps (`maxBurstMultiplier`) are a rough form of headroom.

### How a pool enforces its rules

Every limit is hard: a pool never starts a call when it has no room. The
two kinds of reserved room are enforced differently.

- **Headroom is held back.** The pool keeps that room empty for
  short-tolerance work. Idle room is the accepted cost.
- **A floor is enforced by order, when room appears.** Other work can
  borrow a floor's room while its owner has no demand. When room appears,
  the pool gives it first to waiting work whose level is under its floor.
  That work can wait up to one call time. This is acceptable, because work
  that cannot wait uses headroom.

`PartitionedStrategy` lets a partition pass the global limit to reach its
share. It must, because it answers yes or no without sight of the queue,
and because its shares also serve work that cannot wait. A pool that
orders its queue and has separate headroom needs neither.

Pools still differ in who sees the queue. One process sees all the demand
on a pool that it owns. Only the pool itself sees all the demand on a
shared pool. See "Reservations across pools".

## Shedding

A pool is overloaded when work arrives faster than the pool can start it
for a sustained time. Earliest-due-first order fails in that state: late
work goes first and makes on-time work late. So the pool sheds work, and
importance decides which work.

### Shed on arrival

When a pool is overloaded, it sets a threshold. The pool refuses an item
below the threshold at once. The item does not wait and then time out.

- A refusal on arrival costs less than a wait that ends in a timeout.
- The submitter learns sooner and can act: skip this refresh cycle, or
  show an error.
- The rule is the one from the SRE book and DAGOR: refuse a level only
  when all lower levels are already refused.

DAGOR finds the threshold from a histogram of recent work by level. Each
window it admits 5% less when overloaded and 1% more when not. A pool can
do the same with the items that it sees. A shared pool can return its
threshold with each answer, so each process refuses locally.

### Shed whole units of work

Within one importance level, the pool does not shed by arrival order. It
sheds by a hash of the unit of work that the item belongs to, for example
the Temporal run.

- One run can make thousands of vendor calls. If each call is shed
  independently, almost no run completes, and each failed run can retry
  the whole activity.
- With a hash, the pool sheds all the calls of some runs and none of the
  calls of the others. The runs that are admitted complete.
- DAGOR does this with a hash of the user ID. It changes the hash each
  hour so that the same users are not always shed. We would change it at
  an interval longer than a run.

The threshold is therefore a pair: an importance level, and a hash value
within that level.

The pool cannot infer the unit, because the pool sees single calls. So
the unit has a key.

- **The code that starts the unit supplies the key.** For a background
  run it is the Temporal workflow ID. For calls made for a user request
  it is the request ID. A lone item's unit gets a random key.
- **The unit holds the key as a number,** the shed key. A string key is
  hashed to a number once, when the unit is made.
- **The pool mixes the shed key with a salt that the pool owns.** All
  processes then use the same salt, and the pool can change it. The mix
  must spread keys evenly, because a caller can pass numbers that are in
  sequence.
- **A retry keeps its key,** because it belongs to the same unit. With a
  new key for each attempt, a shed run could retry until its hash passes
  the threshold. The workflow ID stays the same across activity retries.
  The run ID and the attempt ID do not.

### Shedding and batches

One vendor call can serve several items. The threshold applies to items,
but the pool admits calls. The sketch checks each item, when it arrives at
the waiting set and before it joins a batch.

A check on the call would need one value for the call. If the call took
the value of its best item, one item above the threshold would carry 49
items below it.

The check needs the threshold of each pool that the item draws on, so the
admitter must give the dispatcher a way to ask.

## Batches

Batching trades latency for room. Each effect of joining a batch falls on
a different party.

| Effect of joining a batch | Who it affects |
| --- | --- |
| The item starts sooner than it would in a later call. | The item that joins. Always a gain. |
| The call gets larger, so it can run longer. | Every item already in the call. |
| One slow or failing item delays or fails all. | Every item in the call. |
| N items use one unit of room. | The pool. A gain, if the cost is for each call. |

So an item's own tolerance never argues against joining. The limit comes
from the least tolerant item in the call.

### The rules

1. **A group is technical only.** It says which items can share one
   vendor call: those with the same operation and the same arguments. It
   does not include tolerance or importance.
2. **Each item causes a call from its own lane.** The items of one lane
   form calls together, in due-time order. The pool sees each call with
   the lane's importance level, and with the shortest tolerance and the
   earliest due time among its items.
3. **Each call has a weight budget.** The budget bounds how long the call
   runs, and how many items one failure affects when the vendor cannot
   report partial success. With the default weight of 1, it is a limit on
   the number of items. See "Weight". How the budget is set is not
   decided: see open point 9.
4. **Spare room is filled when the call starts.** The fill comes from the
   same group: from the leader's lane, and from the group's lanes with
   the same or a longer tolerance segment. The waiting set merges those
   lanes in due-time order. An item that rides leaves its own lane, so
   its lane wants fewer calls.

   A rider never comes from a lane with a shorter tolerance segment.
   - The pool granted the call with the tolerance of the leader's lane. A
     rider with a shorter tolerance would change that after the grant.
   - Such a rider may not gain. The call was sized for a long tolerance,
     so it can be slow. The rider's own lane can get a small, fast call
     soon, because it qualifies for headroom.
   - The fill then reads only some of the group's lanes, and no rider
     can lower the call's budget.

   When the fill stops is not settled. An item that is too heavy does not
   fit, and the items behind it may fit. So the fill needs a bound on how
   far it looks. See open point 10.
5. **A call does not wait to fill.** The waiting set picks the items when
   the permit arrives. With spare room in the pool, calls go out small
   and fast. When the pool is the limit, items collect while they wait,
   and calls fill. So backpressure from the pool causes more batching,
   with no setting. This rule is not settled as written. Open point 11
   says that some short wait must stay.

### Weight

A count of items is not enough, because items differ in weight. One heavy
long-tolerance item can slow a short-tolerance call. Also, a vendor can
accept more items in one call than it processes in parallel. So the
call's time depends on the number of items and on the weight of each.

- **The operation's `weightOf(input)`** gives an item's weight. The
  default is 1. The operation estimates it from the input, for example
  the number of records or the days in a date range.
- **A call has a weight:**

  ```
  call weight = heaviest item + (sum of the other items ÷ parallelism)
  ```

  This is the worst case for a vendor that processes `parallelism` items
  at a time: the heaviest item starts last, after the others. A call with
  one item weighs exactly that item's weight.
- **The call weight must stay within the call's budget.** The rule is
  the same for every item in the call. A rider has no separate rule.
- **An item that alone exceeds the budget goes alone.** No special
  weight marks an item that must not share a call: the item has its
  natural weight, and the budget decides.
- **The budget and the weights use one unit.** Expected time alone, in
  milliseconds, is the most useful unit: the budget can then come from
  the tolerance. A count of records is easier to estimate and works if
  the call time is in proportion to it.

Two settings belong to the group's operation, because they are facts
about the vendor operation. See "The group and the unit of work are
objects on the item".

| Setting | Meaning | Default |
| --- | --- | --- |
| `parallelism` | How many items of one call the vendor processes at a time. | 1: in sequence. This gives the smallest batches, so a wrong default costs room, not latency. |
| `maxBatchSize` | The most items that the vendor accepts in one call. A technical limit, apart from weight. | As in PR 17. |

A person sets `parallelism`. To make that possible, the package publishes
four values for each call: the item count, the weight sum, the heaviest
weight, and the call time. The values separate the two unknowns, `weightOf`
and `parallelism`, only in this order:

1. Calls with one item check `weightOf`. Their time does not depend on
   `parallelism`, so it should be in proportion to the weight.
2. Calls with several items then give `parallelism`: whether the time
   follows the sum or the heaviest item.

A poor fit on calls with several items alone can come from either
unknown. Calls with one item are common when the pool has spare room,
because calls then go out small.

Later options, not in the sketch:

- Learn the parallelism, or the whole relation of call time to weight,
  from those values.
- A limit on how far riders can raise the call weight, as a fraction of
  the budget, if riders slow short-tolerance calls too much.
- A limit on the item count of a call, apart from weight, to bound
  how many items one failure affects.
- After a failed batch is split and retried, mark the item that failed
  alone, and send it alone from then on.
- A vendor limit on the total size of a call, apart from the item count.
  Example: at most 500 records in one call, where one item can hold many
  records. Two optional settings on the operation would state it:
  `unitsOf(input)` gives the size of an item in the vendor's unit, and
  `maxBatchUnits` is the most units that the vendor accepts in one call.
  The check is on the plain sum of the units. This measure is apart from
  `weightOf`, because a weight estimates time and the vendor's limit is
  in records or bytes. An item that alone exceeds `maxBatchUnits` cannot
  go alone, because the vendor rejects the call. `submit` must refuse
  it, or the caller must split it first.

### Pools where the cost is for each item

If every pool that a call draws on charges for each item, a batch saves
no room and only couples its items. Such items must not share a call.
Their operation has `maxBatchSize: 1`. The same setting serves a vendor
operation that accepts one item for each call.

If a call draws on one pool that charges for each call and one that
charges for each item, a batch still saves room in the first. It then
needs several units from the second in one request. That case has the
starvation problems of large requests, and the sketch does not take it
on: such items do not share calls.

### The group and the unit of work are objects on the item

```ts
// A vendor operation. One call of it takes one or more items.
class Operation<Args, Input, Result> {
  // How many items of one call the vendor processes at a time. Default 1.
  readonly parallelism: number;
  // The most items that the vendor accepts in one call. Default 20, the
  // `DEFAULT_MAX_BATCH_SIZE` of PR 17.
  readonly maxBatchSize: number;

  constructor(options: {
    // Runs one call. As in PR 17, it resolves with one result or Error
    // for each item, in order.
    invoke: (
      args: Args,
      items: readonly Item<Input, Result>[],
    ) => Promise<readonly (Result | Error)[]>;
    parallelism?: number;
    maxBatchSize?: number;
    weightOf?: (input: Input) => number;
    // Gives the string that identifies the arguments. Optional when the
    // arguments are JSON: the default is their canonical string. Required
    // by the type when they are not, for example when they hold a
    // database transaction.
    argsKeyOf?: (args: Args) => string;
  });

  // The only way to make a group.
  with(args: Args): BoundOperation<Args, Input, Result>;
}

// The group of an item: an operation, with the arguments that all the
// items of one call share.
class BoundOperation<Args, Input, Result> {
  readonly operation: Operation<Args, Input, Result>;
  readonly args: Args;
  readonly argsKey: string; // computed once, by `with`
}

const getVisits = new Operation({
  invoke: (args: { site: string; date: string }, items) =>
    fetchVisits(args.site, args.date, items.map((item) => item.input)),
  parallelism: 5,
  maxBatchSize: 50,
});

// The submitter names the group. The input is the part for one item.
dispatcher.submit(getVisits.with({ site, date }), visitId);

class Priority {
  readonly tolerance: number; // milliseconds
  readonly importance: Importance;

  constructor(options: { tolerance: number; importance: Importance });
}

class UnitOfWork {
  readonly shedKey: number;
  readonly priority: Priority;
  readonly referenceTime: number;
  // Set in the constructor: referenceTime + priority.tolerance.
  readonly dueTime: number;

  constructor(key: string | number, priority: Priority, referenceTime: number);
}

class Item<Input, Result> {
  readonly input: Input;
  readonly group: BoundOperation<Args, Input, Result>;
  readonly unitOfWork: UnitOfWork;
  // Also: weight, identity.
}
```

A submission names its unit, or leaves it to the dispatcher:

```ts
const dispatcher = createDispatcher({
  // Called for a submission that has no unit of work.
  makeUnitOfWork: (group, input) =>
    unitOfWorkContext.getStore() ?? loneUnit(group, input),
  // ...
});

// When a request or a run starts:
unitOfWorkContext.enterWith(
  new UnitOfWork(requestId, priority, referenceTime ?? dispatcher.clock.now()),
);

// Inside the request:
dispatcher.submit(getVisits.with({ site, date }), visitId);

// Rare: a part of the work that has a different priority.
dispatcher.submit(writeAudit.with(), record, { unitOfWork: auditUnit });
```

- **A group is an operation and its arguments.** Items are not tagged
  with an arbitrary group. What unites the items of a group is that they
  invoke the same operation with the same arguments for the whole call.
  The monorepo's data loaders have the same split: a slice key for the
  arguments that a batch shares, and a key for each item.
- **The settings are on the operation.** `parallelism` and `maxBatchSize`
  are facts about the vendor operation. The code makes each operation
  once. A group has no settings of its own, so two groups cannot hold
  settings that conflict.
- **`with` is the only way to make a group.** Two groups with the same
  operation and equal arguments are equal values. Making the same group
  twice is harmless.
- **The arguments can be any value.** `with` computes their key once.
  The waiting set finds the lanes of a group by the operation's identity
  and that key. An operation with no arguments has one group.
- **The operation says how to make the key,** with `argsKeyOf`. For JSON
  arguments the default is their canonical string. The monorepo needs
  more: a loader's slice key can include a database transaction, and it
  uses `getIdForTrx(trx)` for that part.
- **Two groups with the same key can hold different argument objects,**
  for example two actor objects with the same ID. A call gets the
  arguments of one of its items' groups. The monorepo's loaders work this
  way today. So `argsKeyOf` must cover every part that `invoke` reads.
- **A key from `argsKeyOf` can be local to the process.** That is safe,
  because a shared pool never reads it. A capacity maps the group to a
  pool by the arguments themselves.
- **Capacity functions read typed data:** `keyOf: (group) =>
  group.args.site`.
- **The operation owns the function that runs a call.** `invoke` gets
  the arguments of the group and the items. So the split between what a
  call shares and what each item adds is in the function's signature.
- **The submitter names the group.** `submit` takes a bound operation and
  one item's input. No `groupOf` option derives the group from the input.
- **One dispatcher serves many operations.** The types of the input and
  the result belong to the operation, not to the dispatcher. PR 17's
  `Dispatcher<Input, Result, Context>` loses its three type parameters,
  and `submit` takes them from the bound operation.
- **What else moves to the operation is not decided.** `weightOf` is
  there, because it reads one operation's input. The identity for
  sharing is likely the same. The batch schedule may be for each
  operation too: see open point 11.
- **The item holds its group.** The group stays reachable after the item
  starts, for `invoke`, for the published values, and for a sharing
  layer. The field costs 8 bytes for each item. Measured on Node 22: an
  object with six fields takes 88 bytes, and 96 bytes with one more
  reference.
- **The item holds its unit of work.** One reference gives the item its
  priority, its shed key and its due time. The item has no priority and
  no due time of its own.
- **A unit of work is required.** No item has only a priority. So no code
  tests which kind of object an item holds, and the pool always has a
  shed key.
- **`makeUnitOfWork` supplies the unit for a submission that names
  none.** The usual form reads the unit of the current request or run
  from `AsyncLocalStorage`. Then inner code does not choose a priority.
- **A lone item gets a new unit,** with a random key and the submit time
  as its reference time. `makeUnitOfWork` gets the group and the input,
  so it can choose the priority from it.
- **Each argument of the `UnitOfWork` constructor is required.**
- **The key is a value, not the object.** The shed decision must be the
  same in every process that makes calls for the unit, and after a retry
  that makes a new object. An object's identity gives neither.
- **The dispatcher exposes its clock.** The code that makes a unit needs
  the same clock for the reference time. A reference time from the wall
  clock, such as a last success time, must be converted first. See "The
  clock".
- **`submittedAt` may go.** A lone item's submit time is its unit's
  reference time. For an item of a larger unit, the submit time is
  needed only to measure how long the item waited. Whether to keep it
  depends on the design of timeouts.
- **Lanes do not compare these objects by reference.** They use the
  tolerance and the importance level, which are values.
- **Inner code can use a different unit, but this must be rare and
  visible.** The usual case is a part of the work that can wait.
- **The weight and the identity stay on each item,** because they differ
  for each item.

#### How groups compare

Groups compare by reference in PR 17: the group is a `Map` key. Here a
group compares by its operation's identity and the key of its
arguments. No table of groups exists, and a group object lives as
long as the items that hold it.

The TC39 composites proposal would let the arguments be a composite value
that `Map` compares by its parts. The default key then goes away, and
the call sites do not change.

This replaces the `keyOf(context)` that PR 17's plan and
[queue-aware-admission.md](./queue-aware-admission.md) list. That
function existed so that a context could be an object that holds a
priority. Now the item's unit of work gives the priority.

An earlier version of this sketch had one `Group` class that held the key
and the settings. Two instances with the same key could then hold
different settings.

#### The operation name

`GroupAwareLimit` continues to derive the operation name itself. Not
every item needs one. The operation object is a natural source for it:
the limit can keep one baseline for each operation.

One point to settle when the limit is rebuilt: a call's time depends on
its weight, so one operation name covers calls of different sizes. The
baseline of `GroupAwareLimit` may need the call weight as well as the
name.

## The seam between the dispatcher and the admitter

The rank of an item is the due time of its unit of work. No `rankOf`
option exists.

The waiting set can then put the most urgent items of a lane into the
earliest batch. The dispatcher tells the admitter what each lane wants,
with ranks:

```ts
type Admitter<Context> = {
  tryAcquire(context: Context, rank?: number): CallPermit | undefined;
  acquire(
    context: Context,
    signal?: AbortSignal,
    rank?: number,
  ): Promise<AdmissionResult>;
  open(
    context: Context,
    handleAnswered: () => void,
  ): {
    // Replaces the lane's whole list of wanted calls.
    setWanted(ranks: readonly number[]): void;
    takeAnswers(report: (answer: AdmissionResult) => void): void;
  };
};
```

A call takes the due time of its most urgent item. The dispatcher can
open one handle for each lane. The lane's importance level then belongs
to the handle. The sketch does not yet show that, and the form of this
seam is not decided.

The code above also does not show these points from other sections:

- **What `Context` is.** The dispatcher passes the group for a lane,
  with the lane's tolerance segment and importance level. See "Lanes".
- **The headroom thresholds.** The dispatcher gets them from the
  admitter when it is constructed. See "Lanes".
- **The shed threshold.** The dispatcher asks the admitter for the
  threshold of each pool that an item draws on. See "Shedding and
  batches".
- **The alternative to `setWanted`.** See open point 10.

## Reservations across pools

A call that needs room in two pools still has the problem of the current
design: it can hold room in one pool while it waits for the other. The
reframing changes the options.

- **In an owned pool, a claim is enough.** A claim sets no room aside. It
  blocks only the requests behind its owner. A more urgent request can
  still take the room. Kubernetes `nominatedNodeName` works this way.
- **In a shared pool, the pool holds the reservation,** because
  only the pool sees all processes. A more urgent request can take a
  reservation from a less urgent one.

The rules for "blocking cell" and list order in the current design are not
settled. A simulation of shared buckets and vendor 429s found that no
reservation rule is best in all cases, and that a more urgent request
taking a reservation made no measurable difference. One decision came out
of it: which waiting requests may fetch a token from a shared bucket.

## Relation to prior art

| Piece | Closest precedent |
| --- | --- |
| Importance, set once and carried with the work | SRE criticality; DAGOR business priority |
| Threshold shedding on arrival | SRE book chapter 21; DAGOR |
| Consistent shedding by hash | DAGOR user priority |
| Floor | dmClock reservation; `PartitionedStrategy` share |
| Headroom | Trunk reservation (guard channels) |
| Due time for order, a separate value for what to drop | Real-time scheduling under overload |
| Shares with borrowing, by one label | Kubernetes API Priority and Fairness; `PartitionedStrategy` |

This table is older than the exploration below. "Problem 4: floors"
records more of what these sources do with floors and shares, and says
why the ideal model needs no floor.

The SRE book has one axis: its lowest level is work that can wait. That is
sufficient when shed work can retry later against capacity that recovers.
A vendor limit does not grow, so sustained overload is a normal state for
us, and we need the second axis.

No source that we read keys headroom by tolerance and floors by importance
in one pool, or does so on the client side of a vendor limit.

## The largest problems, and what the literature does

This section records an exploration. It decides nothing. The sections
above still state the sketch as it was before the exploration.

### What holds in the simple case

One pool, with enough room over time:

- The pool starts the work with the earliest due time first.
- Headroom keeps room free for short-tolerance work. It protects that
  work only up to its size.
- When room is short for a sustained time, the pool sheds the least
  important work first.

So tolerance answers "who goes first when there is room?", and importance
answers "what is dropped when there is not?". The problems below start
where this stops.

### Problem 1: an overdue backlog

After a vendor outage, much work is past its due time. Earliest-due-first
order then runs the oldest work first. New work waits behind it and
becomes late too, so the pool stays late long after the outage ends. Work
with a long tolerance that is far overdue also sorts ahead of new
short-tolerance work, once headroom is full.

The sketch says only that this order "fails in that state". It does not
say what the pool does with late work.

What the literature does:

- **Services do not run the oldest work first under a standing queue.**
  Amazon moves old work to a separate backlog queue and works through it
  "only after we're caught up on the live queue". Facebook serves the
  newest request first once a queue forms.
- **Real-time databases bound the set that runs in due-time order.**
  Adaptive Earliest Deadline (Haritsa, Livny, Carey) keeps that set as
  large as it can finish on time, and finds the size by feedback. Work
  outside the set runs behind it.
- **Late work gets one of three treatments.** Drop it (D3, PDQ, CoDel,
  and every firm-deadline scheduler). Demote it behind on-time work
  (Constant Bandwidth Server, Amazon's backlog queue). Promote it, with a
  bound (Linux `mq-deadline`). Promotion without a bound is the risky
  one after an outage.
- **Recovery is a question of rate.** A backlog drains at the capacity
  minus the load of new work. Amazon states that an hour of outage needs
  double capacity for an hour to recover in an hour. A vendor limit gives
  us no extra capacity, so catch-up takes room from new work or takes
  a long time.

### Problem 2: lateness means different things

The priority has a tolerance and an importance. It does not say what
lateness does to the work. Three cases exist:

- A user request: the value goes to zero. Drop it.
- A periodic refresh: one late run replaces all the runs that it missed,
  and the need grows with staleness.
- A write that must happen: keep it, however late.

What the literature does:

- **Each type of work states an expiry.** Services check the deadline
  again when the work leaves the queue, and drop what expired.
- **Periodic schedulers merge missed runs into one.** Kubernetes CronJob,
  Temporal schedules (`Skip`), Airflow (`catchup=False`) and Quartz
  (`FIRE_ONCE_NOW`) all do this by default. None drops a refresh because
  it is late.
- **Staleness is measured against the period.** Work on age of
  information (Kadota and others) finds that "most stale first" is best
  only when all streams have equal weight and equal chance of success.
  An item that will probably fail again should not hold the head.
- **Real-time theory keeps one pending instance for each stream** and
  takes urgency from the history of misses (skip-over, (m,k)-firm).

### Problem 3: importance against due time

Which is kept, and which runs first: important work that is far overdue,
or less important work that can still be on time? The two questions can
have different answers.

What the literature does:

- **One score that mixes the two is not supported.** Haritsa, Livny and
  Carey cite their earlier study: among fixed mixes of value and
  deadline, one of the two extremes "almost always provided the best
  performance". Deadline order wins at normal load, even when measured by
  value, because it misses almost nothing. Value order wins under
  overload.
- **A switch by load beats both.** Their Hierarchical Earliest Deadline
  puts work in buckets by value, with strict order between buckets.
  Inside a bucket it runs deadline order over a bounded set, and the
  most valuable work fills that set first.
- **The deadline decides order and the value decides shedding.** This is
  the common result of real-time scheduling under overload (Locke;
  Buttazzo, Spuri, Sensini). Google's SRE book says the same for
  services: criticality is separate from the latency requirement. No
  system that we found sheds by earliest deadline.
- **Services disagree on strict order against shares.** Some always
  run the important class first. Netflix gives each class a guaranteed
  share.

Hierarchical Earliest Deadline conflicts with the sketch in one place. It
puts importance above due time at all times, not only under overload.

### Problem 4: floors

The earlier sections give a pool a floor: room that is guaranteed to
work at an importance level. Those sections did not state what the
floor is a share of, or who uses it. The ideal model needs no floor, so
these gaps are closed without an answer. See "Limits of the frame" in
"A frame: value as a function of start time".

A guarantee stays a candidate for the simpler scheduler. See "Which work
runs first". What the literature does with a guarantee:

- **A floor is a rate with time tags** (mClock, HFSC), not a count of
  slots.
- **A class gets no credit for the time it was idle** (mClock, Constant
  Bandwidth Server, Kubernetes API Priority and Fairness).
- **Lending is bounded** (API Priority and Fairness, YARN).
- **Shedding stays above the floors.** API Priority and Fairness and
  YARN take work away only from a class that is above its guaranteed
  share. So a floor limits shedding. Shedding does not remove a floor.

### Problem 5: how to detect overload, and when to check

These are open points 4 and 12. The sketch has no test for "overloaded",
and it checks an item once, on arrival.

What the literature does:

- **CoDel** measures the time that each item spent in the queue. It acts
  when the smallest such time in a window stays above a target for the
  whole window. A burst that drains gives a minimum of zero, so it is
  ignored. The measure does not depend on the order of the queue, so
  each queue can run its own copy. The numbers (5 ms in 100 ms) come
  from TCP round-trip times and do not transfer. CoDel acts when work
  leaves the queue, not when it arrives.
- **CoDel's RFC rejects a controller on arrival rate minus departure
  rate.** That signal is zero for senders that slow down when the queue
  slows down.
- **DAGOR** uses the average queuing time: above 20 ms in a window of
  1 second or 2,000 requests.
- **Amazon** watches the age of the work when it leaves the queue.
- **Adaptive Earliest Deadline** uses no fixed number. It grows the
  on-time set by 5% each cycle until about 5% of that set misses. The
  cost: it finds the limit by missing deadlines.
- **Periodic work:** watch the trend of the overdue count for each
  importance level. A falling count means catch-up, not overload.

None of these separates overload from catch-up after an outage, except
the last. CoDel sheds for as long as the backlog lasts.

### A goal: rank refreshes by weighted staleness

A cache refresh or a data sync is the periodic work that uses most of a
vendor limit. The work on age of information gives a model for it. One
goal for the scheduler is to be able to rank work in this way.

The model (Kadota and others). Each item of data has three values:

- A weight: how much its freshness matters.
- An age: the time since the last successful refresh.
- A probability that a refresh attempt succeeds.

The rule that performs near the optimum: refresh the item with the
highest `probability × weight × age × (age + 2)`. Most-stale-first is
optimal only when all items have equal weight and equal probability.

What the sketch has, and what it lacks:

- **The age is present.** A refresh that uses the last success as its
  reference time has a due time of last success plus tolerance. Order by
  due time is then order by age minus tolerance.
- **The shape differs.** The rule uses the square of the age, so a large
  enough age beats any weight. Order by due time is linear in the age and
  has no weight.
- **A weight needs a number.** Importance levels can order classes of
  work. They cannot say that one item's freshness matters three times as
  much as another's. One option: levels decide shedding, and a weight
  inside a level adjusts the order.
- **The rule ranks refreshes only.** The scheduler must also rank them
  against work with a real deadline, such as a user request. Neither
  this model nor order by due time alone does that.

Two cautions about the probability:

- In the paper it is the chance that the attempt succeeds, not the
  chance that the data changed. For us the first is the chance that the
  vendor call fails again.
- The chance that the data changed is a different model, from the work on
  web crawlers (Cho and Garcia-Molina; Azar and others). Its results
  differ and depend on the measure. If the measure is "the copy is
  current or not", the best policy gives no refreshes to items that
  change faster than we can follow. If the measure is how long the copy
  has been wrong, no item gets zero. That work also weights an item by
  how often it is read.

Both values can be learned from history, which needs an identity for the
item of data across refreshes. The sketch has no such identity. The key
of a Sharer can be that identity: a Sharer keyed by the item of data
merges the pending refreshes of the item and can hold its last success.

An expiry models value that falls. The value of a refresh rises while it
waits, so an expiry does not cover it. Under sustained overload, a
refresh of a low level that has waited long enough should run before
work of a higher level. Levels alone cannot say when. Options:

- **A number for importance.** It solves this directly, if callers can
  set it. We doubt that they can.
- **A number that is derived, not stated:** the staleness in units of
  the tolerance. It compares across items with no agreement between
  callers. A refresh could rise one level for each so many tolerances
  of staleness, up to a cap, and never into headroom. This is promotion
  with a bound, as in `mq-deadline`.
- **A guaranteed share for each level.** It gives low levels a rate and
  needs no crossing between levels.

The options behave differently when the average load is above the
capacity. With strict levels, the lowest level gets nothing. With order
by weighted staleness, all refreshes slow down together, in proportion,
so every period becomes longer. The second is the outcome that an
operator would choose by hand.

### A frame: value as a function of start time

The fields of a priority are proxies for one function: the value that a
unit of work gives, as a function of the time it starts. The goal of the
scheduler is the largest total value of work that it serves. Jensen,
Locke and Tokuda proposed this model in 1985 as the time-value function.
We have not read that source.

| Field | Part of the function |
| --- | --- |
| Importance | The height |
| Due time | The point where the fall becomes steep |
| Tolerance | The time scale of the fall before the due time |
| Expiry | The point where the value reaches zero |

The proxies stay as the interface, because callers cannot state or agree
on functions. The function is the model that the proxies must agree
with.

**Value and loss are one model.** The loss at a time is the first value
minus the value at that time. The cost rate is the slope of the loss.
The largest total value and the smallest total loss are the same goal.

- The loss of a unit never decreases as the unit waits.
- **Work with a bounded loss.** A request can lose no more than its
  value. The scheduler drops the unit when the loss reaches that bound.
  Value 0 means "nothing more to lose: drop".
- **Work with an unbounded loss.** A refresh loses more for each moment
  that its data stays stale. The scheduler never drops the need. Value 0
  means "no loss yet", and the unit stays.
- So a later start is never better, for either kind. A scheduler gets no
  gain when it runs a refresh as late as possible. What rises for a
  refresh is the cost rate, not the value.

The literature agrees with this form. All of these findings come from a
first-pass reading:

- A time-value function is a reward at completion, and by convention it
  does not rise after its critical time. Most algorithms accept only
  step or non-increasing shapes (Ravindran, Jensen and others). A
  function also has a termination time, at which the scheduler aborts
  the work. One algorithm, GUS, accepts any shape. It ranks by utility
  divided by remaining time, so it would run rising work late.
- Rising urgency is modelled as a cost of delay. The system pays a cost
  while the work waits, and the goal is the smallest total cost. A late
  start can never reduce it.

**The frame separates two tests.**

- **Keep** asks whether the value of the unit at its expected start is
  worth the room.
- **Run first** asks how much value is lost by waiting, for each unit of
  room. That is the slope, not the height.

A rule by cost rate alone is not enough, because it ignores what a start
costs. The cost rules of the literature assume that every job is served
in the end, so only the order matters. A request can expire, and expired
work uses no room. The order then changes how much room is used.

An example. Job A is worth 1000 now and 800 at the next free start. Job
B is worth 200 now and 0 at the next free start. Both lose 200, so a
rule by cost rate is indifferent. Both orders also give 1000 from the
two jobs. But "A first" uses one start, because B expires, and "B first"
uses two. Room is scarce, so the spare start has value, and "A first" is
better.

So the ideal model keeps a unit only if its value at its expected start
is worth the room, and it orders the kept work by cost rate. This is the
result "the deadline decides the order and the value decides shedding",
from another direction. "The price of room" states what "worth the room"
means.

Limits of the frame:

- A flat function gives no urgency. A write that must happen needs a
  cost of delay, or it waits behind all work that has a slope.
- A refresh has no fixed function. Its function counts from the last
  success of its item of data, so it depends on the state of that item.
- The ideal model needs no floor. Headroom is inside the model: see
  "The price of room".
  - Kept work cannot starve. The loss of a refresh grows with its
    staleness, and faster with each moment. At some delay its loss for
    each unit of room is above that of any request, and it runs.
  - The condition: every kept unit has a loss that grows. See the first
    limit.
  - Shedding cannot empty a protected level. Shedding is expiry, and
    kept work has no expiry.
  - A floor on top of the sum can only lower the total value.
  - A floor still protects against what the model assumes away: inputs
    that are wrong, a simpler scheduler that can starve work, and
    unfair shares between tenants (open point 15).
- The exact problem has no practical online solution, so the scheduler
  uses rules that approximate it.

#### The plan: an ideal model, then a simpler scheduler

The model in this section is an ideal model. We do not plan to implement
it as stated. The plan has three parts:

1. Refine the ideal model here until it says what the scheduler should
   do in each case.
2. Design a simpler scheduler that we can implement, and document it in
   this sketch too.
3. Measure the simpler scheduler against the ideal model, for example in
   a simulation.

So the ideal model can use amounts that a caller could never set, such
as a number for each importance level. Its purpose is to be the
reference.

#### The fields of a unit

This is a proposal under discussion. It approximates the function with
values that a caller can set. Each unit of work has:

- **A reference time and a tolerance.** They give the due time. The
  tolerance stays available for headroom and possibly for batches.
- **An importance level.** A level is a class, not a number. A central
  map from operation to level keeps the levels in order, as in DAGOR.
  The number of levels is open: perhaps 8, perhaps 10 to 20.
- **An end point: a level at a time.** Two presets cover the common
  cases, and a unit has exactly one of them.
  - "Expires at": the unit reaches the lowest level at that time. This
    is a request.
  - "Critical at": the unit reaches the highest level at that time. This
    is a refresh.

One way to model a refresh with these fields: queue the next refresh
when the last one succeeds. That success is its reference time. It
starts at the lowest level and rises. The period is then the time from
the reference time to the end point.

How the function moves between these points:

- **The first form of the proposal used steps.** The level is constant
  until the due time. After the due time it moves one level at a time,
  at an even rate, and it reaches the end level at the end time. The
  first step is at the due time.
- **The ideal model uses straight lines and amounts.** See "The two
  shapes of the ideal model, as formulas". Whether the simpler scheduler
  uses steps is open.

Two faults of the first form led to the lines:

- **"Constant until the due time" is wrong where a person waits.** It
  says that on-time work loses nothing by waiting. A rule that follows
  it starts on-time work only when the work is almost late. But the
  tolerance is a limit, not a target. So the loss of a request starts at
  zero at the reference time and rises linearly to the due time, then
  more steeply.
  - The cost of waiting before the due time is then the loss at the due
    time divided by the tolerance. A request with a short tolerance has
    a high cost and goes early. A batch job with a long tolerance has a
    low cost and can wait, with no second rule.
  - The loss is then convex up to the expiry, which is what the
    generalized cμ rule assumes.
  - It needs the loss at the due time. One option with no new parameter:
    spread the first step of the level over the time from the reference
    time to the due time.
- **"Constant after the end point" gives no reason to run a late
  refresh.** The loss of a refresh must keep its slope after the
  critical time.

#### The two shapes of the ideal model, as formulas

This states the ideal model in one frame: the value of a unit as a
function of its start time. `t` is the time since the reference time.
Importance is an amount here, which only the ideal model needs.

A request, with importance `I`, due time `D`, expiry `E` and an early
loss `f`. `f` is the fraction of `I` that the request loses if it waits
until `D`, with `0 ≤ f < D ÷ E`:

| Range of `t` | Value |
| --- | --- |
| 0 to `D` | `I × (1 − f × t ÷ D)` |
| `D` to `E` | `I × (1 − f) × (E − t) ÷ (E − D)` |
| after `E` | 0. Drop the unit. |

A refresh, with a due time `D`, and a harm `K` that it reaches at the
time `C` ("critical at"), with `D < C`:

| Range of `t` | Value |
| --- | --- |
| 0 to `D` | 0 |
| after `D` | `−K × ((t − D) ÷ (C − D))²` |

Notes:

- The value of a refresh is zero or negative, and it falls with no
  bound. Zero means "no harm yet". A negative value is the harm that the
  stale data has done. The same formulas with a plus sign give the loss.
- **Before `D`, a refresh gains nothing.** `D` is the earliest useful
  start. A refresh does not run before it only because room is idle.
- **The square comes from the frame of Kadota.** In that frame, stale
  data costs an amount for each moment, in proportion to its age. The
  harm up to a time is the sum of that cost, so it grows with the square
  of the age. The age counts from `D`, because no newer data exists
  before `D`. The chance that a refresh fails is not in the function.
- `C` is not a point where the shape changes. It only sets the scale:
  at `C` the harm is `K`. At half of the time from `D` to `C`, the harm
  is a quarter of `K`.
- An earlier form used two straight lines with a hinge between `D` and
  `C`. The curve replaces it and needs two values less.
- `K` is an amount, as `I` is. So a request and a refresh compare with
  no conversion: at `C`, the refresh has done as much harm as the loss
  of one request of importance `K`. An earlier candidate gave the same
  link in another form: a refresh at level `L` loses the value of one
  unit of level `L` for each tolerance that it waits.
- **`f` is a fraction.** `f = 0.1` means "a start at the due time is
  worth 90% of a start at once".
- **The upper bound of `f` keeps the second line at least as steep as
  the first.** At `f = D ÷ E` the value of a request is one straight
  line from `I` to 0 at `E`, and the due time means nothing. A value
  above the bound is clamped to the bound.
- **A caller can give the rate ratio `r` in place of `f`.** `r` is the
  rate of loss before the due time, divided by the rate after it, with
  `0 ≤ r ≤ 1`. Then `f = r × D ÷ (E − D + r × D)`. Every `r` in that
  range gives an `f` within the bound, for every `D` and `E`. The
  default is `r = 0.2`: before the due time, a request loses value at
  20% of the rate after it. When `D = E` no rate exists after the due
  time, and the caller gives `f`.
- **`I` and `K` are common factors.** They scale the function and do not
  change its shape. So the order of two requests with equal `I` does not
  depend on `I`. See "Which work runs first".
- The cost rates of a request are constants: `I × f ÷ D`, then
  `I × (1 − f) ÷ (E − D)`. The cost rate of a refresh is zero until
  `D`, and then it grows with the age:
  `2 × K × (t − D) ÷ (C − D)²`.
- **A request and a refresh may need different ranks.** This point is
  our own, and no source was read again for it.
  - One concept covers both: the gain of a start now over the
    alternative, for each unit of room. The loss that a unit already
    has is sunk, for both kinds. The alternatives differ.
  - **A request that waits still runs later,** and it then uses the
    same room. So a delay only moves the work, and the gain of a start
    now is the cost rate times the delay. The rank is the cost rate for
    each unit of room.
  - **A refresh that waits uses less room in total,** because its start
    sets the age back to zero and the need returns. Take a price `P`
    for each refresh, a source that is refreshed every `T`, a harm
    `G(T)` and a cost rate `g(T)`. The mean cost is `(G(T) + P) ÷ T`.
    It is lowest when `T × g(T) − G(T) = P`. So the rank of a refresh
    at age `h` is `h × g(h) − G(h)`, against the price of room.
  - Here `h` is the time since the reference time, `P` is the price of
    the room of one refresh (the price of one slot for one time unit,
    times the size), and `G` and `g` count from `D`.
  - For the square shape with `D = 0`, `h × g(h) − G(h)` equals the
    harm `G(h)`. So the rule is "refresh when the harm exceeds the
    price of room", and the most harmed source goes first. That agrees
    with the Kadota rule, which ranks by the square of the age.
  - **This argument holds for `D = 0` only.** It assumes that a later
    start makes every later cycle start later. With `D = 0` the age
    counts from the last refresh, so that is true.
  - **With `D > 0`, the reference time plus `D` is a time on the
    calendar:** the source publishes on a schedule. A late refresh does
    not move the next publication, so it saves no room. Such a refresh
    is one unit of work for each publication, and it needs two parts.
    - The rank is its cost rate, as for a request.
    - A keep test: it starts only while the harm that it avoids before
      the next publication is above the price of its room. After that,
      the scheduler skips this publication and waits for the next one.
    - In a small exact model, the two parts are 1% to 3% above the best
      policy in five of six cases, with a fitted price. The cost rate
      alone, and the net rate of the `D = 0` kind, are far worse. See
      "Checks of the ideal model".
    - In the simulation the same two parts are much better than the
      other rules, but the keep test is hard to set. A second form
      needs no harm estimate: the scheduler takes each `k`-th
      publication of a source, and `k` comes from the price. See
      "Checks of the ideal model".
    - The keep test needs the time of the next publication. The fields
      do not give it yet.
  - For a straight line, `h × g(h) − G(h)` is zero. A refresh with a
    constant cost rate is never worth its room by this test. That is a
    second reason for the curve.
  - **A common scale exists: the net cost rate of a delay.** A delay of
    a refresh adds harm at the rate `g(h)`, and it makes the cycle
    longer, which saves room. The net rate is
    `(h × g(h) − G(h) − P) ÷ h`. It has the unit of a cost rate, so it
    compares with the cost rate of a request. It is negative while the
    refresh is not yet worth its room.
  - **The price in the checks comes from the load.** It is the price at
    which the room that all work wants equals the slots. At a price,
    each source wants one refresh in each best period, and a request
    wants room only while its importance is above the price of its
    room. This needs the arrival rates and the weights. A scheduler
    does not know them, so it must learn the price.
  - "Run first" in "A frame: value as a function of start time" ranks
    all work by the slope. That is wrong for a refresh.
- **Small models support the common scale.** See "Checks of the ideal
  model".
- `D` depends on the source of the data.
  - **The source publishes on a schedule.** A refresh before the next
    publication gains nothing. `D` is the time of that publication.
  - **The source changes at any time.** `D = 0` is a fair model. A pool
    with no other demand then refreshes without pause, which is
    acceptable, subject to "The price of room".
- A request has four values and a refresh has three. The default for
  `r` leaves three for each: an amount, a first time and an end time.
  The fields of the proposal give them: the level for `I` or `K`, the
  due time `D`, and `E` or `C`.
- The ideal model is a reference for measurement. It already limits the
  value to a few shapes, and any function of the start time is possible
  in principle. Values that are hard for a caller to set are acceptable
  in it.

#### Expiry becomes part of the priority

For the caller, importance stays a set of levels, not a number. Levels
alone cannot say that important work, when old enough, matters less than
newer work of a lower level. An expiry says it: after the expiry the
work is worth nothing, and before it the level holds. Callers can
roughly agree on an expiry: "after how much delay is this work worth
nothing?"

- **The expiry belongs to the unit of work,** and it counts from the
  reference time. A retry keeps it. This differs from a timeout, which
  is how long one attempt waits.
- **Work then has three states:** on time, late, and expired.
- **A write that must happen has no expiry.**
- **An instance of a refresh expires when the next one replaces it.** The
  need does not expire: the next instance carries the older reference
  time.

#### Which work runs first

This is the "run first" test. The findings from the literature come from
a first-pass reading, except where a line says "from memory".

- **The standard rule is the generalized cμ rule:** serve the work with
  the highest product of its present cost rate and its service rate. It
  is optimal only near full load. With constant cost rates it is the cμ
  rule, which is also "cost of delay divided by duration".
- **The present cost rate alone fails for deadlines.** Under the
  generalized cμ rule "the system grants priority to deadline-based jobs
  only after they have missed their deadlines", which "can be highly
  suboptimal under normal traffic" (Li, Gurushankar, Harchol-Balter,
  Scheller-Wolf, 2025). The correction looks ahead: use the cost rate at
  the present age plus an expected wait. The wait grows with the load.
  The index for work of class `i` at age `t` is `μ × E[c(t + X)]`. `c` is
  the cost rate of the class, `μ` is its service rate and `λ` is its
  arrival rate. `X` is random with a mean of `1 / (μ − λ)`. An earlier
  index (Aalto) uses a mean of `1 / μ`, which ignores the load.
- **One lookahead can miss a cliff.** This point is our own. The
  lookahead is an average over the possible waits, so it sees an expiry
  only in proportion to its chance. When a start for one job can leave a
  more valuable job with no start before its expiry, the average is too
  hopeful. The exact answer needs a plan over several jobs, which is the
  hard problem. A margin for risk is the practical form.
- **The order has two layers, and only the upper layer is open.**
  - **The lower layer orders the work inside one importance level.** The
    index with lookahead applies there, in both treatments below. Inside
    a level the quantities are numbers: the due time, the expiry, the
    early loss `f` and the size. The level sets the importance `I`, and
    `I` is a common factor of all requests of the level. So their order
    needs no amount of value.
  - One gap stays in the lower layer. A level can hold requests and
    refreshes. Their comparison needs the ratio of `I` to the harm `K`
    of a refresh. The level must set both.
  - **The upper layer decides between levels.** It has two known
    treatments, and the choice is open. It decides what the importance
    level drives.
    - Amounts: each level maps to an amount of value, and one index
      orders all work. The deadline is a steep cost, with the lookahead
      above.
    - Rates: each level of deadline work gets a target rate, with a
      counter of the service that it is owed (its debt). An arrival
      raises the debt by the target fraction, and an on-time start
      lowers it by 1. A level with a positive debt runs first. When no
      level has a debt, freshness work takes the room. This form needs
      no common scale of value between levels. It needs a person to
      set the rates, and a cap on the debt.
  - The sources for the rate form give each client one unit in each
    period, so they need no lower layer. Our levels hold many units.
  - A floor is the rate form, seen from the side of the protected work:
    a rate, with no credit for idle time, and with bounded lending. See
    "Problem 4: floors".
- **Levels against numbers.** Levels are ordinal, and a comparison of
  losses needs amounts. The rules that the theory gives use numbers.
  With levels the simpler scheduler can only approximate them.
  - In the simulations of the 2025 paper, strict classes match the best
    policy when the cost curves of the classes do not cross during a
    normal wait. They fail when the curves cross.
  - **Classes that age do not close the gap.** An accumulating priority
    queue gives each class a rate. The priority of a job is the rate of
    its class times the time that the job has waited, and the highest
    priority runs first (Stanford, Taylor and Ziedins, 2014; Fajardo and
    Drekic, 2017, for the form that can stop a running job). This is the
    usual way to add aging to classes. The 2025 paper tried it against
    its lookahead index and says: "we found that this policy never
    improved upon our policy in our experiments and was often
    significantly worse than our policy, so we chose to omit it to keep
    the graphs cleaner" (Li, Gurushankar, Harchol-Balter and
    Scheller-Wolf, "Improving Upon the generalized cμ rule: a Whittle
    approach", arXiv 2504.10622, section on experiments).
    - The evidence is weak. The paper shows no figure and no number for
      this policy, and it does not say how it chose the rates.
    - The tests use one server that can stop a running job, and cost
      curves of the paper's own choice. Our calls cannot be stopped.
    - The two accumulating-priority papers were not read. The
      description of the policy is from memory.
  - No theorem states when classes are enough.
  - Slurm and DAGOR both use strict tiers first and a finer order inside
    a tier. Slurm's inner order has an age term that rises linearly to a
    cap.
  - From memory: value divided by size is valid only when values are
    numbers on a ratio scale. Ordinal classes do not support it.
- **Inside one level,** one candidate order is: the work that loses the
  most by waiting, for each unit of room. That needs the weight of the
  call. It puts a user request that is about to lose a level before a
  refresh that stays at the same level.

#### The price of room

The ideal model gives a general definition of headroom. A pool holds
room back when the value that future work is expected to gain from an
earlier start is more than the value that present work loses from a
later start.

- **Headroom is one case of a price for room.** The price is what the
  best expected future use of the room would deliver. The same price
  serves the keep test, and it stops a refresh with a very small gain
  from taking room that a request will soon want.
- **The size is not a constant.** It depends on how often valuable work
  arrives, on what that work loses for each moment of waiting, and on
  how long a start keeps the room. It can be near zero at night.
- **The key is the cost of waiting, not the tolerance alone.** The
  section "Pools" keys headroom by a tolerance threshold. In the ideal
  model, work with a short tolerance and a low importance earns little
  headroom.
- **The kind of pool matters.** In a pool that limits calls in progress,
  room returns when a call ends. In a bucket, a token returns only with
  time. A pool that looks idle can still have few tokens, so refreshes
  that never pause cost more there.

The rule that sets the price is open. The ideal model must state it.

##### The test has two sides

A start is a choice between two losses.

- **The loss that the start avoids.** The present unit loses value for
  each moment that it is held back. For a time `τ` that is about its own
  cost rate times `τ`. If the unit expires in that time, the loss is all
  of its remaining value.
- **The loss that the start causes.** The unit holds room. Work that
  arrives in that time waits longer or is lost. This is the price.

The unit starts when the first loss is more than the second.

One more point follows, and it is our own. A unit that is held back
still runs later, and it holds the same room then. So to hold a unit
back helps only when the price will be lower later, or when the unit is
allowed to expire. A price that does not change with time gives no
reason to delay work that must run.

##### What three reviews found

Three reviews looked at this rule: admission control with trunk
reservation, bid prices in revenue management, and learned prices in
online allocation. Most classical papers were not reachable. The
reviews read later papers that restate them. Each source was read in a
first pass and not checked a second time. A line that says "inference"
has no source.

**The price is a known quantity.**

- In a system that refuses work, the best rule accepts a class when its
  reward is at least `h(n) − h(n − 1)`. `h(n)` is the long-run value of
  a state with `n` free slots. Revenue management calls the same
  difference the bid price: the value that is lost with one unit of
  capacity less.
- The price falls when free room rises. In one small model of our own
  (10 slots, half loaded with valuable work) it fell by about half for
  each extra free slot.
- Littlewood's rule gives the simplest form: price = value of the work
  that would be displaced × the chance that it is displaced.

**The price has two regimes.** This split is an inference from the
sources, and we think it is correct.

- **Work that is lost when it cannot start.** A unit that holds a slot
  for a time `s` displaces about `λ × s` arrivals. The price is linear
  in `s`.
- **Work that waits.** For one server with first-come-first-served
  order, the mean cost that a unit of length `s` causes to later
  arrivals is `λ × c × s × (v + s ÷ 2) ÷ (1 − ρ)` (Haviv and Ritov,
  through Jacobovic and Mandjes). `λ` is the arrival rate, `c` is the
  cost of waiting for each moment, `v` is the work that already waits,
  and `ρ` is the load. With nothing queued and a low load this is
  `λ × c × s² ÷ 2`, which was our own first estimate. So the price
  grows with the square of the call time. The full form has two more
  parts:
  - the factor `1 ÷ (1 − ρ)`, because each delayed unit delays later
    units;
  - the term in `v`, which is the larger term at high load.
- **Work that waits and then expires** after a patience `d`: the price
  is quadratic for `s` below `d` and close to linear above.
- No formula for many slots was found. The form above applies to the
  last free slot. With more free slots the price is smaller, by about
  the geometric factor above.
- **When work waits, the price also has a direct reading.** It is the
  index of the best unit that did not get room. This is the price in
  the Whittle index method. This line is from memory.

**The best-supported simple rule has two parts.**

- **A cut-off by gain for each unit of slot-time.** A fluid model with
  mean rates only gives the order of the classes and the class at the
  margin (Levi and Radovanović; Key). When the offered load is below the
  capacity, the price is zero. Alone, this rule earns at least half of
  the optimum in the worst case.
- **A small reserve of free slots that only higher classes can use.**
  This is trunk reservation: a class takes room only when more than its
  reserve is free. It is exactly optimal for one resource with equal
  exponential call times, and asymptotically optimal more widely.
  - The reserve is small. It grows with the logarithm of the ratio of
    the values, and it grows fast when the load of the valuable work
    nears the capacity. It does not grow with the number of slots at a
    fixed load for each slot.
  - A rule with no state, such as a fixed share, loses in proportion to
    `√c` for `c` slots. One reserve threshold lowers this to about
    `(log c)²` (Balseiro, Ma and Zhang).
  - The reserve is robust to errors in the arrival rates, because it
    reads the live count of free slots. A fixed quota for each class is
    not robust (Zachary and Ziedins).
  - In our own small model the value curve is flat near the best
    reserve, and the first one to three reserved slots give most of the
    gain. Too small a reserve costs more than too large a reserve when
    the load is high.
- **With many slots and short calls a reserve has little value,**
  because a slot becomes free very often (Atar). With few slots or long
  calls the reserve and the quadratic price matter.
- **If the valuable work alone is near the capacity,** no rule is close
  to the fluid bound. The answer is to start no low work.

**A bucket.** No source treats reserves by the level of a token bucket.
The nearest model is inventory rationing: a class takes stock only when
the stock is above its level, and the levels are ordered by value (Ha
1997, through a later paper). An inference for the level of a class: the
amount of valuable demand that can arrive in the time that the bucket
needs to regain the tokens, at the quantile `1 − v_class ÷ v_high`.

**A learned price.**

- The standard loop is one line:
  `price ← max(0, price + step × (room used − room target))` (Li, Sun
  and Ye; Balseiro, Lu and Mirrokni). In words: raise the price when
  valuable work waited for room, and lower it when room stayed unused.
  It needs no model of arrivals, and DAGOR's threshold moves in this
  way. For steady arrivals its total loss against the best fixed price
  grows only as `√T` over `T` steps.
- These results assume a budget that can move across time. Slots and a
  shallow bucket cannot bank room. No learned-price result was found
  for slots that return, with unknown arrivals.
- For such slots a second form exists: a price that is a fixed function
  of the present free room, exponential in the use (the "Balance" rule).
  It needs no learning and cannot lag.
- A queue is a valid price, but only when the system holds a backlog in
  proportion to the price (Huang and Neely). That backlog is delay, and
  delay destroys value in our model. A counter gives the same price
  with no work that waits.
- One slow loop does not follow a cycle of day and night. A price from
  the day before did badly on real data in one paper. The supported
  pattern is a target for each time of day from history, with a fast
  loop as a correction.
- Do not solve again for a pure price often and then trust it. In the
  revenue literature that gives no gain in order and can be worse. The
  rule must read the state directly.

**What we take from this for the ideal model.** None of this is decided.

- State the price as the loss that a start causes, in the two regimes
  above, with the factor for load and the term for queued work.
- Compute what can be computed: we see the queue, so the order of
  waiting work by gain for each unit of room needs no feedback. Learn
  only the part that depends on work that has not arrived. This is an
  inference from DAGOR, which reads its level from a histogram.
- The simple scheduler to measure against the ideal is then a reserve
  for each class on the live free count, and levels by tokens for a
  bucket. A feedback loop can tune the reserves.
- A short view of the valuable work that comes next has a high value
  (Bray). Scheduled work is known ahead, so the scheduler has such a
  view for part of its load.

**Gaps.**

- No source covers our exact case: one kind of work that pays for each
  moment of waiting, a second kind with a gain that rises with age, and
  calls that cannot be stopped.
- The literature treats refused work as lost at a fixed value, so it
  does not state the first side of the test.
- No source gives the size of the loss for a fixed reserve under a daily
  cycle.
- Feedback has failure modes to design against:
  - oscillation when a second step comes before the first shows;
  - a limit that stays low with no probe;
  - starvation of low classes under one threshold;
  - retries that add load while the loop sheds.

#### Shedding becomes early notice of expiry

The future work is unknown. So a scheduler that maximizes value never
drops work that still has value. It drops work only at its expiry, or
when the queue cannot hold it. Shedding then has one remaining purpose:
to refuse now the work that will not start before it expires, so that
the submitter can act sooner.

- **This gives a test with no fixed number:** the expected wait of the
  work against its expiry. It is a candidate for open point 4.
- **The window follows the work.** Work that expires in 2 seconds is
  refused within seconds. Work that expires in 48 hours can wait for the
  night. Traffic is high by day and low at night, so a backlog that
  builds by day and drains overnight is normal, not overload.
- **The queue must last that long.** Work that waits for hours cannot
  live in the memory of a server process. So long-tolerance work needs a
  durable queue, for example in Redis, while latency-sensitive work
  stays in the process. Both draw on the same pools. See open point 13.
- **Overload is then a backlog that does not drain over a full daily
  cycle.**

The expected wait is an estimate, and it can be wrong in both
directions. Later work with an earlier due time goes ahead. Work ahead
can be cancelled or can expire. The rate at which the pool starts work
changes, and it changes most over the long waits. So the test needs a
rule for how careful to be, and the rule trades three things:

- the size of the queue;
- the value of the work that runs in the end;
- how soon a submitter learns of a refusal.

The value of early notice is not understood yet. It depends on what the
submitter can do with a refusal, so it depends on the retry design (open
point 2). Two observations that can help:

- Early notice matters most for work with a short expiry, where the
  estimate is also best. For work with a long expiry the submitter can
  often do nothing sooner, so the pool can let that work wait and expire.
- The wait that similar work had a moment ago is a measured estimate. It
  needs no model of the queue.

Two loops can work together:

- **A fast test for each item:** the expected wait against the expiry.
- **A slow test for the pool, in the form of CoDel:** if the smallest
  wait in the last 24 to 48 hours stayed above a target, the queue did
  not drain, so shed a little more. When the smallest wait falls below
  the target, shed less. Alone, this test reacts slowly and does not say
  how much to shed.

The size of the backlog gives no amount for refresh work. When pending
refreshes of one item merge, at most one refresh waits for each item. The
backlog then stops at the number of items, however large the overload.
The CoDel RFC describes this case: a sender that slows down with the
queue has an arrival rate equal to the departure rate, so a rate signal
reads zero. The load that the pool cannot serve shows in two other
places:

- **Staleness.** The time between the successes of an item, divided by
  its tolerance. A value that stays above 1 through the quiet hours means
  that the pool cannot keep the periods that the callers asked for.
- **The count of merged runs.** Each run that merged into a pending one
  is a run that the pool did not serve.

For work that does not merge, such as distinct writes, the change in the
backlog from one day to the next does give the amount.

The merge itself has support: one pending refresh for each item, the
latest only, is optimal for age within one family of policies (Jiang and
others, read in a first pass).

#### A unit of work has a size

A unit has a value, but the scheduler does not know how much room the
unit will use. Two units of equal value can differ by a factor of 100 in
calls. The value for each unit of room is what matters, both for which
unit to shed and for which to run first. Every rule of the literature
divides by size.

- **Definition:** a unit of work is work whose partial completion is
  worth nothing. Work whose parts have separate value is several units.
- **Check against today's use.** A sync run over many clients has value
  for each client. We shed whole runs because a failed activity retries
  all of its calls, not because a partial run is worth nothing. By this
  definition such a run is many units, and the retry problem needs its
  own answer.
- **Where the size comes from** is open. Options: a hint from the caller,
  possibly a coarse one; a count that the job knows at its start; or
  history, for each kind of unit. History needs a label for the kind.
- **The remaining size matters, not the total.** Room that a unit has
  used is spent. A large unit that is 90% done is cheap to finish.
- **A number or a coarse class** is open. First find how much a number
  is worth over a class, for example small, medium and large by powers
  of ten. If it is worth much, measure it from history. If not, a coarse
  hint is the realistic option, and callers need guidance on how to set
  it.
- **The literature says that coarse sizes are enough.** One bit of
  advice, large or small, gives "a large fraction of the benefit" of
  exact sizes (Mitzenmacher, read in a first pass). The risk is work
  that is much larger than its class says.
- **A first step, before any decision:** log the room that each unit
  uses today. If sizes spread over several powers of ten, a class by
  power of ten ("about 1, 10, 100 or 1,000 calls") probably gives most
  of the benefit, and a caller can follow that guidance. If sizes are
  close together, the hint is not worth having.
- **Smallest-first can starve large units.** The salt that changes over
  time was the guard against that for the shed key.

#### Checks of the ideal model

The scripts and their results are in `checks/`, beside this file. Two
exact models give the best policy of a very small case. A simulation
covers 2 to 32 slots and compares each rule with a lower bound. The
`README.md` there states the rules, the findings and the limits.

What the checks show:

- **A refresh ranks by its net rate,** and that rank compares with the
  loss rate of a request. With different sizes and harm levels, the rule
  is within 3% of the best policy in most cases.
- **A rank of all work by the slope is poor** in every model.
- **A request needs a keep test:** it starts only while its value is
  above the price of its room. With the test, the rule is 2% to 9%
  above the lower bound for 8 and 32 slots, at every load. Without it,
  the rule is up to 26% above.
- **A request that can expire soon needs a keep test or a longer
  lookahead.** Where the expiry is a few call times away and the pool
  has one slot, the loss of the next moment is a poor rank near the
  limit: 25% to 52% above the best policy. Most of that loss is work
  that starts when it is no longer worth its room.
  - With the keep test, the same short lookahead is 2% to 5% above the
    best policy in the shapes with a ramp, and 9% in one.
  - The mean loss over a window near the time to the expiry is within
    1% in those shapes, with or without the keep test.
  - A cliff still needs the longer window: the keep test does not help
    in two of three cliff cases (about 14% above).
  - In the simulation the window has no effect.
- **Several slots with long refreshes need a reserve, and a start test
  gives it.** The rank alone is 17% above the best policy when requests
  are costly. The test: a refresh starts only when its harm is above the
  cost of the waiting that it causes to requests. That cost is near
  zero while free slots remain for the requests. It grows with the
  square of the size when the refresh takes the last slot. With the
  test, the two hard cases are 1.4% and 6.5% above the best policy, and
  the other cases change by 2 points at most. This is the two-sided
  test of "The price of room", with a price that depends on the free
  slots.
- **With the keep test and the start test, the rule is 1% to 6% above
  the lower bound** for 8 and 32 slots. For 2 slots it is 12% to 35%
  above, and a planner that searches one decision ahead gains 1.5% at
  most. So most of that gap is the bound.
- **"Requests always first" fails** when the requests can fill the pool,
  because the refreshes never run.
- **Sources that publish on a schedule are harder,** in a simulation
  with 2 to 32 slots.
  - The net rate of the `D = 0` kind is the worst rule in every
    scenario but one. The cost rate with no skip is poor.
  - The best rules skip publications. "Skip by the best cycle" takes
    each `k`-th publication of a source, with `k` from the price. A
    keep test at a quarter of the price is close to it. A keep test at
    the full price skips too much.
  - With publications spread in time, the best rule is 1.5% above the
    lower bound at light load, and 9% to 40% above in the other
    scenarios with 8 and 32 slots.
  - When all sources publish together, the best rule is 53% to 220%
    above the bound. For 2 slots it is 80% to 430% above.
  - The bound is loose there. It assumes a refresh at the moment of
    each publication, and a burst of publications makes that
    impossible. So these numbers do not show how far the rule is from
    the best policy.
  - The start test is mixed: it helps in some scenarios and costs up to
    45 points in one.

What the checks do not show: a daily cycle, calls that fail, batches,
sizes that are not known, a bucket, and a price that is learned well.

#### Open questions of the ideal model

1. **What the importance level drives.** This is the choice between
   levels only: an amount of value for each level, or a target rate
   with a counter of the service that the level is owed. Inside a
   level, the index with lookahead orders the work in both cases. Also
   open: the ratio of `I` to `K` inside a level. See "Which work runs
   first".
2. **The margin for a cliff** that one lookahead misses. See "Which work
   runs first".
3. **The rule that sets the price of room,** for a bucket, and under a
   daily cycle. For slots, the checks support two parts: a price from
   the load for the order and the keep test, and a start test for a
   refresh that depends on the free slots. Neither part is tested with
   a learned price that works well. See "The price of room" and "Checks
   of the ideal model".
4. **Whether the default `r = 0.2` of a request is right.** See "The
   two shapes of the ideal model, as formulas".
5. **The parts of the rank that the checks leave open.** The window of
   the lookahead for a request: it matters with one slot and near
   expiries, and it has no effect in the simulation. Whether a rank is
   divided by the size. How the scheduler learns the price. See "Checks
   of the ideal model".
   For a source that publishes on a schedule: the field for the time of
   the next publication, the rule that skips a publication, the start
   test, and a reference that is tighter than the lower bound.
6. **Levels in the simpler scheduler.** How many levels, whether the
   level moves in steps, and how much the scheduler loses against
   amounts. Also: whether the simpler scheduler needs a guarantee
   against starvation, and what the guarantee costs in value. See "The
   fields of a unit" and "Which work runs first".
7. **How careful the test against the expiry is,** and what early notice
   of a refusal is worth. See "Shedding becomes early notice of expiry".
8. **The source of the size of a unit,** and a number against a coarse
   class. See "A unit of work has a size".

### How far each source was checked

| Source | Checked |
| --- | --- |
| Amazon, "Avoiding insurmountable queue backlogs" | Read in full |
| Haritsa, Livny, Carey, "Earliest Deadline Scheduling for Real-Time Database Systems" (1991) | Read in full |
| CoDel, RFC 8289 | Sections 3 and 4 read |
| mClock, D3, PDQ, API Priority and Fairness, YARN, `mq-deadline` | Read in a first pass. Not checked a second time |
| Kubernetes CronJob, Temporal, Airflow, Quartz documents; Kadota and others | Read in a first pass. Not checked a second time |
| Li, Gurushankar, Harchol-Balter, Scheller-Wolf (2025); Aalto; Ravindran, Jensen and others; GUS; Mitzenmacher; Jiang and others; Slurm; DAGOR | Read in a first pass. Not checked a second time |
| Zachary and Ziedins; Balseiro, Ma and Zhang; Bray; Atar; Jacobovic and Mandjes; Levi and Shi; Li, Sun and Ye; Balseiro, Lu and Mirrokni; Huang and Neely; Littlewood's rule (Wikipedia); the "Balance" rule (Goyal, Iyengar, Udwani) | Read in a first pass. Not checked a second time |
| Google SRE book, "Handling Overload" | Read in a first pass. Not checked a second time |
| Facebook, "Fail at Scale" | A summary with quotes only |
| Haviv and Ritov; Miller; Key; Kelly; Hunt and Laws; Ha; Topkis; Gurvich, Armony and Mandelbaum; Talluri and van Ryzin; Levi and Radovanović; Mendelson and Whang; Naor; Devanur and Hayes; Balseiro and Gur | Not read in the original. Known through later papers that restate them, or from memory |
| The Whittle index as a price of room | From memory |
| Netflix shares; Uber Cinnamon | Not read. From memory or search snippets |
| Jensen, Locke and Tokuda (1985); Locke's thesis; van Mieghem (1995); Hou, Borkar and Kumar (2009); D-over | Not read |
| Buttazzo, Spuri, Sensini; skip-over; (m,k)-firm; HFSC; Constant Bandwidth Server | Not read. Leads only |

## Open points

1. **Sharing.** Two units can want the same work, with different due
   times and importance. One option: the linked items race, so the call
   that starts first serves both. The shed check must then pass if any
   of the units passes. How this works with batching is not clear.
2. **Retries.** The model has no retry budget. The SRE book limits
   retries to 10% of a client's requests, and retries at one layer only.
   The monorepo retries a call up to 12 times, and Temporal retries the
   activity on top. A refusal by the admitter must state its cause, so
   that a wrapper does not retry work that was shed.

   Retries also touch most of the newer ideas, and none of this is
   thought through:
   - Whole-unit shedding exists because a failed activity retries all of
     its calls. That is a retry problem. The unit of work stood in for
     it. See "A unit of work has a size".
   - A retry keeps the reference time, the expiry and the shed key of
     its unit. Whether it also keeps its place in the order is open.
   - A retry of a large unit repeats work that already succeeded, unless
     the unit saves its progress. The remaining size of a unit depends
     on this.
   - Work that will probably fail again should not hold the head of the
     queue. See "A goal: rank refreshes by weighted staleness".
   - After an outage, retries arrive together with the backlog.
3. **Numbers that compare across processes.** Due times compare if every
   submitter derives them the same way. Importance levels need one shared
   list. This point is older than "The clock", which says that no pool
   compares the due times of two processes.
4. **How to detect overload.** The sketch defines overload and borrows
   DAGOR's adjustment, but it has no test for "overloaded". DAGOR's test
   is an average queuing time above 20 ms in a window. Candidates for
   ours:
   - Lateness: calls start after their due time for a whole window. No
     fixed number is needed, because each item states its tolerance.
   - A vendor refusal, as an immediate signal.
   - The expected wait of an arriving item, against its tolerance.

   A full pool alone is not overload. Lateness still needs: which pool
   gets the blame when a call draws on two; whether the processes of a
   shared pool report to it or each keeps its own threshold; which
   importance levels count; the response after an outage, when all
   periodic work is overdue at once; and the length of the window.

   "Problem 5: how to detect overload, and when to check" records the
   tests that other systems use. "Shedding becomes early notice of
   expiry" proposes a test against the expiry, not the tolerance. It
   also has a slow test for the pool, and the signals for refresh work
   that merges.
5. **Rides for shed items.** Whether an item below the threshold can
   fill spare room in a call, by the rider rule.
6. **Fallback** when a shared pool cannot be reached: open, or a bounded
   local limit.
7. **Migration** from partition names to tolerance and importance.
8. **Failure across units of work.** One failed call fails items from
   several runs. The usual remedy is to split the batch and retry the
   halves. This belongs to the retry design: see open point 2.
9. **How a call's budget is set.** Two options. A fixed budget for each
   tolerance segment. Or a continuous budget: a fraction of the shortest
   tolerance in the call, which needs weights in time.
10. **What the dispatcher tells the admitter.** Two options. The whole
    list of wanted calls with their ranks, as `setWanted` shows. Or one
    head for each lane: the earliest due time, with a new head after each
    grant. The first needs the waiting set to pack calls before they
    start, which is costly when budgets depend on the items. The second
    moves timeouts from the admitter to the waiting set.
11. **The batch schedule.** PR 17's `batchScheduleFn` lets a lane wait a
    short time before it wants a call, for example one turn of the event
    loop. Items that arrive together then share a call, at almost no
    cost in latency. Rule 5 of "Batches" says a call does not wait to
    fill. With spare room in the pool, that rule sends each item alone.
    It can then use much more of a call limit than the work needs, and
    items that arrive a moment later find the limit full and wait. So
    some short wait must stay. To decide: its form, whether it belongs to
    the operation, and how it relates to the tolerance.
12. **When the shed check runs.** "Shed on arrival" checks an item once.
    An item that passed the check stays in the queue when the threshold
    rises later, and it can then wait until it times out. Three options.
    Check on arrival only. Check again when the item's call starts. Or
    sweep the waiting items when the threshold rises. This depends on
    open point 4, because the signal decides how often the threshold
    moves. "Problem 5: how to detect overload, and when to check" and
    "Shedding becomes early notice of expiry" have newer text on this.
13. **A durable queue for work that waits long.** See "Shedding becomes
    early notice of expiry". To decide: where the waiting work lives;
    how the in-process queue and the durable queue share pools and one
    order; and whether the durable record is the work itself or only a
    ticket, with the work's state kept by its owner, for example a
    Temporal workflow that sleeps. A submitter that waits also holds
    resources, such as an activity slot. For refresh work the durable
    state can be one record for each item of data, with its last
    success, because missed runs merge. A durable form of the Sharer
    could hold that record.
14. **The ideal model.** "Open questions of the ideal model" lists what
    the ideal model must still state. The simpler scheduler and its
    measurement against the ideal model are not designed yet. See "The
    plan: an ideal model, then a simpler scheduler".
15. **Fairness between tenants.** The sketch has no rule for it. Amazon
    moves the excess work of one customer to a separate queue.
16. **An earlier candidate for the simpler scheduler.** On-time work runs
    first, in due-time order. Late work that is kept gets a guaranteed
    share, plus spare room. This has a cliff at the due time, and
    on-time work of low importance runs before late work of high
    importance. The ideal model has neither weakness, so the simulation
    can measure what these weaknesses cost.
