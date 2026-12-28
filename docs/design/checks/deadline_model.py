"""Check 2: requests with a due time and an expiry.

The model:
- One slot. Every call takes one time step.
- Two classes of request. In each step, one request of a class arrives with probability
  `p`. A request that starts at the age `t` gives the value `V[t]`. A request that
  reaches the age `E` expires and gives nothing. The cost of a request is the value
  that it loses against a start at the age 0.
- One refresh source with the weight `w`. Stale data costs `w * age` in each step.
- In each step, the policy starts one waiting request, of any age, or the refresh.
"""
import itertools
import sys
from multiprocessing import Pool

from mdp import Compiled


def shape(I, D, E, r):
    """The value function of a request in the sketch. `r` is the rate of loss before the
    due time, divided by the rate after it."""
    f = r * D / (E - D + r * D)
    return [I * (1 - f * t / D) if t <= D else I * (1 - f) * (E - t) / (E - D) for t in range(E)]


def cliff(I, E):
    """Full value until the expiry."""
    return [float(I)] * E


class DeadlineModel:
    def __init__(self, classes, w, H):
        self.classes, self.w, self.H = classes, w, H  # classes: list of (p, V)

    def initial(self):
        return (1, (0,) * len(self.classes))

    def actions(self, s):
        _, masks = s
        acts = ["refresh"]
        for j, (_, V) in enumerate(self.classes):
            acts += [(j, t) for t in range(len(V)) if masks[j] >> t & 1]
        return acts

    def step(self, s, a):
        h, masks = s
        cost = self.w * h
        masks = list(masks)
        if a != "refresh":
            j, t = a
            V = self.classes[j][1]
            cost += V[0] - V[t]
            masks[j] &= ~(1 << t)
        aged = []
        for j, (_, V) in enumerate(self.classes):
            E = len(V)
            if masks[j] >> (E - 1) & 1:
                cost += V[0]  # expired
            aged.append((masks[j] << 1) & ((1 << E) - 1))
        h1 = 1 if a == "refresh" else min(h + 1, self.H)
        branches = []
        for arrivals in itertools.product([0, 1], repeat=len(self.classes)):
            prob = 1.0
            for j, x in enumerate(arrivals):
                prob *= self.classes[j][0] if x else 1 - self.classes[j][0]
            branches.append((prob, (h1, tuple(m | x for m, x in zip(aged, arrivals)))))
        return cost, branches


def make_rule(model, key, refresh_rank, keep=None):
    """`key(j, t)` gives the rank of a request, as a tuple. The highest rank starts.
    The refresh starts when `refresh_rank(h)` is above the first part of that rank, or
    when no request waits. `keep(j, t)`: a request can start only while this holds."""

    def rule(s, acts):
        h, _ = s
        reqs = [a for a in acts if a != "refresh" and (keep is None or keep(*a))]
        if not reqs:
            return "refresh"
        best = max(reqs, key=lambda a: key(*a))
        return "refresh" if refresh_rank(h) > key(*best)[0] else best

    return rule


