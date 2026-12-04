// Check 3: a simulation of larger cases, with a lower bound and a planner.
//
// Run: node --experimental-strip-types sim.ts [--rollout] [part of a scenario name ...]
//
// The model:
// - A pool has `slots` slots. A call holds one slot for its size, in time units.
// - Requests of each class arrive at random (Poisson). A request has the value function
//   of the sketch: importance `I`, due time `D`, expiry `E`, rate ratio `r`. The cost of
//   a request is the value that it loses against a start at once. A request that
//   reaches `E` is dropped and loses `I`.
// - A refresh source has a weight `w`. Stale data costs `w * age` for each time unit,
//   so the harm grows with the square of the age. The age is the time since the start
//   of the last refresh that ended.
// - The result is the mean cost for each time unit.
//
// The lower bound comes from a relaxed problem: the limit on the slots holds on average
// only. No policy can cost less than the bound. The bound ignores all waiting that
// random arrivals cause, so it is loose for a pool with few slots.
//
// The planner (`--rollout`) improves on a rule. At each decision it tries each of a few
// choices, simulates some time ahead with the rule, and takes the cheapest choice. It
// does not know the future arrivals: it draws its own.

type RequestClass = { name: string; rate: number; I: number; D: number; E: number; r: number; size: number };
/** With a `period`, the source publishes on a schedule, at `offset + k * period`. Its data
 * is stale from the first publication after the start of its last refresh. With no
 * `period`, the data is stale from the start of its last refresh. */
type Source = { w: number; size: number; period?: number; offset?: number };
const nextPublication = (s: Source, t: number) =>
  s.offset! + (Math.floor((t - s.offset!) / s.period!) + 1) * s.period!;
type Scenario = { name: string; slots: number; classes: RequestClass[]; sources: Source[] };

type Waiting = { cls: number; arrival: number; size: number };
type Run = { end: number; source: number; start: number };
type View = {
  now: number;
  free: number;
  scenario: Scenario;
  waiting: Waiting[];
  /** The time for which each source is stale, or -1 while its refresh runs. */
  ages: number[];
  /** The time to the next publication of each source that publishes on a schedule. */
  left: number[];
  refreshesRunning: number;
};
type Action = { kind: "request"; index: number } | { kind: "refresh"; source: number } | null;
type Policy = {
  name: string;
  decide(view: View, sim: Sim): Action;
  observe?(view: View, dt: number): void;
  /** Other choices that a planner can try. */
  candidates?(view: View): Action[];
};

// ---------- value functions ----------

const earlyLoss = (c: RequestClass) => (c.r * c.D) / (c.E - c.D + c.r * c.D);
function value(c: RequestClass, t: number): number {
  if (t >= c.E) return 0;
  const f = earlyLoss(c);
  return t <= c.D ? c.I * (1 - (f * t) / c.D) : (c.I * (1 - f) * (c.E - t)) / (c.E - c.D);
}

// ---------- the lower bound and the price ----------

/** For a source on a schedule: refresh at every k-th publication, at once. The data is
 * then stale for (k - 1) periods and one call time in each cycle. Returns the best k. */
function bestCycle(s: Source, P: number): { k: number; cost: number } {
  let best = { k: 1, cost: Infinity };
  for (let k = 1; k < 10000; k++) {
    const stale = (k - 1) * s.period! + s.size;
    const cost = ((s.w * stale * stale) / 2 + P * s.size) / (k * s.period!);
    if (cost > best.cost) break;
    best = { k, cost };
  }
  return best;
}
function sourceCost(s: Source, P: number): number {
  if (s.period) return bestCycle(s, P).cost;
  const period = Math.max(s.size, Math.sqrt((2 * P * s.size) / s.w));
  return s.w * (period / 2 + s.size) + (P * s.size) / period;
}
function relaxedCost(sc: Scenario, P: number): number {
  let total = -P * sc.slots;
  for (const c of sc.classes) total += c.rate * Math.min(P * c.size, c.I);
  for (const s of sc.sources) total += sourceCost(s, P);
  return total;
}
function bound(sc: Scenario): { price: number; cost: number } {
  let lo = 0;
  let hi = 1;
  while (relaxedCost(sc, hi * 2) > relaxedCost(sc, hi) && hi < 1e9) hi *= 2;
  hi *= 2;
  for (let i = 0; i < 200; i++) {
    const a = lo + (hi - lo) / 3;
    const b = hi - (hi - lo) / 3;
    if (relaxedCost(sc, a) < relaxedCost(sc, b)) lo = a;
    else hi = b;
  }
  const price = (lo + hi) / 2;
  return { price, cost: relaxedCost(sc, price) };
}

// ---------- the waiting that a refresh causes ----------

