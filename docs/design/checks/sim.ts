// Check 3: a simulation of larger cases, with a lower bound.
//
// Run: node --experimental-strip-types sim.ts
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

type RequestClass = { name: string; rate: number; I: number; D: number; E: number; r: number; size: number };
type Source = { w: number; size: number };
type Scenario = { name: string; slots: number; classes: RequestClass[]; sources: Source[] };

type Waiting = { cls: number; arrival: number; size: number };
type View = {
  now: number;
  free: number;
  scenario: Scenario;
  waiting: Waiting[];
  /** Age of each source, or -1 while its refresh runs. */
  ages: number[];
  refreshesRunning: number;
};
type Action = { kind: "request"; index: number } | { kind: "refresh"; source: number } | null;
type Policy = { name: string; decide(view: View): Action; observe?(view: View, dt: number): void };

// ---------- value functions ----------

const earlyLoss = (c: RequestClass) => (c.r * c.D) / (c.E - c.D + c.r * c.D);
function value(c: RequestClass, t: number): number {
  if (t >= c.E) return 0;
  const f = earlyLoss(c);
  return t <= c.D ? c.I * (1 - (f * t) / c.D) : (c.I * (1 - f) * (c.E - t)) / (c.E - c.D);
}

// ---------- the lower bound and the price ----------

