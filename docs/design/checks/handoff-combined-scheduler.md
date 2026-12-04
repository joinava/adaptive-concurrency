# Hand-off: two tasks on the "combined scheduler" candidate

- **Task A:** add a start test for a refresh.
- **Task B:** test the token bid and the blend in a simulation that has
  a token bucket.
- **Task C:** build cheaper structures for the choice of the next job,
  and benchmark them.

The tasks are independent. Do Task A first, because it is smaller.

Make all changes in the Python files of the candidate (`model.py` and
`policies/`). Use the harness that you have for those files. Another
session ports your result to a TypeScript simulation, so keep each
change in a pure function with plain inputs.

Symbols: a request has the weight `I`, the due time `D`, the expiry
`E` and the ratio `r`. A refresh has the weight `K`, `D` and the end
`C`. `age` is the time since `ref`. Time is in milliseconds.

## Task A: the start test for a refresh

### The rule

A refresh with `D = 0` may start only when:

```
harm(j, age) > waiting_caused(ctx, j.size)
```

- `age` is the age at the moment of the decision, not at completion.
- `held = ctx.refreshes_running + 1`. The 1 is this refresh.
- `avail = ctx.slots − held`: the slots that remain for requests.

Three values describe the request load:

- `request_rate`: requests that arrive for each millisecond, over all
  classes.
- `request_load = Σ over classes of (rate of class × size of class)`.
  It is the mean count of slots that requests want. It has no unit.
- `request_cost_rate`: the mean of `I × f ÷ D` over the classes,
  weighted by the rate of each class, with
  `f = r × D ÷ (E − D + r × D)`. For a class with `D = E`, `f` is
  `cliff_f`. It is the value that one request loses for each
  millisecond that it waits before its due time.

Then:

```python
def poisson_excess(rho, k):
    """Mean of max(0, N - k) for a Poisson N with the mean rho."""
    p = exp(-rho)
    below = 0.0          # sum over n <= k of (k - n) * p(n)
    for n in range(k + 1):
        below += (k - n) * p
        p *= rho / (n + 1)
    return rho - k + below


def waiting_caused(ctx, size):
    avail = ctx.slots - (ctx.refreshes_running + 1)
    if avail >= 1:
        return ctx.request_cost_rate * poisson_excess(ctx.request_load, avail) * size
    slack = max(0.1, 1.0 - ctx.request_load / max(1, avail + 1))
    return ctx.request_cost_rate * ctx.request_rate * size * size / (2.0 * slack)
```

Use this form as it is. Do not write a new derivation.

**Known fault.** `waiting_caused` can fall when refreshes hold more
slots, because its two cases use different models. A second form
counts only the waiting that the loss of one slot adds, and it cannot
fall:

```python
def waiting_added(ctx, size):
    held = ctx.refreshes_running + 1
    avail = max(0, ctx.slots - held)
    added = poisson_excess(ctx.request_load, avail) - poisson_excess(ctx.request_load, avail + 1)
    steady = ctx.request_cost_rate * added * size
    if ctx.slots - held <= 0:
        return max(steady, waiting_caused(ctx, size))
    return steady
```

Add both forms behind a switch, and report both. In a TypeScript
simulation the two were close: the second form was 2 points better
with 32 slots and 1 to 3 points worse with short expiries.

### The keep test comes first

The start test helps only together with a keep test for a request. Add
the keep test before the start test:

- A request may start only while `value(j, age at delivery) >= price`,
  where `price` is the price of the whole job:
  `price of one slot for one millisecond × size`.
- A request that fails the test stays in the queue until its expiry.
  Return `0.0` for it.

### The changes

1. **`model.py`, `Context`.** Add `refreshes_running: int = 0`,
   `request_rate: float = 0.`, `request_load: float = 0.` and
   `request_cost_rate: float = 0.`. With these defaults
   `waiting_caused` is zero, so present callers do not change.