/** The mean of `max(0, N - k)` for a Poisson `N` with the mean `rho`. */
function poissonExcess(rho: number, k: number): number {
  let p = Math.exp(-rho);
  let below = 0; // sum over n <= k of (k - n) * p(n)
  for (let n = 0; n <= k; n++) {
    below += (k - n) * p;
    p *= rho / (n + 1);
  }
  return rho - k + below;
}
type Demand = { load: number; rate: number; costRate: number };
function demand(sc: Scenario, costRate: "early" | "expiry" | "value" | "value+queue"): Demand {
  let load = 0;
  let rate = 0;
  let cost = 0;
  for (const c of sc.classes) {
    load += c.rate * c.size;
    rate += c.rate;
    cost += c.rate * (costRate === "early" ? (c.I * earlyLoss(c)) / c.D : c.I / c.E);
  }
  return { load, rate, costRate: cost / rate };
}
/** The cost of the waiting that one more refresh of the size `size` causes to requests. */
function waitingCaused(sc: Scenario, d: Demand, size: number, held: number): number {
  const avail = sc.slots - held;
  if (avail <= 0) {
    const slack = Math.max(0.1, 1 - d.load / Math.max(1, avail + 1));
    return (d.costRate * d.rate * size * size) / (2 * slack);
  }
  return d.costRate * poissonExcess(d.load, avail) * size;
}

/** The value that a request of the class `c` loses when its start moves from `t0` to
 * `t0 + x`, as a mean over `x`. "exp": `x` is exponential with the mean `m`. "flat": `x`
 * is uniform on 0 to `m`. */
function meanLoss(c: RequestClass, t0: number, m: number, shape: "exp" | "flat"): number {
  if (m <= 0) return 0;
  const steps = 24;
  let sum = 0;
  for (let k = 0; k < steps; k++) {
    const u = (k + 0.5) / steps;
    const x = shape === "exp" ? -m * Math.log(1 - u) : m * u;
    sum += value(c, t0) - value(c, t0 + x);
  }
  return sum / steps;
}
/** As `waitingCaused`, but each request that waits loses value by its own value function.
 * The count of requests that wait and their mean wait come from the same queue model. */
function valueLostToWaiting(sc: Scenario, d: Demand, size: number, held: number): number {
  const avail = sc.slots - held;
  let cost = 0;
  if (avail <= 0) {
    // The requests that arrive while the pool is full wait for half of the size on average.
    const slack = Math.max(0.1, 1 - d.load / Math.max(1, avail + 1));
    for (const c of sc.classes) cost += ((c.rate * size) / slack) * meanLoss(c, 0, size, "flat");
    return cost;
  }
  const excess = poissonExcess(d.load, avail);
  // The share of arrivals that find no free slot.
  const blocked = Math.min(1, Math.max(1e-9, poissonExcess(d.load, avail - 1) - excess));
  const wait = excess / (d.rate * blocked);
  for (const c of sc.classes) cost += c.rate * size * blocked * meanLoss(c, 0, wait, "exp");
  return cost;
}

/** As `waitingCaused`, but it counts only the waiting that the loss of one slot adds: the
 * chance that the requests want more than the slots that remain. It cannot fall when
 * refreshes hold more slots. */
function waitingAdded(sc: Scenario, d: Demand, size: number, held: number): number {
  const avail = Math.max(0, sc.slots - held);
  const steady = d.costRate * (poissonExcess(d.load, avail) - poissonExcess(d.load, avail + 1)) * size;
  return sc.slots - held <= 0 ? Math.max(steady, waitingCaused(sc, d, size, held)) : steady;
}

// ---------- rules ----------

const netRate = (s: Source, age: number, P: number) => (s.w * age * age * 0.5 - P * s.size) / (age * s.size);

