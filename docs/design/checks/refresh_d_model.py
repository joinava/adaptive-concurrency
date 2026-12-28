"""Check 4: a refresh of a source that publishes on a schedule (`D` above zero).

The model has one slot, calls of one time step, requests that arrive with probability
`p` in each step and cost `c` for each step that they wait, and two refresh sources.

A source publishes every `period` steps. The data is stale from the first publication
that we lack. Stale data costs `w * (steps since that publication)` in each step. A
refresh gets the latest data. A late refresh does not move the next publication.
"""
import math
import sys
from multiprocessing import Pool

from mdp import Compiled

N = 24  # the most requests that wait


class CalendarModel:
    """A source is ("cur", phase) while it holds the latest data, or ("stale", a)."""

    def __init__(self, p, c, sources, H):
        self.p, self.c, self.sources, self.H = p, c, sources, H  # sources: (w, period)

    def initial(self):
        return (tuple(("cur", 0) for _ in self.sources), 0)

    def actions(self, s):
        return (["request"] if s[1] > 0 else []) + list(range(len(self.sources)))

    def step(self, s, a):
        srcs, n = s
        k = 1 if a == "request" else 0
        cost = self.c * (n - k) + sum(w * x[1] for (w, _), x in zip(self.sources, srcs) if x[0] == "stale")
        new = []
        for i, ((_, period), (kind, v)) in enumerate(zip(self.sources, srcs)):
            phase = v if kind == "cur" else (v - 1) % period
            if kind == "cur" or a == i:
                nxt = (phase + 1) % period
                new.append(("stale", 1) if nxt == 0 else ("cur", nxt))
            else:
                new.append(("stale", v + 1 if v + 1 <= self.H else v + 1 - period))
        new = tuple(new)
        return cost, [(1 - self.p, (new, n - k)), (self.p, (new, min(n - k + 1, N)))]


def pick(ranks, n, req_rank):
    """`ranks`: (rank, eligible, source). The best eligible unit starts. With no eligible
    unit, the slot still does the best of the rest, because a free slot costs nothing here."""
    cands = [(r, 1, i) for r, ok, i in ranks if ok]
    if n > 0:
        cands.append((req_rank, 2, "request"))
    if not cands:
        cands = [(r, 0, i) for r, _, i in ranks]
    return max(cands)[2]


def table(name, header, comp, rules):
    best, _ = comp.solve()
    lines = [f"## {name}", f"{header} states={len(comp.states)} best policy cost={best:.4f}", "",
             "| Rule | Cost | Above the best policy |", "| --- | --- | --- |"]
    for label, rule in rules.items():
        g, _ = comp.solve(policy=comp.policy_of(rule))
        lines.append(f"| {label} | {g:.4f} | {100 * (g / best - 1):.2f}% |")
    return lines, best


def fitted(comp, make, prices):
    out = None
    for P in prices:
        g, _ = comp.solve(policy=comp.policy_of(make(P)))
        if out is None or g < out[1]:
            out = (P, g)
    return out


def run_calendar(case):
    name, p, c, sources = case
    comp = Compiled(CalendarModel(p, c, sources, 30))
    demand = p + sum(1 / period for _, period in sources)
    prices = [0, 0.5, 1, 2, 4, 8, 16, 32, 64]

    def stale(s):
        return [(i, x[1]) for i, x in enumerate(s[0]) if x[0] == "stale"]

    def by_rate(skip_price):
        """Rank by the cost rate. With a price, a source is eligible only while a refresh
        now is worth one more call: the harm until the next publication is above the price."""

        def rule(s, acts):
            ranks = []
            for i, a in stale(s):
                w, period = sources[i]
                left = period - (a - 1) % period
                ok = skip_price is None or w * (a * left + left * left / 2) > skip_price
                ranks.append((w * a, ok, i))
            ranks += [(-1e9, False, i) for i, x in enumerate(s[0]) if x[0] == "cur"]
            return pick(ranks, s[1], c)

        return rule

    def renewal(P):
        def rule(s, acts):
            ranks = [((sources[i][0] * a * a / 2 - P) / a, True, i) for i, a in stale(s)]
            ranks += [(-1e9, False, i) for i, x in enumerate(s[0]) if x[0] == "cur"]
            return pick(ranks, s[1], c)

        return rule

    def harm_first(s, acts):
        ranks = [(sources[i][0] * a * a, True, i) for i, a in stale(s)]
        ranks += [(-1e9, False, i) for i, x in enumerate(s[0]) if x[0] == "cur"]
        return pick(ranks, s[1], math.inf)

    lines, best = table(
        name,
        f"p={p} c={c} sources (weight, period)={sources} room that all work wants={demand:.2f}",
        comp,
        {"cost rate, as a request": by_rate(None), "requests first, then harm": harm_first},
    )
    for label, make in [("cost rate, with a skip test", by_rate), ("net rate of the renewal form", renewal)]:
        P, g = fitted(comp, make, prices)
        lines.append(f"| {label}, fitted price ({P:g}) | {g:.4f} | {100 * (g / best - 1):.2f}% |")
    return "\n".join(lines) + "\n"


CALENDAR = [
    ("periods 4 and 6, room for all", 0.5, 3, [(1, 4), (4, 6)]),
    ("periods 3 and 5, too much work", 0.6, 3, [(1, 3), (4, 5)]),
    ("periods 2 and 4, too much work", 0.5, 3, [(1, 2), (4, 4)]),
    ("periods 2 and 3, far too much work", 0.5, 3, [(1, 2), (4, 3)]),
    ("periods 3 and 5, cheap requests", 0.6, 0.5, [(1, 3), (4, 5)]),
    ("periods 3 and 5, costly requests", 0.6, 20, [(1, 3), (4, 5)]),
]

if __name__ == "__main__":
    jobs = [(run_calendar, c) for c in CALENDAR]
    only = sys.argv[1:]
    jobs = [j for j in jobs if not only or any(o in j[1][0] for o in only)]
    with Pool(4) as pool:
        for r in [pool.apply_async(fn, (c,)) for fn, c in jobs]:
            print(r.get(), flush=True)