2. **`model.py`.** Add `poisson_excess` and `waiting_caused`.
3. **`policies/combined.py`, `score`.** For a refresh with `D = 0`,
   apply the test before the blend. Return `0.0` when the test fails.
4. **A price in the rank.** Add an optional `price` to `score`, and
   pass it to `delay_rate` for a refresh with `D = 0`. `delay_rate`
   already accepts it. Its unit is the cost of the whole job:
   `price of one slot for one millisecond × size`.
5. **The test replaces the price check.** With a price, the score of a
   young refresh is zero or negative. Do not treat that as "do not
   start". When the start test passes and the score is not above zero,
   return `1e-300`, so that the refresh starts only if no request
   wants the slot.
6. **Do not add `price × size` to the right side of the test.**
7. **`D > 0`.** Add a parameter `start_test_for_calendar`, with the
   default off. When it is on, the left side of the test is the harm
   that a start now avoids before the next publication:
   `harm(j, age + until_next) − harm(j, age + size)`, with
   `until_next = max(time to the next publication, size)`.
8. **The harness.** Give `Context` the true values of the three load
   numbers from the scenario. Also add an estimate from the arrivals
   of a recent window, behind a switch.

Do not change the rank of a request.

### Forms that failed before

Do not use these in place of the rule.

- A cost rate of `I ÷ E` in place of `I × f ÷ D`.
- The value that each request loses by its own value function for its
  expected wait.
- A fixed limit on the slots that refreshes hold.

### Checks

1. **Unit tests.**
   - `poisson_excess(rho, 0) == rho`.
   - `poisson_excess` falls when `k` grows, and it is never negative.
   - `waiting_added` does not fall when `refreshes_running` grows.
   - With a request rate of zero, every refresh with harm above zero
     passes.
   - With the default `Context`, every score equals its present value.
2. **Simulation.** Compare three policies in your harness, for pools
   of 2, 8 and 32 slots, with request loads of 0.3, 0.6, 0.9 and 1.2
   of the slots, and sources with `D = 0`:
   - P0: the present candidate.
   - P1: the candidate with the price in the rank, and a refresh
     starts only when its score is above zero.
   - P2: P1 with the start test in place of that check.
   - P3: P1 with the keep test for a request.
   - P4: P3 with the start test in place of that check.
3. **Expected result,** from a TypeScript simulation of the same
   rules: P1 is far below P0. P2 is not better than P1: the start test
   does not help without the keep test. P3 is below P1, most where
   expiries are short or sources are many. P4 is at or below P3 in
   most scenarios, by 1 to 4 percent of the cost for 8 and 32 slots.
   If P4 is worse than P3 in more than a few scenarios, stop and
   report. Do not tune the formula.
4. **Calendar sources.** Run with `start_test_for_calendar` on and
   off. Report both. The earlier result was mixed.

### Report

- The table of P0 to P4 for each scenario, with the spread of the
  seeds, for both forms of the start test.
- Each scenario in which P4 is worse than P3.
- The results with true load numbers and with estimated load numbers.
- The price that you used and how you got it.

## Task B: test the token bid and the blend

Two properties of `policies/renewal_value.py` and
`policies/combined.py` look wrong. Nobody has measured their effect.
Measure it. Do not assume that they are wrong.

### The two suspect properties

1. **The token bid of a refresh changes scale at `D = 0`.** In
   `renewal_value.py`, with `t = age + size`:
   - `D > 0`: the bid is `delay_rate(j, t) × wait ÷ cost`. That is the
     harm of one more wait.
   - `D = 0`: the bid is `K × t² ÷ C² ÷ cost`. That is all the harm
     since the last success.
   - A source with a very small `D` and a source with `D = 0` are
     almost the same source, and their bids differ by the factor
     `t ÷ (2 × wait)`.