type IndexOptions = {
  name: string;
  /** The price of one slot for one time unit. A function, so that a policy can learn it. */
  price: (view: View) => number;
  /** The request load for the start test. The default is the true load of the scenario. */
  demand?: () => Demand;
  /** The start test counts only the waiting that the loss of one slot adds. */
  addedOnly?: boolean;
  refreshRank: (s: Source, age: number, P: number) => number;
  /** Requests always go before refreshes. */
  requestsFirst?: boolean;
  /** A request starts only while its value is above the price of its room. */
  keep?: boolean;
  /** The window of the lookahead for a request, as a multiple of the time to its expiry. */
  window?: number;
  /** A refresh starts when its harm is above the waiting that it causes to requests. */
  startTest?: "early" | "expiry" | "value" | "value+queue";
  /** The rule for a source that publishes on a schedule. "renewal": the same rule as for
   * the other sources. "rate": rank by the cost rate. "keep": rank by the cost rate, and
   * start only while the harm that the refresh avoids before the next publication is
   * above `keepScale` times the price of its room. "cycle": as "keep", and the source
   * must also lack as many publications as its best cycle for the price skips. */
  calendar?: "renewal" | "rate" | "keep" | "cycle";
  keepScale?: number;
  /** The start test also applies to a source that publishes on a schedule. */
  calendarStartTest?: boolean;
  observe?: (view: View, dt: number) => void;
};
function indexPolicy(o: IndexOptions): Policy {
  let d: Demand | undefined;
  let cycles: number[] | undefined;
  function best(v: View, strict: boolean) {
    const sc = v.scenario;
    const P = o.price(v);
    const ahead = 1 / sc.slots;
    let req = -1;
    let reqRank = -Infinity;
    for (let i = 0; i < v.waiting.length; i++) {
      const w = v.waiting[i];
      const c = sc.classes[w.cls];
      const t = v.now - w.arrival;
      if (strict && o.keep && value(c, t) < P * w.size) continue;
      const span = Math.max(1e-6, o.window ? o.window * (c.E - t) : ahead);
      const x = (value(c, t) - value(c, t + span)) / span / w.size;
      if (x > reqRank) [req, reqRank] = [i, x];
    }
    let src = -1;
    let srcRank = -Infinity;
    for (let i = 0; i < sc.sources.length; i++) {
      const age = v.ages[i];
      if (age <= 0) continue;
      const s = sc.sources[i];
      const scheduled = s.period !== undefined && (o.calendar ?? "renewal") !== "renewal";
      const x = scheduled ? (s.w * age) / s.size : o.refreshRank(s, age, P);
      if (x <= srcRank) continue;
      if (strict && scheduled) {
        // The harm that a start now avoids before the next publication.
        const end = Math.max(v.left[i], s.size);
        const avoided = (s.w * ((age + end) ** 2 - (age + s.size) ** 2)) / 2;
        if (o.calendar === "cycle") {
          cycles ??= sc.sources.map((x) => (x.period ? bestCycle(x, P).k : 1));
          if (age <= (cycles[i] - 1) * s.period! - 1e-9) continue;
        }
        if (o.calendar !== "rate" && avoided <= (o.keepScale ?? 1) * P * s.size) continue;
        if (o.calendarStartTest && o.startTest) {
          d ??= demand(sc, o.startTest);
          if (avoided <= waitingCaused(sc, d, s.size, v.refreshesRunning + 1)) continue;
        }
      } else if (strict) {
        if (o.startTest === "value" || o.startTest === "value+queue") {
          d ??= demand(sc, "early");
          let caused = valueLostToWaiting(sc, d, s.size, v.refreshesRunning + 1);
          if (o.startTest === "value+queue") {
            // The refresh takes one start, so each request that waits now moves back by
            // the time between two starts.
            const gap = d.load / d.rate / sc.slots;
            for (const w of v.waiting) {
              const c = sc.classes[w.cls];
              const t = v.now - w.arrival;
              if (o.keep && value(c, t) < P * w.size) continue;
              caused += value(c, t) - value(c, t + gap);
            }
          }
          if (s.w * age * age * 0.5 <= caused) continue;
        } else if (o.startTest) {
          const load = o.demand ? o.demand() : (d ??= demand(sc, o.startTest));
          const caused = (o.addedOnly ? waitingAdded : waitingCaused)(sc, load, s.size, v.refreshesRunning + 1);
          if (s.w * age * age * 0.5 <= caused) continue;
        } else if (x <= 0) continue;
      }
      [src, srcRank] = [i, x];
    }
    return { req, reqRank, src, srcRank };
  }
  return {
    name: o.name,
    observe: o.observe,
    decide(v) {
      const b = best(v, true);
      if (b.req >= 0 && (o.requestsFirst || b.src < 0 || b.reqRank >= b.srcRank)) return { kind: "request", index: b.req };
      if (b.src >= 0) return { kind: "refresh", source: b.src };
      return null;
    },
    candidates(v) {
      const b = best(v, false);
      const out: Action[] = [null];
      if (b.req >= 0) out.push({ kind: "request", index: b.req });
      if (b.src >= 0) out.push({ kind: "refresh", source: b.src });
      return out;
    },
  };
}

/** The "combined scheduler" candidate, for a pool of slots with no token bucket. In that
 * case its score is the score of its `policies/index.py` times a factor that all work
 * shares. A request is scored at its predicted delivery, by its mean loss over a wait
 * with an exponential length. A refresh is scored at its completion, by the slope of its
 * harm. The candidate has no price. `price` adds the one that its `delay_rate` accepts. */