def run_case(case):
    name, specs, w = case
    classes = [(p, V) for p, V, _ in specs]
    Vs = [V for _, V in classes]
    Ds = [D for _, _, D in specs]
    model = DeadlineModel(classes, w, 40)
    comp = Compiled(model)
    best, _ = comp.solve()
    room = 1 - sum(p for p, _ in classes)

    def loss(j, t):  # the value that one more step of waiting loses
        V = Vs[j]
        return V[t] - (V[t + 1] if t + 1 < len(V) else 0.0)

    left = lambda j, t: len(Vs[j]) - t  # steps until the expiry
    never = lambda h: -1e18
    net = lambda P: (lambda h: (w * h * h / 2 - P) / h)
    by_loss = lambda j, t: (loss(j, t), -left(j, t))
    rules = {
        "requests first: earliest expiry": make_rule(model, lambda j, t: (-left(j, t),), never),
        "requests first: earliest due time": make_rule(model, lambda j, t: (-(Ds[j] - t), -left(j, t)), never),
        "requests first: importance, then earliest expiry": make_rule(model, lambda j, t: (Vs[j][0], -left(j, t)), never),
        "requests first: loss of one step": make_rule(model, by_loss, never),
        "all by slope: loss of one step against w*h": make_rule(model, by_loss, lambda h: w * h),
    }
    if room > 0.02:
        P = w / (2 * room * room)
        rules[f"loss of one step against net rate, price from the load ({P:.1f})"] = make_rule(model, by_loss, net(P))
    lines = [
        f"## {name}",
        f"classes (p, values by age)={[(p, [round(v, 2) for v in V]) for p, V in classes]} w={w}",
        f"states={len(comp.states)} room that the requests leave={room:.2f} best policy cost={best:.4f}",
        "",
        "| Rule | Cost | Above the best policy |",
        "| --- | --- | --- |",
    ]
    results = {label: comp.solve(policy=comp.policy_of(rule))[0] for label, rule in rules.items()}

    def ahead(L):  # the mean loss for each step over the next L steps of waiting
        def key(j, t):
            V = Vs[j]
            return ((V[t] - (V[t + L] if t + L < len(V) else 0.0)) / L, -left(j, t))

        return key

    for L in [1, 2, 3, 6, 12]:
        fitted = None
        for mult in [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256]:
            g, _ = comp.solve(policy=comp.policy_of(make_rule(model, ahead(L), net(mult * w))))
            if fitted is None or g < fitted[1]:
                fitted = (mult * w, g)
        results[f"mean loss over {L} steps against net rate, fitted price ({fitted[0]:g})"] = fitted[1]
    # The same with the keep test: a request starts only while its value is above the price.
    for L in [1, 3, 6]:
        fitted = None
        for mult in [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256]:
            P = mult * w
            rule = make_rule(model, ahead(L), net(P), keep=lambda j, t, P=P: Vs[j][t] >= P)
            g, _ = comp.solve(policy=comp.policy_of(rule))
            if fitted is None or g < fitted[1]:
                fitted = (P, g)
        results[f"mean loss over {L} steps, keep test, fitted price ({fitted[0]:g})"] = fitted[1]
    for label, g in results.items():
        lines.append(f"| {label} | {g:.4f} | {100 * (g / best - 1):.2f}% |")
    return "\n".join(lines) + "\n"


chat = lambda I=10: shape(I, 2, 4, 0.2)
batch = lambda I=4: shape(I, 4, 7, 0.2)
CASES = [
    # name, classes (p, values, due time), weight of the refresh
    ("Light load", [(0.25, chat(), 2), (0.25, batch(), 4)], 1),
    ("Near the limit", [(0.4, chat(), 2), (0.4, batch(), 4)], 1),
    ("Overload", [(0.5, chat(), 2), (0.6, batch(), 4)], 1),
    ("Overload, heavy refresh", [(0.5, chat(), 2), (0.6, batch(), 4)], 5),
    ("Overload, the long class is the important one", [(0.5, chat(3), 2), (0.6, batch(12), 4)], 1),
    ("Near the limit, the long class is the important one", [(0.4, chat(3), 2), (0.4, batch(12), 4)], 1),
    ("Cliffs: full value until the expiry, near the limit", [(0.4, cliff(10, 4), 4), (0.4, cliff(4, 7), 7)], 1),
    ("Cliffs: full value until the expiry, overload", [(0.5, cliff(10, 4), 4), (0.6, cliff(4, 7), 7)], 1),
    ("Cliffs, overload, the long class is the important one", [(0.5, cliff(3, 4), 4), (0.6, cliff(12, 7), 7)], 1),
]

if __name__ == "__main__":
    only = sys.argv[1:]
    cases = [c for c in CASES if not only or any(o in c[0] for o in only)]
    with Pool(2) as pool:
        for text in pool.imap(run_case, cases):
            print(text, flush=True)