function sourceCost(s: Source, P: number): { cost: number; period: number } {
  const period = Math.max(s.size, Math.sqrt((2 * P * s.size) / s.w));
  return { cost: s.w * (period / 2 + s.size) + (P * s.size) / period, period };
}
function relaxedCost(sc: Scenario, P: number): number {
  let total = -P * sc.slots;
  for (const c of sc.classes) total += c.rate * Math.min(P * c.size, c.I);
  for (const s of sc.sources) total += sourceCost(s, P).cost;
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

// ---------- policies ----------

/** The mean loss rate of a request over the next `ahead` time units, for each unit of room. */
function requestRate(sc: Scenario, w: Waiting, now: number, ahead: number): number {
  const c = sc.classes[w.cls];
  const t = now - w.arrival;
  return (value(c, t) - value(c, t + ahead)) / ahead / w.size;
}
const netRate = (s: Source, age: number, P: number) => (s.w * age * age * 0.5 - P * s.size) / (age * s.size);

type IndexOptions = {
  name: string;
  /** The price of one slot for one time unit. A function, so that a policy can learn it. */
  price: () => number;
  refreshRank: (s: Source, age: number, P: number) => number;
  /** Requests always go before refreshes. */
  requestsFirst?: boolean;
  /** A request starts only while its value is above the price of its room. */
  keep?: boolean;
  /** The window of the lookahead for a request, as a multiple of the time to its expiry. */
  window?: number;
  /** A refresh starts only when its gain is above the waiting that it causes. */
  gate?: boolean;
  requestRank?: (sc: Scenario, w: Waiting, now: number, ahead: number) => number;
  observe?: (view: View, dt: number) => void;
  debug?: () => unknown;
};
function indexPolicy(o: IndexOptions): Policy & { debug?: () => unknown } {
  return {
    name: o.name,
    observe: o.observe,
    debug: o.debug,
    decide(v) {
      const sc = v.scenario;
      const P = o.price();
      // The expected time to the next free slot. It is the horizon of the lookahead.
      const meanSize = 1;
      const ahead = meanSize / sc.slots;
      let bestReq = -1;
      let bestReqRank = -Infinity;
      const rank = o.requestRank ?? requestRate;
      for (let i = 0; i < v.waiting.length; i++) {
        const wt = v.waiting[i];
        const cl = sc.classes[wt.cls];
        if (o.keep && value(cl, v.now - wt.arrival) < P * wt.size) continue;
        const span = o.window ? o.window * (cl.E - (v.now - wt.arrival)) : ahead;
        const x = rank(sc, wt, v.now, Math.max(span, 1e-6));
        if (x > bestReqRank) [bestReq, bestReqRank] = [i, x];
      }
      let bestSrc = -1;
      let bestSrcRank = -Infinity;
      const load = sc.classes.reduce((a, c) => a + c.rate * c.size, 0);
      for (let i = 0; i < sc.sources.length; i++) {
        const age = v.ages[i];
        if (age <= 0) continue;
        const s = sc.sources[i];
        if (o.gate) {
          const short = Math.max(0, load - (sc.slots - v.refreshesRunning - 1));
          const meanReqSize = load / sc.classes.reduce((a, c) => a + c.rate, 1e-12);
          const meanRate = sc.classes.reduce((a, c) => a + c.rate * ((c.I * earlyLoss(c)) / c.D), 0) /
            sc.classes.reduce((a, c) => a + c.rate, 1e-12);
          const waiting = (meanRate * (short / meanReqSize) * s.size * s.size) / 2;
          if (s.w * age * age * 0.5 - P * s.size <= waiting) continue;
        }
        const x = o.refreshRank(s, age, P);
        if (x > bestSrcRank) [bestSrc, bestSrcRank] = [i, x];
      }
      if (bestReq >= 0 && (o.requestsFirst || bestSrc < 0 || bestReqRank >= bestSrcRank)) {
        return { kind: "request", index: bestReq };
      }
      if (bestSrc >= 0 && bestSrcRank > 0) return { kind: "refresh", source: bestSrc };
      return null;
    },
  };
}

function policies(sc: Scenario, oracle: number): Policy[] {
  const harm = (s: Source, age: number) => (s.w * age * age) / (2 * s.size);
  const expiryFirst = (scn: Scenario, w: Waiting, now: number) => -(scn.classes[w.cls].E - (now - w.arrival));
  const importanceFirst = (scn: Scenario, w: Waiting, now: number) =>
    scn.classes[w.cls].I * 1e6 - (scn.classes[w.cls].E - (now - w.arrival));
  // A price that the policy learns. It rises while more units are worth their room than
  // the pool has slots, and it falls while slots are free.
  let learned = 1;
  const step = 0.05;
  return [
    indexPolicy({ name: "loss rate against net rate, price from the bound", price: () => oracle, refreshRank: netRate }),
    indexPolicy({
      name: "the same, and a request must be worth the price of its room",
      price: () => oracle,
      refreshRank: netRate,
      keep: true,
    }),
    indexPolicy({
      name: "the same, lookahead over half of the time to the expiry",
      price: () => oracle,
      refreshRank: netRate,
      keep: true,
      window: 0.5,
    }),
    indexPolicy({
      name: "the same, lookahead over all of the time to the expiry",
      price: () => oracle,
      refreshRank: netRate,
      keep: true,
      window: 1,
    }),
    indexPolicy({
      name: "loss rate against net rate, with the test of gain against the waiting caused",
      price: () => oracle,
      refreshRank: netRate,
      gate: true,
    }),
    indexPolicy({
      name: "the same as the second rule, with a learned price",
      price: () => learned,
      refreshRank: netRate,
      keep: true,
      debug: () => learned,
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
    indexPolicy({ name: "requests first by loss rate, refreshes by harm", price: () => 0, refreshRank: harm, requestsFirst: true }),
    indexPolicy({
      name: "requests first by earliest expiry, refreshes by harm",
      price: () => 0,
      refreshRank: harm,
      requestsFirst: true,
      requestRank: expiryFirst,
    }),
    indexPolicy({
      name: "requests first by importance, refreshes by harm",
      price: () => 0,
      refreshRank: harm,
      requestsFirst: true,
      requestRank: importanceFirst,
    }),
    indexPolicy({ name: "all by slope", price: () => 0, refreshRank: (s, age) => (s.w * age) / s.size }),
  ];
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

function simulate(sc: Scenario, policy: Policy, seed: number, horizon: number, warmup: number, tick: number): number {
  // Each class has its own stream of arrivals, so every policy sees the same arrivals.
  const streams = sc.classes.map((_, j) => rng(seed * 1000 + j));
  const nextArrival = sc.classes.map((c, j) => -Math.log(1 - streams[j]()) / c.rate);
  const waiting: Waiting[] = [];
  const lastStart = sc.sources.map((_, i) => -((i * 7919) % 97) / 97); // spread the first ages
  const running: { end: number; source: number; start: number }[] = [];
  const refreshing = sc.sources.map(() => false);
  let free = sc.slots;
  let now = 0;
  let cost = 0;
  const view = (): View => ({
    now,
    free,
    scenario: sc,
    waiting,
    ages: sc.sources.map((_, i) => (refreshing[i] ? -1 : now - lastStart[i])),
    refreshesRunning: running.reduce((a, r) => a + (r.source >= 0 ? 1 : 0), 0),
  });
  while (now < horizon) {
    // The next event: an arrival, the end of a call, or a tick.
    let next = now + tick;
    for (const t of nextArrival) next = Math.min(next, t);
    for (const r of running) next = Math.min(next, r.end);
    next = Math.min(next, horizon);
    const from = Math.max(now, warmup);
    if (next > from) {
      for (let i = 0; i < sc.sources.length; i++) {
        const a0 = from - lastStart[i];
        const a1 = next - lastStart[i];
        cost += (sc.sources[i].w * (a1 * a1 - a0 * a0)) / 2;
      }
    }
    const dt = next - now;
    now = next;
    for (let k = running.length - 1; k >= 0; k--) {
      if (running[k].end <= now) {
        const r = running[k];
        if (r.source >= 0) {
          // The new data is as old as the start of its call.
          lastStart[r.source] = r.start;
          refreshing[r.source] = false;
        }
        running.splice(k, 1);
        free++;
      }
    }
    for (let j = 0; j < sc.classes.length; j++) {
      while (nextArrival[j] <= now) {
        waiting.push({ cls: j, arrival: nextArrival[j], size: sc.classes[j].size });
        nextArrival[j] += -Math.log(1 - streams[j]()) / sc.classes[j].rate;
      }
    }
    for (let k = waiting.length - 1; k >= 0; k--) {
      const c = sc.classes[waiting[k].cls];
      if (now - waiting[k].arrival >= c.E) {
        if (now > warmup) cost += c.I;
        waiting.splice(k, 1);
      }
    }
    policy.observe?.(view(), dt);
    while (free > 0) {
      const act = policy.decide(view());
      if (!act) break;
      if (act.kind === "request") {
        const w = waiting[act.index];
        const c = sc.classes[w.cls];
        if (now > warmup) cost += c.I - value(c, now - w.arrival);
        waiting.splice(act.index, 1);
        running.push({ end: now + w.size, source: -1, start: now });
      } else {
        refreshing[act.source] = true;
        running.push({ end: now + sc.sources[act.source].size, source: act.source, start: now });
      }
      free--;
    }
  }
  return cost / (horizon - warmup);
}

// ---------- scenarios ----------

const chat = (rate: number): RequestClass => ({ name: "chat", rate, I: 10, D: 1, E: 4, r: 0.2, size: 0.5 });
const batch = (rate: number): RequestClass => ({ name: "batch", rate, I: 4, D: 10, E: 40, r: 0.2, size: 2 });
const report = (rate: number): RequestClass => ({ name: "report", rate, I: 20, D: 20, E: 60, r: 0.2, size: 4 });

/** Sources with weights from 0.01 to 1 and sizes from 0.5 to 4. */
function sources(count: number): Source[] {
  return Array.from({ length: count }, (_, i) => ({
    w: 0.01 * Math.pow(100, (i % 7) / 6),
    size: [0.5, 1, 2, 4][i % 4],
  }));
}

/** `load` is the room that the requests need, as a fraction of the slots. */
function scenario(slots: number, load: number, sourcesForEachSlot: number): Scenario {
  const room = slots * load;
  // Half of the room for chat, three tenths for batch, two tenths for reports.
  return {
    name: `${slots} slots, request load ${load}, ${sourcesForEachSlot * slots} sources`,
    slots,
    classes: [chat((room * 0.5) / 0.5), batch((room * 0.3) / 2), report((room * 0.2) / 4)],
    sources: sources(sourcesForEachSlot * slots),
  };
}

const SCENARIOS: Scenario[] = [];
for (const slots of [2, 8, 32]) {
  for (const load of [0.3, 0.6, 0.9, 1.2]) SCENARIOS.push(scenario(slots, load, 4));
}
SCENARIOS.push(scenario(8, 0.6, 1), scenario(8, 0.6, 16));

const only = process.argv.slice(2);
const seeds = [1, 2, 3];
for (const sc of SCENARIOS) {
  if (only.length > 0 && !only.some((o) => sc.name.includes(o))) continue;
  const b = bound(sc);
  console.log(`## ${sc.name}`);
  console.log(`price from the bound=${b.price.toFixed(3)} lower bound=${b.cost.toFixed(3)}\n`);
  console.log("| Rule | Cost | Above the bound | Spread of the seeds |");
  console.log("| --- | --- | --- | --- |");
  const names = policies(sc, b.price).map((p) => p.name);
  for (let k = 0; k < names.length; k++) {
    const runs = seeds.map((seed) => simulate(sc, policies(sc, b.price)[k], seed, 6000, 1000, 0.05));
    const mean = runs.reduce((a, x) => a + x, 0) / runs.length;
    const spread = (Math.max(...runs) - Math.min(...runs)) / mean;
    console.log(
      `| ${names[k]} | ${mean.toFixed(3)} | ${(100 * (mean / b.cost - 1)).toFixed(1)}% | ${(100 * spread).toFixed(1)}% |`,
    );
  }
  console.log("");
}