function candidatePolicy(name: string, price?: number, startTest = false): Policy {
  let d: Demand | undefined;
  return {
    name,
    decide(v) {
      const sc = v.scenario;
      let rate = 0;
      let load = 0;
      for (const c of sc.classes) [rate, load] = [rate + c.rate, load + c.rate * c.size];
      const typical = load / rate / sc.slots;
      let best: Action = null;
      let bestScore = 0;
      for (let i = 0; i < v.waiting.length; i++) {
        const w = v.waiting[i];
        const c = sc.classes[w.cls];
        const age = v.now + w.size - w.arrival;
        if (age >= c.E) continue;
        const wait = Math.max(w.size, typical);
        const toExpiry = c.E - age;
        const toDue = Math.max(0, c.D - age);
        const early = c.r * -Math.expm1(-toDue / wait);
        const late = Math.exp(-toDue / wait) * -Math.expm1(-(toExpiry - toDue) / wait);
        const x = Math.max(1e-300, (c.I * (early + late)) / (c.E - c.D + c.r * c.D) / w.size);
        if (x > bestScore) [best, bestScore] = [{ kind: "request", index: i }, x];
      }
      for (let i = 0; i < sc.sources.length; i++) {
        if (v.ages[i] <= 0) continue;
        const s = sc.sources[i];
        const t = v.ages[i] + s.size;
        let x = s.period !== undefined ? (s.w * t) / s.size : ((s.w * t) / 2 - (price ?? 0) * s.size / t) / s.size;
        if (startTest && s.period === undefined) {
          // The start test replaces the check that the score is above zero.
          d ??= demand(sc, "early");
          const age = v.ages[i];
          if (s.w * age * age * 0.5 <= waitingCaused(sc, d, s.size, v.refreshesRunning + 1)) continue;
          x = Math.max(x, 1e-300);
        }
        if (x > bestScore) [best, bestScore] = [{ kind: "refresh", source: i }, x];
      }
      return best;
    },
  };
}

/** Arrival rates that a policy estimates from the arrivals that it sees, with a window
 * of the length `tau`. From them it computes the price of the relaxed problem and the
 * request load for the start test. It knows the sources and the fields of each class. */
function estimator(sc: Scenario, tau: number) {
  const rates = sc.classes.map(() => 0);
  let seen = 0;
  let sinceSolve = Infinity;
  let price = 0;
  let load: Demand = { load: 0, rate: 0, costRate: 0 };
  return {
    observe(v: View, dt: number) {
      const counts = sc.classes.map(() => 0);
      for (const w of v.waiting) if (w.arrival > seen) counts[w.cls]++;
      seen = v.now;
      const decay = Math.exp(-dt / tau);
      for (let i = 0; i < rates.length; i++) rates[i] = rates[i] * decay + counts[i] / tau;
      sinceSolve += dt;
      if (sinceSolve < 5) return;
      sinceSolve = 0;
      const estimate = { ...sc, classes: sc.classes.map((c, i) => ({ ...c, rate: rates[i] })) };
      price = bound(estimate).price;
      load = rates.some((x) => x > 0) ? demand(estimate, "early") : { load: 0, rate: 0, costRate: 0 };
    },
    price: () => price,
    demand: () => load,
  };
}
/** The Balance rule: the price is a fixed function of the fraction of the slots in use.
 * `top` is the highest value of a request for each unit of room. */
function balancePrice(sc: Scenario): (v: View) => number {
  const top = Math.max(...sc.classes.map((c) => c.I / c.size));
  return (v) => (top * Math.expm1((sc.slots - v.free) / sc.slots)) / (Math.E - 1);
}

