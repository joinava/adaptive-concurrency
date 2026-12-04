"""Check 1: sizes, slot counts and harm levels.

The model:
- `m` slots. A call of size `s` holds one slot for `s` time steps. A call cannot stop early.
- Requests arrive at random: one with probability `p` in each step. A request that waits
  costs `c` in each step until it starts. Every request has the size `sR`.
- Each refresh source `i` has a weight `w` and a size `s`. Stale data costs `w * age` in
  each step, so the harm grows with the square of the age. The age is the time since the
  start of the last refresh. It is set when that refresh ends.
- In each step, the policy chooses which idle sources start a refresh. Waiting requests
  take the other free slots.
"""
import itertools
import math
import sys
from multiprocessing import Pool

from mdp import Compiled


class SlotsModel:
    def __init__(self, m, p, c, sR, sources, H, N):
        self.m, self.p, self.c, self.sR, self.sources, self.H, self.N = m, p, c, sR, sources, H, N

    def initial(self):
        k = len(self.sources)
        return ((1,) * k, (0,) * k, 0, (0,) * (self.sR - 1))

    def free(self, s):
        _, rems, _, run = s
        return self.m - sum(1 for r in rems if r > 0) - sum(run)

    def actions(self, s):
        _, rems, _, _ = s
        idle = [i for i, r in enumerate(rems) if r == 0]
        free = self.free(s)
        return [sub for k in range(0, min(free, len(idle)) + 1) for sub in itertools.combinations(idle, k)]

    def step(self, s, starts):
        ages, rems, n, run = s
        k = min(n, self.free(s) - len(starts))
        cost = self.c * (n - k) + sum(w * a for (w, _), a in zip(self.sources, ages))
        new_ages, new_rems = [], []
        for i, (_, size) in enumerate(self.sources):
            r = size if i in starts else rems[i]
            if r > 0:
                r -= 1
                new_ages.append(size if r == 0 else min(ages[i] + 1, self.H[i]))
            else:
                new_ages.append(min(ages[i] + 1, self.H[i]))
            new_rems.append(r)
        if self.sR > 1:
            run = run[1:] + (0,)
            run = run[:-1] + (run[-1] + k,)
        n1 = n - k
        base = (tuple(new_ages), tuple(new_rems))
        return cost, [(1 - self.p, base + (n1, run)), (self.p, base + (min(n1 + 1, self.N), run))]


def price(m, p, sR, sources):
    """The price of one slot for one step, from the relaxed problem: the room that the
    refreshes use at their best periods equals the room that the requests leave."""
    room = m - p * sR
    root = sum(math.sqrt(s * w / 2) for w, s in sources) / room
    P = root * root
    return P, [math.sqrt(2 * P * s / w) for w, s in sources]


def make_rule(model, req_rank, src_rank, need_positive=False, cap=None, soft=False, gate=None):
    """Sources that rank above a request start first. Then the requests take slots. Then the
    other sources take what remains. `need_positive`: a refresh starts only with a rank
    above zero. `cap`: the most slots that refreshes hold at one time. `soft`: a source
    that ranks above a request can pass the cap. `gate(i, age, slots that refreshes hold
    after the start)`: a further test that a start must pass."""

    def rule(s, acts):
        ages, rems, n, _ = s
        slots = model.free(s)
        cands = sorted(((src_rank(i, ages[i]), i) for i, r in enumerate(rems) if r == 0), reverse=True)
        chosen = []
        low = []
        running = sum(1 for r in rems if r > 0)
        room = (lambda: True) if cap is None else (lambda: running + len(chosen) < cap)
        ok = (lambda i: True) if gate is None else (lambda i: gate(i, ages[i], running + len(chosen) + 1))
        for rank, i in cands:
            if rank <= req_rank and (n > 0 or soft):
                low.append((rank, i))
            elif slots > 0 and (soft or room()) and ok(i) and (rank > 0 or not need_positive):
                chosen.append(i)
                slots -= 1
        slots -= min(n, slots)
        for rank, i in low:
            if slots > 0 and room() and ok(i) and (rank > 0 or not need_positive):
                chosen.append(i)
                slots -= 1
        return tuple(sorted(chosen))

    return rule


def waiting_caused(m, p, c, sR, size, held):
    """The cost of the waiting that one more refresh causes. `held` counts the slots that
    refreshes hold after the start. The call blocks for `size - 1` further steps."""
    span = size - 1
    if span <= 0:
        return 0.0
    avail = m - held
    if avail <= 0:
        # No slot is left for requests. The backlog grows for the whole call and then drains.
        slack = max(0.1, 1 - p * sR / max(1, m - held + 1))
        return c * p * span * span / (2 * slack)
    # The requests in service follow a binomial law. Count those above the slots left.
    excess = sum(math.comb(sR, k) * p**k * (1 - p) ** (sR - k) * (k - avail) for k in range(avail + 1, sR + 1))
    # More than one request can also be in service at one time when requests queue.
    return c * excess * span


def make_start_test_rule(model, req_rank, src_rank, gain, cost):
    """Order by rank, as `make_rule`. A refresh starts only when `gain(i, age)` is above
    `cost(i, slots that refreshes hold after the start)`."""

    def rule(s, acts):
        ages, rems, n, _ = s
        slots = model.free(s)
        running = sum(1 for r in rems if r > 0)
        idle = sorted(((src_rank(i, ages[i]), i) for i, r in enumerate(rems) if r == 0), reverse=True)
        chosen = []
        waiting = n
        for rank, i in idle:
            if slots <= 0:
                break
            if waiting > 0 and rank <= req_rank:
                take = min(waiting, slots)
                waiting -= take
                slots -= take
                if slots <= 0:
                    break
            if gain(i, ages[i]) > cost(i, running + len(chosen) + 1):
                chosen.append(i)
                slots -= 1
        return tuple(sorted(chosen))

    return rule