2. **The blend uses a fraction for each job.** In `combined.py`,
   `fraction = refill ÷ (size ÷ slots)`. Two jobs in one decision that
   differ in size get different mixes of the slot bid and the token
   bid. A job with `refill ≥ size ÷ slots` gets the token bid alone.
   So the scores in one decision are not on one scale.

### Step 1: direct checks, with no simulation

Write these as tests against the present code. Report the numbers.

- **Continuity in `D`.** Take one refresh with `D = 0`. Make copies
  with `D = 10⁻⁶ × C`, `10⁻³ × C` and `10⁻² × C`, the same `K`, `C` and
  `size`, and the same time since the last delivered data. Compute
  `combined.score` of each for three values of `refill`: zero, half of
  `size ÷ slots`, and twice `size ÷ slots`. Report the ratio of each
  score to the score at `D = 0`.
- **One scale in a decision.** Take two requests that differ only in
  size, by a factor of 4, and one refresh. Move `refill` in 20 steps
  across the range between the two values of `size ÷ slots`. Report
  each step at which the order of the three jobs changes.

### Step 2: a simulation with a bucket

Add a token bucket to your harness.

- **Two resources.** A job starts only when a slot is free and the
  bucket has a token. Each job takes one token. The bucket gains one
  token each `refill` milliseconds, to a capacity `B`.
- **`Context`.** Give true values: `wait` as the mean time between
  starts over a recent window, `refill`, `slots`, `queued` and
  `queued_work` from the queue.
- **Scenarios.** Vary these, one at a time from a middle case:
  - `refill ÷ (mean size ÷ slots)`: 0, 0.25, 0.5, 1, 2, 4. At 0 the
    bucket never binds. At 4 the slots never bind.
  - Slots: 2, 8, 32.
  - Request load: 0.3, 0.9 and 1.2 of the binding resource.
  - Sizes: all equal, and a mix that differs by a factor of 8.
  - Sources: `D = 0` only, `D > 0` only, and both. Add a case in which
    half of the sources have `D = 0` and half have `D = 0.01 × C`, with
    all other fields equal.
  - Bucket capacity `B`: 1 and 10.
- **Seeds.** At least 3 for each scenario.
- **Length.** Long enough that the spread of the seeds is under 3% in
  the middle case. Remove a warm-up period.
- **Cost.** For each millisecond: the request value that is lost,
  against a start at age zero, plus the harm that accrues.

### Step 3: the variants

Write each variant as a score function with the signature of
`combined.score`.

| Name | Change from the candidate |
| --- | --- |
| C0 | None |
| C1 | The `D = 0` token bid uses the form of `D > 0`: `delay_rate(j, t) × wait ÷ cost` |
| C2 | The `D > 0` token bid uses the form of `D = 0`: the harm that a start now removes, `÷ cost` |
| C3 | One blend fraction for a decision: `refill ÷ (mean size of the ready jobs ÷ slots)`, limited to 0 to 1 |
| C4 | One blend fraction from the state: 1 when the bucket has fewer tokens than free slots, and 0 in the other case |
| C5 | The better of C1 and C2, with the better of C3 and C4 |
| C6 | One path for both resources, with no blend. See below |
| S | The slot bid alone (`policies/index.py`) |
| T | The token bid alone (`policies/queue_bid.py`) |

- C3 and C4 need a value for the decision. Add it to `Context`:
  `blend: float | None = None`. The harness computes it once for each
  decision. `None` keeps the present fraction for each job.
- **C6** is one formula for every job and every value of `refill`:

  ```
  score = loss over the horizon ÷ cost
  cost = max(size ÷ slots, refill)
  horizon = max(size, ctx.wait, ctx.queued_work)
  ```

  - `cost` is the time for which the job blocks the next start, on the
    slower resource. It is the cost that `renewal_value.py` and
    `queue_bid.py` use now.
  - Request: the loss is `_request_rate(j, age, horizon) × horizon`,
    with the age at the predicted delivery, as in `combined.score`.
  - Refresh, `D = 0` and `D > 0`: the loss is
    `delay_rate(j, age + size) × horizon`. Both kinds use this one
    form, so the score has no change of scale at `D = 0`.
  - Do not call `policies/index.py` and do not compute a fraction.
  - Also run **C6p**, in which the cost is a sum with two prices:
    `cost = P × size + Q`. `P` is the price of one slot for one
    millisecond and `Q` is the price of one start. Take both from the
    lower bound of Step 4. C6 is the case in which only one resource is
    short.