function rules(sc: Scenario, oracle: number): Policy[] {
  const harm = (s: Source, age: number) => (s.w * age * age) / (2 * s.size);
  // A price that the policy learns. It rises while more units are worth their room than
  // the pool has slots, and it falls while slots are free.
  let learned = 1;
  const step = 0.05;
  const price = () => oracle;
  if (sc.sources.some((x) => x.period)) {
    const common = { price, refreshRank: netRate, keep: true, startTest: "early" as const };
    const keepAt = (scale: number) =>
      indexPolicy({ ...common, name: `S${scale}. cost rate, keep test at ${scale} x the price`, calendar: "keep", keepScale: scale });
    return [
      indexPolicy({ ...common, name: "R. the rule of the other kind (net rate)", calendar: "renewal" }),
      indexPolicy({ ...common, name: "S0. cost rate, no keep test", calendar: "rate" }),
      keepAt(0.25),
      keepAt(1),
      indexPolicy({ ...common, name: "U. S0 with the start test", calendar: "rate", calendarStartTest: true }),
      indexPolicy({ ...common, name: "V0. cost rate, skip by the best cycle", calendar: "cycle", keepScale: 0 }),
      indexPolicy({ ...common, name: "V0.25. V0 and the keep test at 0.25 x the price", calendar: "cycle", keepScale: 0.25 }),
      indexPolicy({ ...common, name: "V1. V0 and the keep test at 1 x the price", calendar: "cycle", keepScale: 1 }),
      indexPolicy({ ...common, name: "W. V0 with the start test", calendar: "cycle", keepScale: 0, calendarStartTest: true }),
      indexPolicy({ name: "I. requests first by loss rate, refreshes by harm", price: () => 0, refreshRank: harm, requestsFirst: true }),
      candidatePolicy("M. the combined scheduler"),
      candidatePolicy("N. M with the price in the rank of a refresh", oracle),
    candidatePolicy("O. N with the start test", oracle, true),
    ];
  }
  return [
    indexPolicy({ name: "A. loss rate against net rate", price, refreshRank: netRate }),
    indexPolicy({ name: "B. A with the keep test", price, refreshRank: netRate, keep: true }),
    indexPolicy({ name: "C. B, lookahead over half of the time to the expiry", price, refreshRank: netRate, keep: true, window: 0.5 }),
    indexPolicy({ name: "D. B, lookahead over all of the time to the expiry", price, refreshRank: netRate, keep: true, window: 1 }),
    indexPolicy({ name: "E. B, start test with the early loss rate", price, refreshRank: netRate, keep: true, startTest: "early" }),
    indexPolicy({ name: "F. B, start test with importance / expiry", price, refreshRank: netRate, keep: true, startTest: "expiry" }),
    indexPolicy({ name: "G. D and F together", price, refreshRank: netRate, keep: true, window: 1, startTest: "expiry" }),
    indexPolicy({
      name: "H. B with a learned price",
      price: () => learned,
      refreshRank: netRate,
      keep: true,
      observe(v, dt) {
        let wanted = v.scenario.slots - v.free;
        for (const x of v.waiting) {
          if (value(v.scenario.classes[x.cls], v.now - x.arrival) >= learned * x.size) wanted++;
        }
        for (let i = 0; i < v.ages.length; i++) {
          if (v.ages[i] > 0 && netRate(v.scenario.sources[i], v.ages[i], learned) > 0) wanted++;
        }
        learned = Math.max(1e-3, learned * Math.exp((step * dt * (wanted - v.scenario.slots)) / v.scenario.slots));
      },
    }),
    indexPolicy({ name: "I. requests first by loss rate, refreshes by harm", price: () => 0, refreshRank: harm, requestsFirst: true }),
    indexPolicy({ name: "J. all by slope", price: () => 0, refreshRank: (s, age) => (s.w * age) / s.size }),
    indexPolicy({ name: "K. B, start test with the value that requests lose", price, refreshRank: netRate, keep: true, startTest: "value" }),
    indexPolicy({ name: "L. K, and the requests that wait now", price, refreshRank: netRate, keep: true, startTest: "value+queue" }),
    candidatePolicy("M. the combined scheduler"),
    candidatePolicy("N. M with the price in the rank of a refresh", oracle),
    candidatePolicy("O. N with the start test", oracle, true),
    indexPolicy({ name: "P. A with the start test, no keep test", price, refreshRank: netRate, startTest: "early" }),
    ...[100, 1000].flatMap((tau) => {
      const a = estimator(sc, tau);
      const b = estimator(sc, tau);
      const common = { refreshRank: netRate, keep: true, startTest: "early" as const };
      return [
        indexPolicy({ ...common, name: `Q. E, price from estimated rates, window ${tau}`, price: a.price, observe: a.observe }),
        indexPolicy({ ...common, name: `R. Q, and the start test from estimated rates, window ${tau}`, price: b.price, demand: b.demand, observe: b.observe }),
      ];
    }),
    indexPolicy({ name: "S. B with the Balance price", price: balancePrice(sc), refreshRank: netRate, keep: true }),
    indexPolicy({ name: "T. E with the Balance price", price: balancePrice(sc), refreshRank: netRate, keep: true, startTest: "early" }),
    indexPolicy({ name: "U. E, start test with the added waiting only", price, refreshRank: netRate, keep: true, startTest: "early", addedOnly: true }),
  ];
}

/** A planner that improves on the rule `make()`. */
function rollout(label: string, make: () => Policy, price: number, horizon: number, samples: number): Policy {
  const base = make();
  let lastVersion = -1;
  let lastTime = -Infinity;
  let draw = 1;
  return {
    name: `Planner on ${label}`,
    decide(v, sim) {
      if (sim.version === lastVersion && v.now - lastTime < 0.25) return null;
      const a0 = base.decide(v, sim);
      const seen = new Set<string>();
      const cands: Action[] = [];
      for (const a of [a0, ...(base.candidates?.(v) ?? [])]) {
        const key = JSON.stringify(a);
        if (!seen.has(key)) {
          seen.add(key);
          cands.push(a);
        }
      }
      let choice = a0;
      if (cands.length > 1) {
        // Every choice sees the same drawn arrivals.
        const seeds = Array.from({ length: samples }, () => draw++);
        const costs = cands.map((a) =>
          seeds.map((seed) => {
            const f = sim.fork(seed);
            if (a) f.apply(a);
            else f.hold = true;
            f.run(make(), v.now + horizon, 0.1);
            return f.cost + f.terminal(price);
          }),
        );
        // Another choice replaces the choice of the rule only when its gain is above the noise.
        let bestGain = 0;
        for (let k = 1; k < cands.length; k++) {
          const gains = costs[0].map((c, j) => c - costs[k][j]);
          const mean = gains.reduce((x, y) => x + y, 0) / samples;
          const variance = gains.reduce((x, y) => x + (y - mean) ** 2, 0) / (samples - 1);
          if (mean > bestGain && mean > MARGIN * Math.sqrt(variance / samples)) [bestGain, choice] = [mean, cands[k]];
        }
      }
      if (choice === null) {
        lastVersion = sim.version;
        lastTime = v.now;
      }
      return choice;
    },
  };
}

