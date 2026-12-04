"""Exact solution of small Markov decision processes, by relative value iteration.

A model gives: initial(), actions(state), step(state, action) -> (cost, [(prob, next_state)]).
The cost is the mean cost for each time step, over a long run.
"""
from collections import deque

import numpy as np


class Compiled:
    def __init__(self, model):
        index, states, queue, rows = {}, [], deque(), []

        def idx(s):
            i = index.get(s)
            if i is None:
                i = len(states)
                index[s] = i
                states.append(s)
                queue.append(s)
            return i

        idx(model.initial())
        while queue:
            s = queue.popleft()
            row = []
            for a in model.actions(s):
                cost, branches = model.step(s, a)
                row.append((a, cost, [(p, idx(t)) for p, t in branches if p > 0]))
            rows.append(row)
        S = len(states)
        A = max(len(r) for r in rows)
        K = max(len(b) for r in rows for _, _, b in r)
        self.states, self.rows = states, rows
        self.cost = np.full((S, A), np.inf)
        self.nxt = np.zeros((S, A, K), dtype=np.int32)
        self.prob = np.zeros((S, A, K))
        for i, row in enumerate(rows):
            for j, (_, cost, branches) in enumerate(row):
                self.cost[i, j] = cost
                for k, (p, t) in enumerate(branches):
                    self.nxt[i, j, k] = t
                    self.prob[i, j, k] = p

    def policy_of(self, rule):
        """rule(state, actions) -> one of the actions. Returns an action index for each state."""
        out = np.zeros(len(self.states), dtype=np.int64)
        for i, (s, row) in enumerate(zip(self.states, self.rows)):
            acts = [a for a, _, _ in row]
            out[i] = acts.index(rule(s, acts))
        return out

    def solve(self, policy=None, tol=1e-6, max_iter=100000, damp=0.9):
        """Returns (mean cost, policy). With a policy, evaluates that policy."""
        S = len(self.states)
        rows = np.arange(S)
        if policy is None:
            cost, nxt, prob = self.cost, self.nxt, self.prob
        else:
            cost, nxt, prob = self.cost[rows, policy], self.nxt[rows, policy], self.prob[rows, policy]
        V = np.zeros(S)
        gain = np.nan
        for _ in range(max_iter):
            Q = cost + (prob * V[nxt]).sum(axis=-1)
            Vn = Q.min(axis=1) if policy is None else Q
            d = Vn - V
            gain = (d.max() + d.min()) / 2
            if d.max() - d.min() < tol * max(1.0, abs(gain)):
                break
            V = V + damp * d
            V -= V[0]
        else:
            gain = np.nan  # did not converge
        return gain, (Q.argmin(axis=1) if policy is None else policy)