- S and T are the controls. If the blend is of use, C0 beats both S
  and T in the scenarios in which both resources bind.
- Give every variant the same price, or no price. Do not mix.

### Step 4: a reference

Give at least one of these.

- **A lower bound.** Relax both limits so that each holds on average
  only: the mean count of busy slots is at most `slots`, and the mean
  rate of starts is at most `1 ÷ refill`. Give each limit a price,
  `P` for a slot for one millisecond and `Q` for a start. Then each
  job is a separate problem:
  - A request is served at age zero when `I > P × size + Q`, and it is
    dropped in the other case.
  - A source with `D = 0` is refreshed each `T` milliseconds. Choose
    `T` to make `(G(T) + P × size + Q) ÷ T` lowest, where `G(T)` is
    the harm that accrues in one period.
  - A source with `D > 0` is refreshed at each `k`-th publication, at
    once. Choose the whole number `k` in the same way.
  - The bound is the sum of these costs, minus `P × slots` and
    `Q ÷ refill`. Find the `P` and `Q`, not below zero, that make it
    highest.
- **The best policy of a very small case.** State a model with 1 or 2
  slots, 2 sources, whole time steps and a bucket capacity of 2, and
  solve it by value iteration for the mean cost.

The bound is loose for few slots and for bursts of publications. Say
so where it applies.

### Report

- The numbers of Step 1.
- One table for each scenario: cost, percent above the reference, and
  the spread of the seeds, for C0 to C6, C6p, S and T.
- An answer to each question, with the scenarios that support it:
  1. Does the blend (C0) beat S and T where both resources bind?
  2. Does the scale change at `D = 0` cost anything? Compare C0 with
     C1 and C2 in the case with half of the sources at `D = 0.01 × C`.
  3. Does one fraction for a decision (C3 or C4) beat the fraction for
     each job (C0) with mixed sizes?
  4. Does one path (C6) match or beat the best blend? If it does, the
     two paths and the blend are not necessary. Does the sum with two
     prices (C6p) beat the `max` where both resources bind?
  5. Which variant do you recommend, and what does it cost against the
     reference?
- What the simulation does not model.

## Task C: cheaper structures for the choice of the next job

Now a decision scores every ready job, because every score moves with
time. Two changes make most scores constant or ordered, so that a
decision reads only a few jobs. Build them, prove that they choose the
same job as a full scan, and measure the time.

### Change 1: a request with a ramp ranks by its present slope

For a request with `D < E`, replace the lookahead by the slope of the
value function at the age of the predicted delivery
(`age = now + size − ref`):

- Before `D`: `I × f ÷ D ÷ size`, with `f = r × D ÷ (E − D + r × D)`.
- From `D` to `E`: `I × (1 − f) ÷ (E − D) ÷ size`.

So a request has two scores in its life, and both are constants. The
second is the higher one. A request with `D = E` (a cliff) keeps the
present lookahead.

Put this rank behind a switch. All structures below use it.

### Change 2: the structures

Write three selectors with one interface: add a job, remove a job, and
"give the best job at `now`". Use one fixed order for ties in all
three: the older `ref` first, then the lower `id`.

- **F: full scan.** The present behavior with the rank of Change 1.
  It is the reference.