// ---------- the simulation ----------

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Sim {
  now = 0;
  cost = 0;
  /** Changes when a request arrives or a call starts or ends. */
  version = 0;
  /** Skip all decisions until a request arrives or a call ends. */
  hold = false;
  free: number;
  waiting: Waiting[] = [];
  running: Run[] = [];
  lastStart: number[];
  refreshing: boolean[];
  nextArrival: number[];
  private streams: (() => number)[];

  readonly sc: Scenario;
  readonly warmup: number;

  constructor(sc: Scenario, seed: number, warmup: number) {
    this.sc = sc;
    this.warmup = warmup;
    // Each class has its own stream of arrivals, so every rule sees the same arrivals.
    this.streams = sc.classes.map((_, j) => rng(seed * 1000 + j));
    this.nextArrival = sc.classes.map((c, j) => -Math.log(1 - this.streams[j]()) / c.rate);
    this.lastStart = sc.sources.map((_, i) => -((i * 7919) % 97) / 97); // spread the first ages
    this.refreshing = sc.sources.map(() => false);
    this.free = sc.slots;
  }

  /** The time from which the data of a source is stale. */
  staleFrom(i: number): number {
    const s = this.sc.sources[i];
    return s.period ? nextPublication(s, this.lastStart[i]) : this.lastStart[i];
  }

  /** A copy of the present state with new random arrivals. Its cost starts at zero. */
  fork(seed: number): Sim {
    const f = new Sim(this.sc, 7_000_000 + seed, -Infinity);
    f.now = this.now;
    f.free = this.free;
    f.waiting = this.waiting.slice();
    f.running = this.running.map((r) => ({ ...r }));
    f.lastStart = this.lastStart.slice();
    f.refreshing = this.refreshing.slice();
    f.nextArrival = f.nextArrival.map((t) => this.now + t);
    return f;
  }

  view(): View {
    let refreshesRunning = 0;
    for (const r of this.running) if (r.source >= 0) refreshesRunning++;
    return {
      now: this.now,
      free: this.free,
      scenario: this.sc,
      waiting: this.waiting,
      ages: this.sc.sources.map((_, i) => (this.refreshing[i] ? -1 : this.now - this.staleFrom(i))),
      left: this.sc.sources.map((s) => (s.period ? nextPublication(s, this.now) - this.now : Infinity)),
      refreshesRunning,
    };
  }

  apply(act: NonNullable<Action>): void {
    if (act.kind === "request") {
      const w = this.waiting[act.index];
      const c = this.sc.classes[w.cls];
      if (this.now > this.warmup) this.cost += c.I - value(c, this.now - w.arrival);
      this.waiting.splice(act.index, 1);
      this.running.push({ end: this.now + w.size, source: -1, start: this.now });
    } else {
      this.refreshing[act.source] = true;
      this.running.push({ end: this.now + this.sc.sources[act.source].size, source: act.source, start: this.now });
    }
    this.free--;
    this.version++;
  }

  /** Moves to the next event: an arrival, the end of a call, or a tick. */
  advance(tick: number, horizon: number): number {
    const sc = this.sc;
    let next = Math.min(this.now + tick, horizon);
    for (const t of this.nextArrival) next = Math.min(next, t);
    for (const r of this.running) next = Math.min(next, r.end);
    const from = Math.max(this.now, this.warmup);
    if (next > from) {
      for (let i = 0; i < sc.sources.length; i++) {
        const base = this.staleFrom(i);
        const a0 = Math.max(0, from - base);
        const a1 = Math.max(0, next - base);
        this.cost += (sc.sources[i].w * (a1 * a1 - a0 * a0)) / 2;
      }
    }
    const dt = next - this.now;
    this.now = next;
    for (let k = this.running.length - 1; k >= 0; k--) {
      const r = this.running[k];
      if (r.end > this.now) continue;
      if (r.source >= 0) {
        this.lastStart[r.source] = r.start; // the new data is as old as the start of its call
        this.refreshing[r.source] = false;
      }
      this.running.splice(k, 1);
      this.free++;
      this.version++;
      this.hold = false;
    }
    for (let j = 0; j < sc.classes.length; j++) {
      while (this.nextArrival[j] <= this.now) {
        this.waiting.push({ cls: j, arrival: this.nextArrival[j], size: sc.classes[j].size });
        this.nextArrival[j] += -Math.log(1 - this.streams[j]()) / sc.classes[j].rate;
        this.version++;
        this.hold = false;
      }
    }
    for (let k = this.waiting.length - 1; k >= 0; k--) {
      const c = sc.classes[this.waiting[k].cls];
      if (this.now - this.waiting[k].arrival >= c.E) {
        if (this.now > this.warmup) this.cost += c.I;
        this.waiting.splice(k, 1);
      }
    }
    return dt;
  }

  run(policy: Policy, horizon: number, tick: number): void {
    while (this.now < horizon) {
      const dt = this.advance(tick, horizon);
      policy.observe?.(this.view(), dt);
      while (this.free > 0 && !this.hold) {
        const act = policy.decide(this.view(), this);
        if (!act) break;
        this.apply(act);
      }
    }
  }

  /** The cost that the state at the end of a short run still causes, against a fresh state.
   * For a source it is the relative value of its age, when the source is refreshed at
   * its best period for the price. */
  terminal(price: number): number {
    let total = 0;
    for (let i = 0; i < this.sc.sources.length; i++) {
      const s = this.sc.sources[i];
      const age = this.now - this.staleFrom(i);
      if (s.period) {
        // A source on a schedule: the harm until its next publication.
        if (age > 0) total += s.w * age * (nextPublication(s, this.now) - this.now);
        continue;
      }
      const period = Math.sqrt((2 * price * s.size) / s.w);
      total += age < period ? s.w * (period * age - (age * age) / 2) : s.w * ((period * period) / 2 + (age - period));
    }
    for (const w of this.waiting) {
      const c = this.sc.classes[w.cls];
      total += c.I - value(c, this.now - w.arrival);
    }
    return total;
  }
}

