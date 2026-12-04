# Checks of the ideal model

These scripts test the rules of "A frame: value as a function of start
time" in `../admission-model-sketch.md`. They are not part of a package.
Each script prints the tables in its `results-*.md` file.

| Script | Method | What it varies | Run |
| --- | --- | --- | --- |
| `slots_model.py` | Exact solution | Sizes, slot counts, harm levels | `python3 slots_model.py > results-slots.md` |
| `deadline_model.py` | Exact solution | Due times and expiries | `python3 deadline_model.py > results-deadline.md` |
| `refresh_d_model.py` | Exact solution | A source that publishes on a schedule | `python3 refresh_d_model.py > results-refresh-d.md` |
| `sim.ts` | Simulation, with a lower bound | All of these together, 2 to 32 slots | `node --experimental-strip-types sim.ts > results-sim.md` |
| `sim.ts --rollout` | Simulation, with a planner | The cases with 2 slots | `node --experimental-strip-types sim.ts --rollout > results-planner.md` |

| `sim.ts --start-tests` | Simulation, with a lower bound | The forms of the start test | `node --experimental-strip-types sim.ts --start-tests > results-start-test.md` |
| `sim.ts --candidate` | Simulation, with a lower bound | The "combined scheduler" candidate against the rules | `node --experimental-strip-types sim.ts --candidate > results-candidate.md` |
| `sim.ts --prices` | Simulation, with a lower bound | The source of the price | `node --experimental-strip-types sim.ts --prices > results-prices.md` |
| `sim.ts --added` | Simulation, with a lower bound | A second form of the start test | `node --experimental-strip-types sim.ts --added > results-start-test-added.md` |
| `sim.ts --calendar` | Simulation, with a lower bound | Sources that publish on a schedule, 2 to 32 slots | `node --experimental-strip-types sim.ts --calendar > results-calendar.md` |
| `sim.ts --calendar --rollout` | Simulation, with a planner | The schedule cases with 2 slots | `node --experimental-strip-types sim.ts --calendar --rollout "2 slots" > results-calendar-planner.md` |

`mdp.py` is the solver that the two Python scripts share. The Python
scripts need `numpy`. Each run takes 5 to 10 minutes.

## The two references

- **The best policy.** The exact scripts state the model as a table of
  states and find the best decision for each state, by relative value
  iteration. No rule can do better in that model. This works only for a
  very small model.
- **The lower bound.** The simulation compares each rule with the cost
  of a relaxed problem, in which the limit on the slots holds on average
  only. No policy can cost less. The bound ignores the waiting that
  random arrivals cause, so it is loose for a pool with few slots.

- **The planner.** At each decision, the planner tries each of a few
  choices, simulates 25 time units ahead with a rule, and takes the
  cheapest choice. It draws its own arrivals, so it does not know the
  future. If the planner gains little over the rule, the rule is near
  the best that a search of one step can find.

## The rules

- **Net rate of a refresh.** `(harm − price × size) ÷ (age × size)`, with
  `harm = w × age² ÷ 2`. It is the net cost of a delay of the refresh,
  for each unit of room.
- **Loss rate of a request.** The value that the request loses over a
  window of waiting, divided by the window and by the size.
- **Keep test.** A request starts only while its value is above
  `price × size`.
- **Start test.** A refresh starts only when its harm is above the cost
  of the waiting that it causes to requests. That cost depends on the
  slots that refreshes hold: it is near zero while free slots remain for
  the requests, and it grows with the square of the size when the
  refresh takes the last slot. The cost rate of a waiting request in it
  is the loss rate before the due time.
- **Every source has `D = 0`,** except in `refresh_d_model.py`: stale
  data costs from the start of the age, and a late refresh makes the
  next one late too. The net rate holds for that kind only.
- **The price** comes from the relaxed problem, except where a table
  says "fitted" or "learned".

## Findings

1. **The net rate of a refresh compares well with the loss rate of a
   request.** With sizes of 1 to 3 and weights that differ by 100 times,
   the rule is 0.1% to 3% above the best policy in most cases, and 7% in
   one. One case is 26% above: the best period of a source is under two
   call times there, and the model has whole time steps.
