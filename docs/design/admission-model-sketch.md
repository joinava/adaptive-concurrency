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
3. **Cells differ in kind.** A limit that one process owns and estimates can
   be passed for a short time. A vendor limit, or a limit that processes
   share, cannot. The current design treats both the same.

## What an item carries

An item has five properties. The code that submits the work sets them. They
travel with the item through batching and admission.

| Property | What it is | What uses it |
| --- | --- | --- |
| Reference time | The time from which the tolerance counts. The default is the submit time. | Order, through the due time. |
| Tolerance | The fixed wait that this type of work accepts, in milliseconds. | Order, through the due time. Its class: headroom and lanes. |
| Importance | A level from a small shared list. | Floors and shedding. |
| Identity | A key for "the same work". | Sharing. |
| Unit of work | A key for the calls that must all succeed together. | Which work to shed inside one importance level. |

- **The due time is the rank.** The due time is the reference time plus
  the tolerance. The item with the earliest due time goes first. All due
  times are in milliseconds, so different types of work compare directly.
  Real-time scheduling uses the same primitives: a release time and a
  relative deadline give the absolute deadline.
- **Most submitters state only a tolerance.** The reference time is then
  the submit time. Four cases set an earlier reference time:
  - A retry uses the time of the first attempt.
  - A call made for a user request uses the time of that request.
  - Shared work uses the earliest of the linked submissions.
  - Periodic work uses the time of the last success. Its tolerance is the
    freshness target.
- **Periodic work needs the last success time.** With the submit time,
  each firing of a schedule starts a new clock. A refresh that has failed
  for three hours then ranks the same as one that succeeded 15 minutes
  ago. The submitter must keep the last success time for each unit of
  periodic work.
- **Tolerance does not change while an item waits.** A refresh that is one
  hour late has an early due time, but its tolerance is still long. That
  is why the tolerance class, not the due time, gives access to headroom.
- **Tolerance has a value and a class.** The value is continuous and sets
  the due time: a 15-minute refresh and a 60-minute refresh order
  correctly. The class comes from the value by fixed boundaries. Headroom
  and lanes use the class, because they divide room and batches, and a
  division needs few parts. See "Tolerance classes".
- **A fixed external deadline does not fit.** For work such as "sync
  before the 9:00 shift", the due time is the primitive. No known work
  needs this today.
### Tolerance classes

The submitter states the tolerance in milliseconds. It does not name a
class. The class follows from one shared list of boundaries, so the value
and the class cannot disagree.

A first proposal, taken from the three partitions that the monorepo has
today:

| Class | Tolerance | Who waits | Today's partition (backlog wait, deadline) |
| --- | --- | --- | --- |
| Interactive | Up to 10 s | A person | latency-sensitive (6 s, 20 s) |
| Prompt | 10 s to 5 min | A workflow step; no person watches | latency-insensitive (4 min, 5 min) |
| Background | More than 5 min, up to hours | Nothing; the result is used later | bulk-batch (10 min, 25 min) |

- **The spacing is geometric.** Each boundary is about 30 times the one
  before. Work whose tolerances differ by less than that can share room
  and batches without harm.
- **Three classes, four at most.** Each class splits lanes, so batches
  get smaller. Each class that has headroom keeps room idle.
- **Headroom names a class.** A pool's rule is "this share is held for
  the interactive class", not "for tolerance below 8,500 ms".
- **The boundaries are shared,** like the importance levels. A shared
  pool and all its processes must agree on them.

Prior systems follow the same pattern: a continuous time for order, and a
few classes where a mechanism divides a resource.

- Mobile networks define traffic classes by a delay budget for each
  class, in steps such as 50 ms, 100 ms, 150 ms and 300 ms.
- The Linux `mq-deadline` I/O scheduler has two classes with a time each:
  reads expire after 500 ms and writes after 5 s.
- A common practice for job queues is to name each queue by its latency
  target, such as "within 30 seconds", "within 5 minutes" and "within 1
  hour".
- Rate-monotonic scheduling with few priority levels groups task periods
  on a geometric grid.

These are from memory and are not verified against sources.

### Importance and the rest

- **Importance has few levels.** The SRE book uses four. DAGOR uses a few
  tens. Each level must mean the same thing in every process.
- **The unit of work is not the identity.** Identity says that two
  submissions are the same work. The unit of work says that different
  calls belong together. The thousand calls of one run have a thousand
  identities and one unit of work. See "Shed whole units of work".
- **There is no free-form class.** A label would be necessary only to
  separate two types of work that have the same tolerance and importance.
  Nothing needs that today.

## One pool for each capacity

Each capacity has one pool. An item does not select a cell of the capacity
in advance. The pool's rules decide which part of its room an item can
use.

A pool reserves room in two ways.

| Reserved room | Purpose | Who can use it |
| --- | --- | --- |
| Headroom | Keeps a unit free, so that short-tolerance work does not wait for a long call to end. | Work in a named tolerance class. |
| Floor | Guarantees that urgent traffic cannot take all the room from work that must happen. | Work at or above an importance level. |