// ---------- scenarios ----------

type Mix = (rate: number) => RequestClass;
const chat: Mix = (rate) => ({ name: "chat", rate, I: 10, D: 1, E: 4, r: 0.2, size: 0.5 });
const batch: Mix = (rate) => ({ name: "batch", rate, I: 4, D: 10, E: 40, r: 0.2, size: 2 });
const report: Mix = (rate) => ({ name: "report", rate, I: 20, D: 20, E: 60, r: 0.2, size: 4 });
// The same classes with an expiry that is a few call times away.
const chatShort: Mix = (rate) => ({ name: "chat", rate, I: 10, D: 0.5, E: 1.5, r: 0.2, size: 0.5 });
const batchShort: Mix = (rate) => ({ name: "batch", rate, I: 4, D: 3, E: 8, r: 0.2, size: 2 });
const reportShort: Mix = (rate) => ({ name: "report", rate, I: 20, D: 6, E: 14, r: 0.2, size: 4 });

/** Sources with weights from 0.01 to 1 and sizes from 0.5 to 4. */
function sources(count: number): Source[] {
  return Array.from({ length: count }, (_, i) => ({
    w: 0.01 * Math.pow(100, (i % 7) / 6),
    size: [0.5, 1, 2, 4][i % 4],
  }));
}

/** `load` is the room that the requests need, as a fraction of the slots. */
function scenario(slots: number, load: number, sourcesForEachSlot: number, short = false): Scenario {
  const room = slots * load;
  const [a, b, c] = short ? [chatShort, batchShort, reportShort] : [chat, batch, report];
  // Half of the room for chat, three tenths for batch, two tenths for reports.
  return {
    name: `${slots} slots, request load ${load}, ${sourcesForEachSlot * slots} sources${short ? ", short expiries" : ""}`,
    slots,
    classes: [a((room * 0.5) / 0.5), b((room * 0.3) / 2), c((room * 0.2) / 4)],
    sources: sources(sourcesForEachSlot * slots),
  };
}

const MARGIN = Number(process.env.MARGIN ?? 1);
const HORIZON = Number(process.env.HORIZON ?? 25);
const SAMPLES = Number(process.env.SAMPLES ?? 12);
/** Sources that publish on a schedule. `demand` is the room that one refresh for each
 * publication needs, as a fraction of the slots. `aligned`: all publish at the same times. */
function scheduled(slots: number, demand: number, aligned: boolean): Source[] {
  const out: Source[] = [];
  let room = 0;
  for (let i = 0; room < demand * slots; i++) {
    const size = [0.5, 1, 2, 4][i % 4];
    const period = [8, 16, 32, 64][(i + Math.floor(i / 4)) % 4];
    out.push({ w: 0.01 * Math.pow(100, (i % 7) / 6), size, period, offset: aligned ? 0 : ((i * 0.618034) % 1) * period });
    room += size / period;
  }
  return out;
}
function calendarScenario(slots: number, load: number, demand: number, aligned: boolean, mixed = false): Scenario {
  const base = scenario(slots, load, mixed ? 2 : 0);
  const srcs = scheduled(slots, demand, aligned);
  return {
    ...base,
    name: `${slots} slots, request load ${load}, ${srcs.length} sources on a schedule that want ${demand} of the room` +
      `${aligned ? ", all publish together" : ""}${mixed ? `, and ${base.sources.length} other sources` : ""}`,
    sources: [...base.sources, ...srcs],
  };
}

