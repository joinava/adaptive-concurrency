# Hand-off: two tasks on the "combined scheduler" candidate

This file gives two tasks to an agent that did not see the design
discussion. Read all of it before you start.

- **Task A:** add a start test for a refresh to the candidate.
- **Task B:** test the token bid and the blend of the candidate in a
  simulation that has a token bucket.

The tasks are independent. Do Task A first, because it is smaller.

## Background

### The candidate

The candidate is a folder named `Combined scheduler`. It is not in this
repository. Ask the user for it if you do not have it.

| File | Content |
| --- | --- |
| `model.py` | `Job`, `Context`, `value`, `harm`, `delay_rate`, `reference_after_success` |
| `policies/index.py` | `score`: the bid for a pool of slots |
| `policies/renewal_value.py` | `score`: the bid for a token, for a refresh |
| `policies/queue_bid.py` | `score`: the bid for a token, for a request |
| `policies/combined.py` | `score`: the blend of the two bids |

Time is in milliseconds in the candidate. The scheduler starts the job
with the highest score. A score of zero means "do not start".

### The model

Work is of two kinds. `age` is the time since the reference time `ref`.

- **Request.** Fields: weight `I`, due time `D`, expiry `E`, ratio `r`.
  Its value falls with the age of its start, and it is zero from `E`.
  `value(j, age)` in `model.py` is the function.
  - The early loss is `f = r × D ÷ (E − D + r × D)`.
  - The slope before `D` is `I × f ÷ D`.
- **Refresh.** Fields: weight `K`, `D`, end `C`. Stale data does harm
  `K × ((age − D) ÷ (C − D))²`. `harm(j, age)` is the function.
  - `D = 0`: the age counts from the last success. A late refresh makes
    the next refresh late too.
  - `D > 0`: the source publishes each `D` milliseconds. A late refresh
    does not move the next publication.

The cost of a policy for each unit of time is the request value that is
lost plus the harm that accrues. Lower is better.

### The reference simulation

`sim.ts` in this folder is a simulation of a pool of slots. `README.md`
in this folder states its rules and findings. Read "The rules" and
findings 4, 7, 8, 14 and 16 before you start.

- Run: `node --experimental-strip-types sim.ts [flags] [name filters]`.
- Rule E in `sim.ts` is the best rule for sources with `D = 0`. It has a
  keep test for a request and a start test for a refresh.
- Rule M is a port of the candidate. Rule N is M with a price.
- `sim.ts` uses time units, not milliseconds. A source there has the
  fields `w` and `size`, and its harm is `w × age² ÷ 2`. So
  `w ÷ 2 = K ÷ C²`.

### The price

Several rules need a price `P`: the cost of one slot for one unit of
time. In `sim.ts`, `bound(sc).price` gives it from the arrival rates and
the weights. How a real scheduler learns `P` is an open question. Do
not solve it in these tasks. Use the given price where a task needs one.

## Task A: the start test for a refresh

### Purpose

A refresh cannot be stopped after it starts. When refreshes hold the
last free slots, the requests that arrive next must wait. The start
test lets a refresh start only when its harm is above the cost of that
waiting. It keeps a reserve of slots for requests, and the reserve
grows with the request load.

### The rule

A refresh with `D = 0` may start only when:

```
harm(j, age) > waiting_caused(size, held)
```

- `age` is the age at the moment of the decision, not at completion.
- `size` is the estimated duration of the refresh.
- `held = refreshes that run now + 1`. The 1 is this refresh.
- `avail = slots − held`: the slots that remain for requests.

Three values describe the request load. The caller gives them or
estimates them from recent arrivals:

- `rate`: requests that arrive for each unit of time, over all classes.
- `load = Σ over classes of (rate of class × size of class)`. It is the
  mean count of slots that requests want. It has no unit.
- `cost_rate`: the mean of `I × f ÷ D` over the classes, weighted by
  the rate of each class. It is the value that one request loses for
  each unit of time that it waits before its due time.

Then:

```
if avail >= 1:
    waiting_caused = cost_rate × poisson_excess(load, avail) × size
else:
    slack = max(0.1, 1 − load ÷ max(1, avail + 1))
    waiting_caused = cost_rate × rate × size² ÷ (2 × slack)
```

`poisson_excess(rho, k)` is the mean of `max(0, N − k)` for a Poisson
`N` with the mean `rho`:

```python
def poisson_excess(rho, k):
    p = exp(-rho)
    below = 0.0          # sum over n <= k of (k - n) × p(n)
    for n in range(k + 1):
        below += (k - n) * p
        p *= rho / (n + 1)
    return rho - k + below
```

