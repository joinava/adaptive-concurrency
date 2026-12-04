# Checks of the ideal model

These scripts test the rules of "A frame: value as a function of start
time" in `../admission-model-sketch.md`. They are not part of a package.
Each script prints the tables in its `results-*.md` file.

| Script | Method | What it varies | Run |
| --- | --- | --- | --- |
| `slots_model.py` | Exact solution | Sizes, slot counts, harm levels | `python3 slots_model.py > results-slots.md` |
| `deadline_model.py` | Exact solution | Due times and expiries | `python3 deadline_model.py > results-deadline.md` |
| `sim.ts` | Simulation, with a lower bound | All of these together, 2 to 32 slots | `node --experimental-strip-types sim.ts > results-sim.md` |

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

## The rules

- **Net rate of a refresh.** `(harm − price × size) ÷ (age × size)`, with
  `harm = w × age² ÷ 2`. It is the net cost of a delay of the refresh,
  for each unit of room.
- **Loss rate of a request.** The value that the request loses over a
  window of waiting, divided by the window and by the size.
- **Keep test.** A request starts only while its value is above
  `price × size`.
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
4. **Several slots with long refreshes need a reserve, and the rule for
   it is open.** With costly requests and refreshes of 4 steps, the rank
   alone is 17% above the best policy. A limit on the slots that
   refreshes hold gives 1.4% (two slots) and 4.6% (three slots). The
   same limit costs 10% where requests are cheap. A test of the gain
   against the waiting caused gives 7% to 19%, so it is no answer yet.
5. **A request that can expire needs a longer lookahead.** With one
   slot, the loss of the next step as the rank is 4% above the best
   policy at light load, and 25% to 50% near the limit and in overload.
   The mean loss over a window near the time to the expiry is 0% to 3%
   above the best policy in all nine cases. The window acts as a scale
   between a request and a refresh, and it was fitted, as was the price.
6. **"Requests always first" fails when the requests can fill the
   pool.** The refreshes then never run.
7. **In the simulation, the keep test matters most.** With it, the rule
   is 2% to 9% above the bound for 8 and 32 slots, in all loads from 0.3
   to 1.2. Without it, the rule is 5% to 26% above. For 2 slots the rule
   is 14% to 23% above the bound, and the bound is loose there.
8. **A learned price costs 0 to 19 points more than the price from the
   bound.** The learning rule is a first attempt.
9. **The window of the lookahead had no effect in the simulation.** The
   expiries there are far against the waits.

## Limits

- The exact models have one to three slots, two sources, and whole time
  steps.
- The price is known or fitted in most rows. Only one rule learns it.
- The sizes are fixed and known. No call fails. No batch exists.
- The arrival rates are constant: no daily cycle.
- The scale of the harm against the importance in the simulation is a
  choice of the scenario.
- A planner that improves on a rule (rollout) is not built. It would
  show how much of the gap to the bound is the rule.