Today's `PartitionedStrategy` gives both from one label: the 60% share is
headroom for latency-sensitive work, and the two 20% shares are floors.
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

The item carries the unit of work as a key. The pool cannot infer it,
because the pool sees single calls.

- **The submitter supplies the key.** For a background run it is the
  Temporal workflow ID. For calls made for a user request it is the
  request ID. An item with no key is its own unit.
- **The pool computes the hash,** from the key and a salt that the pool
  owns. All processes then use the same salt, and the pool can change it.
- **A retry keeps its key.** With a new key for each attempt, a shed run
  could retry until its hash passes the threshold. The workflow ID stays
  the same across activity retries. The run ID and the attempt ID do not.

### Shedding and batches

One vendor call can serve several items. The threshold applies to items,
but the pool admits calls. So a batch needs rules for three questions.

**1. Is the check on the item or on the call?**

Example: a lane holds items from run X (above the threshold) and run Y
(below it). One call can carry 50 items.

- A check on the call must give the call one value. If the call takes the
  value of its best member, the items of run Y start with those of run X.
  The same occurs for importance: one high item carries 49 low items.
- A check on each item refuses the items of run Y before the batch forms.
  The call carries only items that passed.

The sketch checks each item. The check runs when the item arrives at the
waiting set, before it joins a batch. This needs the threshold of each
pool that the item's lane draws on, so the admitter must give the
dispatcher a way to ask.

**2. Can a refused item ride in a call that starts anyway?**

This depends on what a call costs the vendor.

- If the cost is for each call, a call with 30 items costs the same as a
  call with 50. To refuse 20 items that could fill it saves nothing. The
  better rule is: an item below the threshold cannot cause a call, but it
  can fill spare room in a call that an admitted item caused.
- If the cost is for each item, a ride is not free, and the item stays
  refused.

A ride has two costs even when the vendor cost is for each call. A larger
call can take longer, so it holds its room longer. And a run that is shed
gets some of its calls done but not all, which has value only if each
result is useful alone (a cache entry is; one page of a report is not).

The sketch starts without rides. Rides are a later addition for pools
where the cost is for each call.

**3. What does a mixed call tell the pool?**

A call that carries items of different tolerance and importance still
asks the pool for room once.

- Rank: the call takes the due time of its most urgent item.
- Headroom: if one short-tolerance item lets the call use headroom, 49
  long-tolerance items use it too, and make the call slower.
- Floors: if the call counts under the floor of its most important item,
  less important items use that floor.

The Linux block layer avoids this: it does not merge requests of
different I/O priority. The equivalent here is that a lane holds one
tolerance class and one importance level, so a call has one value of
each. The cost is smaller batches. The monorepo already collapses
in-flight work for each workload separately, so this would not make its
batches smaller than they are today.

The sketch takes that rule: `groupOf` includes the tolerance class and
the importance level. Only the due time and the unit of work differ
inside a lane.

## The seam between the dispatcher and the admitter

Because rank belongs to the item, the waiting set computes it:

```ts
// On the waiting set. The default is the submit time.
rankOf?: (input: Input, submittedAt: number) => number;
```

The rank is the due time. A submitter that states a tolerance, and
optionally a reference time, does not write this function. How the item
carries those two values is not yet designed.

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

A batch takes the rank of its most urgent member. A lane holds one
tolerance class and one importance level (see "Shedding and batches"), so
those two values can belong to the handle that `open` returns. The sketch
does not yet show that.

## Reservations across pools

A call that needs room in two pools still has the problem of the current
design: it can hold room in one pool while it waits for the other. The
reframing changes the options.

- **In an owned pool, a claim is enough.** A claim sets no room aside. It
  blocks only the requests behind its owner. A more urgent request can
  still take the room. Kubernetes `nominatedNodeName` works this way.
- **In a hard or shared pool, the pool holds the reservation,** because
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

The SRE book has one axis: its lowest level is work that can wait. That is
sufficient when shed work can retry later against capacity that recovers.
A vendor limit does not grow, so sustained overload is a normal state for
us, and we need the second axis.

No source that we read keys headroom by tolerance and floors by importance
in one pool, or does so on the client side of a vendor limit.

## Open points

1. **Sharing.** Two submissions of the same work can have different due
   times. One option: the identity excludes the due time, and the linked
   items race, so the call that starts first serves both. How this works
   with batching is not clear.
2. **Retries.** The model has no retry budget. See the discussion of SRE
   retry budgets.
3. **Numbers that compare across processes.** Due times compare if every
   submitter derives them the same way. Importance levels need one shared
   list.
4. **How to detect overload** for a pool that has no latency signal, such
   as a token bucket.
5. **Rides.** Whether an item below the threshold can fill spare room in
   a call, for pools where the cost is for each call.
6. **Fallback** when a shared pool cannot be reached: open, or a bounded
   local limit.
7. **Migration** from partition names to tolerance and importance.