2. **A rank of all work by the slope is poor in every model:** 26% to
   several times above the best policy, and 31% to 89% above the bound.
3. **Rank ÷ size is not settled.** The rank with and without the
   division differ by 4 points or less, in both directions.
4. **Several slots with long refreshes need a reserve, and the start
   test gives it.** With costly requests and refreshes of 4 steps, the
   rank alone is 17% above the best policy. With the start test it is
   1.4% (two slots) and 6.5% (three slots). In the ten other exact
   cases the start test changes the result by 2 points at most. A fixed
   limit on the slots that refreshes hold also gives 1.4%, but it costs
   10% where requests are cheap. A start test that also adds the price
   of the room is worse in every case.
5. **A request that can expire needs a longer lookahead.** With one
   slot, the loss of the next step as the rank is 4% above the best
   policy at light load, and 25% to 50% near the limit and in overload.
   The mean loss over a window near the time to the expiry is 0% to 3%
   above the best policy in all nine cases. The window acts as a scale
   between a request and a refresh, and it was fitted, as was the price.
   **The keep test gives most of that gain for a ramp.** With the keep
   test, a window of one step is 2% to 5% above the best policy in five
   of the six cases with a ramp, and 9% in one. A window of 6 steps
   gives the same result with and without the keep test. In two of the
   three cases with a cliff, the keep test does not help a window of
   one step (about 14% above), and the long window is still necessary.
6. **"Requests always first" fails when the requests can fill the
   pool.** The refreshes then never run.
7. **In the simulation, the keep test matters most.** With it, the rule
   is 2% to 9% above the bound for 8 and 32 slots, in all loads from 0.3
   to 1.2. Without it, the rule is 5% to 26% above. For 2 slots the rule
   is 14% to 24% above the bound, and the bound is loose there.
8. **The start test helps in the simulation too.** It lowers the cost in
   17 of 18 scenarios, by 0.1 to 4 points. The rule is then 1% to 6%
   above the bound for 8 and 32 slots. A start test with a higher cost
   rate for a waiting request (importance ÷ expiry) is worse: up to 31%
   above the bound.
   **A start test that uses the value function of each request is not
   better.** The start test prices all waiting at the loss rate before
   the due time. Rule K replaces that with the value that each request
   loses for its expected wait, from the same queue model
   (`results-start-test.md`). K is better in 5 of 20 scenarios, by 1.2
   points at most, and worse in 13. It is 5 to 8 points worse with
   short expiries and 8 slots, with 128 sources, and with 32 slots.
   Rule L also counts the requests that wait now, and it equals K. A
   probable cause: the queue model counts too little waiting, and the
   value function limits the loss of a long wait, so K starts a refresh
   too easily. This cause is not tested.
9. **For 2 slots, most of the gap to the bound is the bound.** The
   planner gains 1.5% at most over the rule with the keep test and the
   start test, in four scenarios.
10. **With expiries a few call times away, the gap to the bound grows:**
    33% to 35% for 2 slots, 18% to 21% for 4 slots, 7% to 10% for 8
    slots. The planner gains 1.5% at most for 2 slots, so the rule is
    not the main cause there.
11. **The window of the lookahead has no effect in the simulation,**
    with far and with near expiries. A request there almost always
    ranks above a refresh, and requests start as soon as a slot is free.
    The window matters in the exact model with one slot, where a request
    and a refresh are close in rank.
12. **A learned price costs 0 to 22 points more than the price from the
    bound.** The learning rule is a first attempt.

13. **A source that publishes on a schedule needs another rule.** A
    late refresh there does not move the next publication. Two parts
    work together: rank by the cost rate, as a request, and start only
    while the harm that the refresh avoids before the next publication
    is above a price. With a fitted price this is 1% to 3% above the
    best policy in five of six cases, and 13% in a case with far too
    much work. The cost rate alone is 5% to 600% above. The net rate of
    the other kind is 7% to 56% above.