- **Q: queues for each class.** A class is a set of requests with equal
  `I`, `D`, `E`, `r`, `cliff_f` and `size`.
  - Each class has two queues, "before due" and "after due", each in
    the order of `ref`. Each queue has one constant score.
  - Before a decision, move requests from the head of the first queue
    to the second while their due time has passed. The oldest passes
    first, so only the head needs a check.
  - Remove expired requests from the head of the second queue in the
    same way.
  - A class of cliffs has one queue. Its score rises with age, so the
    head has the highest score. Score the head at each decision.
  - A decision compares the heads of the queues.
- **H: two heaps.** For requests whose fields differ from one request
  to the next.
  - A heap by score holds the ready requests with `D < E`.
  - A heap by absolute time holds one event for each request: "due" at
    `ref + D − size`, and then "expiry" at `ref + E − size`. Add the
    expiry event when the due event fires.
  - Before a decision, apply every event whose time has passed: a
    "due" event gives the request its second score, and an "expiry"
    event removes it.
  - Requests with `D = E` do not fit a heap. Keep them in class queues
    as in Q.

Refreshes, in Q and in H:

- A group is a set of sources with equal `K ÷ C²`, equal `size`, and
  the same kind (`D = 0`, or `D > 0` with one period).
- Keep each group in the order of `ref`. The score rises with age, so
  the source with the oldest `ref` has the highest score in its group.
  Score the head at each decision.
- Also write a variant that scores every source and keeps no groups.

The keep test of Task A, if it is present:

- Check it when a request becomes the best choice.
- In Q, requests of one class fail it in the order of `ref`. Keep a
  position in each queue: the oldest request that still passes.
- In H, move a request that fails to a side list. Return the side list
  to the heap when the price falls.

### Check 1: the same choice as the full scan

- Write a property test with random jobs, random times and random
  starts and removals. At each decision, Q and H must return the same
  job as F.
- Run it for requests with fixed classes (F against Q and H), and for
  requests with random fields (F against H).
- Include a job exactly at its due time and exactly at its expiry, and
  two jobs with equal scores.
- Report each case that differs. Do not weaken the test to pass.

### Check 2: what Change 1 costs in the policy

Change 1 alters the rank, so it can alter the cost of the policy.

- In the simulation, compare the rank with the lookahead and the rank
  by the slope, each with and without the keep test of Task A.
- Use the scenarios of Task A, and add scenarios with expiries a few
  call times away.
- Expected, from a TypeScript simulation: with the keep test, the two
  ranks are within 1 percent of the cost. Without the keep test, the
  slope can be worse where expiries are short.

### Check 3: the benchmark

Measure the time of one decision and of one add, for F, Q and H.

- **Ready requests:** 10, 100, 1 000, 10 000 and 100 000.
- **Classes:** 4, 32 and 256, and for H also random fields for each
  request.
- **Sources:** 100 and 10 000, in 4 groups and in 256 groups, and with
  no groups.
- **Mix of work:** a steady state in which each decision starts one
  job and one job arrives, so that the count stays constant.
- **Counts.** Also report the count of score evaluations and of `exp`
  calls for each decision. Python overhead can hide the difference in
  time, and the counts do not depend on the language.

Rules for the timing:

- Use `time.perf_counter_ns`. Run a warm-up, then at least 5 runs of
  at least 10 000 decisions each. Report the median and the spread of
  the runs.
- Build the jobs before the timed part. Do not time the creation of
  `Job` objects.
- Report the Python version and the machine.
- Report the memory of each structure at 100 000 requests.

### Report

- The result of Check 1, with the count of decisions that it compared.
- The table of Check 2.
- One table for Check 3: time for each decision, score evaluations for
  each decision, and time for each add, for each structure and size.
- The count of ready requests above which Q and H are faster than F.
- Each case in which a structure is not exact, and why.

## Rules for all tasks

- Do not tune a formula until a test passes. Report a result that does
  not agree with this file.
- Report each measurement with its scenario, seeds, run length and
  reference.
- Keep each change in a pure function, and list the functions that you
  added or changed, so that the port is direct.