Meaning of the two cases:

- **`avail ≥ 1`.** Requests still have slots. The count of requests
  above those slots at a moment is `poisson_excess`. Each waits for the
  duration of the refresh.
- **`avail ≤ 0`.** The refresh takes the last slot. `rate × size`
  requests arrive during it and each waits `size ÷ 2` on average. The
  division by `slack` adds the time that the queue needs to empty.

The functions `waitingCaused`, `poissonExcess` and `demand` in `sim.ts`
are the reference. Port them. Do not write a new derivation.

### Where it goes in the candidate

1. Add to `Context` in `model.py`: `refreshes_running: int`,
   `request_rate: float`, `request_load: float`,
   `request_cost_rate: float`. Give each a default that turns the test
   off, so that present callers still work.
2. Add `waiting_caused` and `poisson_excess` to `model.py`.
3. Apply the test in `policies/combined.py`, in `score`, before the
   blend. When the test fails, return `0.0`. Do not change the score
   when the test passes.
4. Apply it to a refresh with `D = 0` only. Add a parameter that also
   applies it to a refresh with `D > 0`, with the default off. For
   `D > 0` the left side is the harm that a start now avoids before the
   next publication, not `harm(j, age)`.

### What the test replaces

A rank with a price makes a refresh wait until
`delay_rate(j, age, price) > 0`. The start test replaces that check. Do
not apply both checks.

- Keep the price inside the rank: `delay_rate(j, age, price)` stays the
  score of a `D = 0` refresh when the caller gives a price.
- Start the refresh when the start test passes, also when that score is
  zero or negative, if no request has a higher score. A score of zero
  means "do not start" in the candidate, so return a small positive
  number in that case.
- Do not add `price × size` to the right side of the test. That form
  was worse in every exact case.

### Forms that failed

Do not use these as a replacement. They are recorded in `README.md`.

- A cost rate of `I ÷ E` in place of `I × f ÷ D`: up to 31% above the
  bound, against 1% to 6%.
- The value that each request loses by its own value function for its
  expected wait (rules K and L): worse in 13 of 20 scenarios.
- A fixed limit on the slots that refreshes hold: good where requests
  are costly, and 10% worse where requests are cheap.

### Checks

1. **Unit tests.**
   - `poisson_excess(rho, 0) == rho`.
   - `poisson_excess` falls when `k` grows, and it is never negative.
   - `waiting_caused` grows when `held` grows, for a fixed size.
   - With a request rate of zero, every refresh with harm above zero
     passes.
2. **Port to `sim.ts`.** Add a rule "O. N with the start test": the
   candidate's score with the price, and the start test of rule E.
   `candidatePolicy` is the function to extend.
3. **Run** `node --experimental-strip-types sim.ts --candidate`, with
   rule O added to the list that `--candidate` selects.
4. **Expected result.** Rule O is at or below rule N in most scenarios,
   by 1 to 4 points for 8 and 32 slots. Rule O does not have a keep
   test for a request, so it stays above rule E where expiries are
   short. If rule O is worse than rule N in more than 3 of 20
   scenarios, stop and report. Do not tune the formula to pass.
5. **Calendar sources.** Run `--candidate --calendar` with the test on
   and off for `D > 0`. Report both. The test was mixed there: it costs
   45 points in one scenario with 32 slots.

### Report

- The table of rules N, O and E for the 20 scenarios, as percent above
  the lower bound, with the spread of the seeds.
- Each scenario in which O is worse than N.
- The estimate that you used for `rate`, `load` and `cost_rate`. State
  if they are the true values of the scenario or estimates from
  arrivals. If you add an estimate from arrivals, report both.

## Task B: test the token bid and the blend

### Purpose

`sim.ts` has no token bucket. So three parts of the candidate have no
test: `policies/queue_bid.py`, `policies/renewal_value.py`, and the
blend in `policies/combined.py`. Two properties of those parts look
wrong, and nobody has measured their effect. Measure it. Do not assume
that they are wrong.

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

Write these as tests against the present code. Each is expected to
fail. Report the size of each failure.

- **Continuity in `D`.** Take one refresh with `D = 0`. Make copies
  with `D = 10⁻⁶ × C`, `10⁻³ × C` and `10⁻² × C`, the same `K`, `C` and
  `size`, and the same time since the last delivered data. Compute the
  score of each from `combined.score` for three values of `refill`:
  zero, half of `size ÷ slots`, and twice `size ÷ slots`. Report the
  ratio of each score to the score at `D = 0`.
- **One scale in a decision.** Take two requests that differ only in
  size, by a factor of 4, and one refresh. For a `refill` between the
  two values of `size ÷ slots`, compute the three scores. Then move
  `refill` across that range in 20 steps. Report each step at which
  the order of the three jobs changes.