def run_case(case):
    name, m, p, c, sR, sources = case
    P, T = price(m, p, sR, sources)
    H = [int(max(12, 3.5 * t + 2 * s + 6)) for t, (_, s) in zip(T, sources)]
    N = 24
    model = SlotsModel(m, p, c, sR, sources, H, N)
    comp = Compiled(model)
    best, _ = comp.solve()
    w = [x[0] for x in sources]
    sz = [x[1] for x in sources]
    net = lambda i, h: (w[i] * h * h / 2 - P * sz[i]) / (h * sz[i])
    rules = {
        "slope, per unit of room": make_rule(model, c / sR, lambda i, h: w[i] * h / sz[i]),
        "requests first, then harm": make_rule(model, math.inf, lambda i, h: w[i] * h * h / (2 * sz[i])),
        "net rate, per unit of room": make_rule(model, c / sR, net),
        "net rate, start only above zero": make_rule(model, c / sR, net, need_positive=True),
        "net rate, not divided by size": make_rule(model, c, lambda i, h: (w[i] * h * h / 2 - P * sz[i]) / h),
        "net rate w*(h-T*), per unit of room": make_rule(model, c / sR, lambda i, h: w[i] * (h - T[i]) / sz[i]),
    }
    rules["net rate at the age one step ahead"] = make_rule(model, c / sR, lambda i, h: net(i, h + 1))
    harm = lambda i, h: w[i] * h * h / 2
    caused = lambda i, held: waiting_caused(m, p, c, sR, sz[i], held)
    rules["net rate, start when the harm is above the waiting caused"] = make_start_test_rule(
        model, c / sR, net, harm, caused
    )
    rules["net rate, start when the harm is above the price and the waiting caused"] = make_start_test_rule(
        model, c / sR, net, harm, lambda i, held: P * sz[i] + caused(i, held)
    )
    if m > 1:
        rules["net rate, refreshes hold at most m-1 slots"] = make_rule(model, c / sR, net, cap=m - 1)
        load = math.ceil(p * sR - 1e-9)

        def gate(i, h, held):
            # The gain of the refresh against the waiting that it causes. While the
            # refreshes hold `held` slots, the requests lack `short` slots. Their backlog
            # then grows for the `sz[i]` steps of the call.
            short = max(0.0, p * sR - (m - held))
            waiting = c * (short / sR) * sz[i] ** 2 / 2
            return w[i] * h * h / 2 - P * sz[i] > waiting

        rules["net rate, with a test of gain against the waiting caused"] = make_rule(model, c / sR, net, gate=gate)
        rules[f"net rate, reserve {load} for requests, passed by a higher rank"] = make_rule(
            model, c / sR, net, cap=m - load, soft=True
        )
        rules["requests first, then harm, at most m-1 slots"] = make_rule(
            model, math.inf, lambda i, h: w[i] * h * h / (2 * sz[i]), cap=m - 1
        )
    lines = [
        f"## {name}",
        f"slots={m} p={p} c={c} request size={sR} sources (weight, size)={sources}",
        f"states={len(comp.states)} price={P:.2f} best periods={[round(t, 2) for t in T]} best policy cost={best:.4f}",
        "",
        "| Rule | Cost | Above the best policy |",
        "| --- | --- | --- |",
    ]
    for label, rule in rules.items():
        g, _ = comp.solve(policy=comp.policy_of(rule))
        note = " (the grid limits this cost)" if g > 1.5 * best else ""
        lines.append(f"| {label} | {g:.4f} | {100 * (g / best - 1):.2f}%{note} |")
    return "\n".join(lines) + "\n"


CASES = [
    # name, slots, p, c, request size, sources (weight, size)
    ("Base: one slot, all sizes 1", 1, 0.5, 3, 1, [(1, 1), (9, 1)]),
    ("Harm levels: weights 1 and 100", 1, 0.4, 5, 1, [(1, 1), (100, 1)]),
    ("Harm levels: weights 1 and 100, cheap requests", 1, 0.4, 0.5, 1, [(1, 1), (100, 1)]),
    ("Sizes: one source has size 3", 1, 0.3, 3, 1, [(1, 3), (4, 1)]),
    ("Sizes: both sources have size 2", 1, 0.3, 3, 1, [(1, 2), (4, 2)]),
    ("Sizes: the heavy source is large", 1, 0.3, 3, 1, [(1, 1), (6, 3)]),
    ("Sizes: requests have size 2", 1, 0.25, 4, 2, [(1, 1), (4, 1)]),
    ("Sizes: costly requests, large refreshes", 1, 0.3, 20, 1, [(1, 3), (2, 3)]),
    ("Two slots, sizes 2", 2, 0.8, 3, 1, [(1, 2), (4, 2)]),
    ("Two slots, large refreshes, costly requests", 2, 0.9, 20, 1, [(1, 4), (3, 4)]),
    ("Two slots, requests of size 2", 2, 0.6, 6, 2, [(1, 2), (4, 1)]),
    ("Three slots, large refreshes, costly requests", 3, 0.9, 20, 2, [(1, 4), (3, 4)]),
]

if __name__ == "__main__":
    only = sys.argv[1:]
    cases = [c for c in CASES if not only or any(o in c[0] for o in only)]
    with Pool(4) as pool:
        for text in pool.imap(run_case, cases):
            print(text, flush=True)