14. **In the simulation, a source on a schedule needs a rule that
    skips publications.** `results-calendar.md` has 28 scenarios.
    - The net rate of the other kind (rule R) is the worst rule in 26
      scenarios. The cost rate with no skip (S0) is 15% to 570% above
      the bound, except at light load with 32 slots.
    - "Skip by the best cycle" (V0) takes each `k`-th publication of a
      source, with `k` from the price. A keep test at 0.25 × the price
      (S0.25) is close to it. A keep test at the full price is worse,
      so the price of the small exact model does not transfer.
    - Publications spread in time, 32 slots: 1.5% above the bound at
      light load. The best rule in the three other scenarios is 20% to
      26% above.
    - Publications spread in time, 8 slots: the best rule is 9% to 65%
      above. With both kinds of source, V0 is 12% above.
    - All sources publish together: 53% to 220% above for 8 and 32
      slots.
    - 2 slots: 80% to 430% above.
    - The start test (U, W) helps in some scenarios and hurts in
      others. With 32 slots, load 0.9 and light demand it gives 71%
      against 27%.
15. **The bound is loose for a schedule.** It assumes a refresh at the
    moment of each publication, with no waiting. A burst of
    publications makes that impossible. The planner on the 2-slot
    scenarios gains up to 25% in the light scenarios and nothing clear
    in the others, and its runs are short and differ much between
    seeds. So the distance from the best policy is not known here.

16. **The "combined scheduler" candidate, as a score alone, is 44% to
    100% above the bound for sources with `D = 0`.** Rule M is a port
    of its score for a pool of slots (`results-candidate.md`). The
    candidate has no price, so every source with `D = 0` is always
    worth a start, and refreshes fill the pool. Rule N passes the price
    that its `delay_rate` accepts: 5% to 12% above the bound for 8 and
    32 slots with far expiries and 4 sources for each slot, against 1%
    to 6% for rule E. N is 22% to 33% above with short expiries or many
    sources, where the keep test matters. For sources on a schedule
    (`results-candidate-calendar.md`), M is close to the cost rate with
    no skip (S0). The port covers the score only: the time to the next
    start is a constant here, and the token bucket part is not tested.

17. **The start test needs the keep test.** Without the keep test, the
    start test does not help: rule P is better than rule A in 7 of
    20 scenarios, by 1.2 points at most, and worse in 11, by up to 5
    points (`results-prices.md`). The candidate with the
    price and the start test (rule O) is worse than with the price
    alone (rule N) in 9 of the 12 main scenarios, by 0.3 to 6 points.
18. **The start test can fall when refreshes hold more slots.** Its two
    cases use different models, and a short refresh that takes the last
    slot can cost less than one that leaves a slot. Rule U counts only
    the waiting that the loss of one slot adds, and it cannot fall
    (`waitingAdded`, `results-start-test-added.md`). U is better than
    rule E in 5 of 20 scenarios, by 2 points at 32 slots. It is worse
    in 15, mostly by under 1 point, and by 1 to 3 points with short
    expiries.
19. **A price from estimated rates is as good as the price from true
    rates.** Rules Q and R estimate the arrival rate of each class from
    the arrivals, with a window of 100 or 1000 time units, and solve
    the relaxed problem again each 5 time units. They are within 0.5
    points of rule E in most of the 20 scenarios, 1.7 points worse at
    most, and up to 1.6 points better. The rules know the fields of
    each class and of each source, and the arrival rates are constant.
20. **The Balance price works only near and above full load.** With the
    start test (rule T) it is within 2 points of rule E at loads of 0.9
    and 1.2, and 4 to 12 points worse at loads of 0.3 and 0.6 with 8
    and 32 slots. With many sources it is 45% above the bound. With no
    start test (rule S) it is 7% to 44% above. Its top value is the
    highest importance for each unit of room, and it was not tuned.

## Limits

- The exact models have one to three slots, two sources, and whole time
  steps.
- The price is known or fitted in most rows. Only one rule learns it.
- The sizes are fixed and known. No call fails. No batch exists.
- The arrival rates are constant: no daily cycle.
- The scale of the harm against the importance in the simulation is a
  choice of the scenario.
- The planner looks one decision ahead. It can miss a gain that needs a
  plan of several decisions. It ran for 2 slots only.
- The start test is checked against the best policy in 12 small cases
  and against the bound in 18 scenarios. Its form came from those cases.