const args = process.argv.slice(2);
const withPlanner = args.includes("--rollout");
const withCalendar = args.includes("--calendar");
const onlyStartTests = args.includes("--start-tests");
const onlyCandidate = args.includes("--candidate");
const onlyPrices = args.includes("--prices");
const onlyAdded = args.includes("--added");
const only = args.filter((a) => !a.startsWith("--"));

const SCENARIOS: Scenario[] = [];
if (withCalendar) {
  const slotCounts = withPlanner ? [2] : [2, 8, 32];
  for (const slots of slotCounts) {
    for (const load of [0.3, 0.9]) {
      for (const demand of [0.4, 1.0]) {
        for (const aligned of [false, true]) SCENARIOS.push(calendarScenario(slots, load, demand, aligned));
      }
    }
  }
  if (!withPlanner) {
    SCENARIOS.push(calendarScenario(8, 0.6, 2.0, false), calendarScenario(8, 1.2, 0.4, false));
    SCENARIOS.push(calendarScenario(8, 0.6, 0.4, false, true), calendarScenario(8, 0.6, 1.0, true, true));
  }
} else if (withPlanner) {
  for (const short of [false, true]) {
    for (const load of [0.6, 1.2]) SCENARIOS.push(scenario(2, load, 4, short));
  }
} else {
  for (const slots of [2, 8, 32]) {
    for (const load of [0.3, 0.6, 0.9, 1.2]) SCENARIOS.push(scenario(slots, load, 4));
  }
  SCENARIOS.push(scenario(8, 0.6, 1), scenario(8, 0.6, 16));
  for (const slots of [2, 4, 8]) {
    for (const load of [0.6, 1.2]) SCENARIOS.push(scenario(slots, load, 4, true));
  }
}

const seeds = withPlanner ? [1, 2] : [1, 2, 3];
const [horizon, warmup] = withPlanner ? [900, 150] : withCalendar ? [3200, 640] : [5000, 1000];
for (const sc of SCENARIOS) {
  if (only.length > 0 && !only.some((o) => sc.name.includes(o))) continue;
  const b = bound(sc);
  console.log(`## ${sc.name}`);
  console.log(`price from the bound=${b.price.toFixed(3)} lower bound=${b.cost.toFixed(3)}\n`);
  console.log("| Rule | Cost | Above the bound | Spread of the seeds |");
  console.log("| --- | --- | --- | --- |");
  const count = rules(sc, b.price).length;
  const makers: (() => Policy)[] = [];
  for (let k = 0; k < count; k++) makers.push(() => rules(sc, b.price)[k]);
  if (onlyStartTests) {
    // Rules B, E, F, K and L.
    const keepRules = [1, 4, 5, 10, 11].map((k) => makers[k]);
    makers.length = 0;
    makers.push(...keepRules);
  }
  if (onlyPrices) {
    // Rules A, B, E, H, P, the two Q and R, S and T.
    const keepRules = [0, 1, 4, 7, 15, 16, 17, 18, 19, 20, 21].map((k) => makers[k]);
    makers.length = 0;
    makers.push(...keepRules);
  }
  if (onlyAdded) {
    // Rules B, E and U.
    const keepRules = [1, 4, 22].map((k) => makers[k]);
    makers.length = 0;
    makers.push(...keepRules);
  }
  if (onlyCandidate) {
    // Renewal sources: rules B, E, M, N and O. With a schedule: S0, V0, I, M, N and O.
    const keepRules = (withCalendar ? [1, 5, 9, 10, 11, 12] : [1, 4, 12, 13, 14]).map((k) => makers[k]);
    makers.length = 0;
    makers.push(...keepRules);
  }
  if (withPlanner) {
    if (withCalendar) {
      // Keep rules S0, S0.25 and V0, and add a planner on S0.25 and on V0.
      const keepRules = [1, 2, 5].map((k) => makers[k]);
      makers.length = 0;
      makers.push(...keepRules, () => rollout("S0.25", keepRules[1], b.price, HORIZON, SAMPLES), () => rollout("V0", keepRules[2], b.price, HORIZON, SAMPLES));
    } else {
      // Keep rules A, B, E and I, and add a planner on B and on E.
      const keepRules = [0, 1, 4, 8].map((k) => makers[k]);
      makers.length = 0;
      makers.push(...keepRules, () => rollout("B", keepRules[1], b.price, HORIZON, SAMPLES), () => rollout("E", keepRules[2], b.price, HORIZON, SAMPLES));
    }
  }
  for (const make of makers) {
    const runs = seeds.map((seed) => {
      const sim = new Sim(sc, seed, warmup);
      sim.run(make(), horizon, 0.05);
      return sim.cost / (horizon - warmup);
    });
    const mean = runs.reduce((a, x) => a + x, 0) / runs.length;
    const spread = (Math.max(...runs) - Math.min(...runs)) / mean;
    console.log(
      `| ${make().name} | ${mean.toFixed(3)} | ${(100 * (mean / b.cost - 1)).toFixed(1)}% | ${(100 * spread).toFixed(1)}% |`,
    );
  }
  console.log("");
}