### Step 2: a simulation with a bucket

Extend `sim.ts`, or write a simulation in Python beside the candidate.
State which you chose and why. Requirements:

- **Two resources.** A job starts only when a slot is free and the
  bucket has a token. Each job takes one token. The bucket gains one
  token each `refill` time units, to a capacity `B`.
- **`Context`.** Give the candidate true values: `wait` as the mean
  time between starts over a recent window, `refill`, `slots`,
  `queued` and `queued_work` from the queue.
- **Scenarios.** Vary these, one at a time from a middle case:
  - `refill ÷ (mean size ÷ slots)`: 0, 0.25, 0.5, 1, 2, 4. At 0 the
    bucket never binds. At 4 the slots never bind.
  - Slots: 2, 8, 32.
  - Request load: 0.3, 0.9, 1.2 of the binding resource.
  - Sizes: all equal, and a mix that differs by a factor of 8. The mix
    is the case that the blend for each job affects.
  - Sources: `D = 0` only, `D > 0` only, and both. Add a case in which
    half of the sources have `D = 0` and half have `D = 0.01 × C`, with
    all other fields equal.
  - Bucket capacity `B`: 1, and 10.
- **Seeds.** At least 3 for each scenario. Report the spread.
- **Length.** Long enough that the spread of the seeds is under 3% in
  the middle case. Remove a warm-up period.

### Step 3: the variants to compare

| Name | Change from the candidate |
| --- | --- |
| C0 | None |
| C1 | The `D = 0` token bid uses the form of `D > 0`: `delay_rate(j, t) × wait ÷ cost` |
| C2 | The `D > 0` token bid uses the form of `D = 0`: the harm that a start now removes, `÷ cost` |
| C3 | One blend fraction for a decision: `refill ÷ (mean size of the jobs that wait ÷ slots)`, limited to 0 to 1 |
| C4 | One blend fraction from the state: 1 when the bucket is empty or has fewer tokens than free slots, and 0 in the other case |
| C5 | The better of C1 and C2, with the better of C3 and C4 |
| S | The slot bid alone (`policies/index.py`) |
| T | The token bid alone (`policies/queue_bid.py`) |

S and T are the controls. If the blend is of use, C0 must beat both S
and T in the scenarios in which both resources bind.

Give every variant the same price, or no price. Do not mix. The price
is not the subject of this task.

### Step 4: a reference

A variant that beats another variant can still be far from the best
policy. Give at least one of these references.

- **A lower bound.** Relax both limits so that each holds on average
  only: the mean count of busy slots is at most `slots`, and the mean
  rate of starts is at most `1 ÷ refill`. Each limit has a price.
  `bound`, `relaxedCost` and `sourceCost` in `sim.ts` do this for the
  slots alone. Extend them with the second price, and find the two
  prices that give the highest bound.
- **The best policy of a very small case.** `mdp.py` in this folder
  solves a model that is given as states, actions and steps.
  `slots_model.py` shows how to state one. Add the count of tokens to
  the state. Keep the model small: 1 or 2 slots, 2 sources, whole time
  steps, a bucket capacity of 2.

The bound is loose for few slots and for bursts of publications. Say
so where it applies. Do not read a large gap to the bound as a fault of
the rule without a second reference.

### Report

- The results of Step 1, as numbers.
- One table for each scenario: cost, percent above the reference, and
  the spread of the seeds, for C0 to C5, S and T.
- An answer to each of these questions, with the scenarios that
  support it:
  1. Does the blend (C0) beat S and T where both resources bind?
  2. Does the scale change at `D = 0` cost anything? Compare C0 with C1
     and C2 in the case with half of the sources at `D = 0.01 × C`.
  3. Does one fraction for a decision (C3 or C4) beat the fraction for
     each job (C0) in the scenarios with mixed sizes?
  4. Which variant do you recommend, and what does it cost against the
     reference?
- The limits of the test: what the simulation does not model.

## Rules for both tasks

- **Do not tune a formula until a test passes.** Report a result that
  does not agree with this file. A wrong expectation in this file is a
  useful result.
- **Report measurements with their conditions:** scenario, seeds,
  length of the run, and the reference.
- **Do not change the candidate's rank for a request.** Its lookahead
  for a wait of exponential length is a part that works.
- **Do not edit `queue-aware-admission.md` or
  `admission-model-sketch.md`.** Put new scripts and result files in
  this folder, with a line for each in the table of `README.md`.
- **Write prose in simplified technical English,** as the rest of this
  folder does.
