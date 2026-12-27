import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "./context.js";
import type { Directive } from "./parser.js";
import { bytes, check, fail, integer } from "./validation.js";

export interface Zone {
  name: string;
  key: string;
  capacity: number;
  /** Milliseconds between requests. Connection zones count active work instead. */
  interval?: number;
}
export interface RateLimit {
  zone: string;
  burst: number;
  delay: number;
}
export interface ConnectionLimit {
  zone: string;
  count: number;
}

export function compileZone(d: Directive): Zone {
  const rate = d.name === "limit_req_zone";
  check(d, rate ? 3 : 2);
  const args = d.args.slice(1);
  const match = /^zone=([^:]+):(.+)$/.exec(
    args.find((s) => s.startsWith("zone=")) ?? "",
  );
  if (!match) fail(d, "expected zone=name:size");
  const size = bytes({ ...d, args: [match[2]!] });
  if (size < 32768) fail(d, "zone requires at least 32k");
  const zone: Zone = {
    name: match[1]!,
    key: d.args[0]!,
    capacity: Math.floor(size / (rate ? 128 : 64)),
  };
  if (rate) {
    const spec = /^rate=(\d+)r\/([sm])$/.exec(
      args.find((s) => s.startsWith("rate=")) ?? "",
    );
    if (!spec) fail(d, "expected a rate such as 5r/s or 30r/m");
    zone.interval = (spec[2] === "m" ? 60000 : 1000) / integer(d, spec[1], 1);
  }
  return zone;
}
export function rateLimit(d: Directive): RateLimit {
  check(d, 1, 3);
  const limit: RateLimit = { zone: "", burst: 0, delay: 0 };
  const seen = new Set<string>();
  for (const option of d.args) {
    const [name, value, extra] = option.split("=");
    const key = name === "nodelay" ? "delay" : name!;
    if (seen.has(key)) fail(d, `duplicate ${key}`);
    seen.add(key);
    if (option === "nodelay") {
      limit.delay = Infinity;
      continue;
    }
    if (!value || extra !== undefined) fail(d, "invalid parameter");
    if (name === "zone") limit.zone = value;
    else if (name === "burst" || name === "delay")
      limit[name] = integer(d, value, 1);
    else fail(d, "unknown parameter");
  }
  if (!limit.zone) fail(d, "missing zone");
  return limit;
}

interface State {
  zone: Zone;
  entries: Map<string, number>;
}
interface Reservation {
  counted?: boolean;
  rated?: boolean;
  release: (() => void)[];
}

export class TrafficLimits {
  private readonly states = new Map<string, State>();
  private readonly reservations = new WeakMap<Context, Reservation>();
  constructor(zones: Map<string, Zone>, previous?: TrafficLimits) {
    for (const [name, zone] of zones) {
      const prior = previous?.states.get(name);
      const same =
        prior &&
        prior.zone.key === zone.key &&
        prior.zone.interval === zone.interval &&
        prior.zone.capacity === zone.capacity;
      this.states.set(name, same ? prior : { zone, entries: new Map() });
    }
  }
  private rate(ctx: Context): number | undefined {
    const now = performance.now();
    let wait = 0;
    const commit: (() => void)[] = [];
    for (const limit of ctx.settings.rateLimits) {
      const { zone, entries } = this.states.get(limit.zone)!;
      const key = ctx.expand(zone.key);
      if (!key) continue;
      const interval = zone.interval!;
      const debt = Math.max(0, (entries.get(key) ?? now) - now);
      if (debt > limit.burst * interval) return;
      wait = Math.max(wait, debt - limit.delay * interval);
      commit.push(() => {
        entries.delete(key);
        if (entries.size >= zone.capacity)
          entries.delete(entries.keys().next().value!);
        entries.set(key, now + debt + interval);
      });
    }
    for (const save of commit) save();
    return wait;
  }
  private connections(ctx: Context, reservation: Reservation): boolean {
    const increments: (() => void)[] = [];
    for (const limit of ctx.settings.connectionLimits) {
      const { zone, entries } = this.states.get(limit.zone)!;
      const key = ctx.expand(zone.key);
      if (!key) continue;
      const active = entries.get(key) ?? 0;
      if (active >= limit.count || (!active && entries.size >= zone.capacity))
        return false;
      increments.push(() => {
        entries.set(key, active + 1);
        reservation.release.push(() => {
          const remaining = entries.get(key)! - 1;
          if (remaining) entries.set(key, remaining);
          else entries.delete(key);
        });
      });
    }
    for (const increment of increments) increment();
    return true;
  }
  async enter(ctx: Context): Promise<number | undefined> {
    const s = ctx.settings;
    if (!s.rateLimits.length && !s.connectionLimits.length) return;
    const reservation: Reservation = this.reservations.get(ctx) ?? {
      release: [],
    };
    this.reservations.set(ctx, reservation);
    if (s.rateLimits.length && !reservation.rated) {
      reservation.rated = true;
      const wait = this.rate(ctx);
      if (wait === undefined) {
        ctx.vars.set(
          "limit_req_status",
          s.rateDryRun ? "REJECTED_DRY_RUN" : "REJECTED",
        );
        if (!s.rateDryRun) return s.rateStatus;
      } else if (wait > 0) {
        ctx.vars.set(
          "limit_req_status",
          s.rateDryRun ? "DELAYED_DRY_RUN" : "DELAYED",
        );
        if (!s.rateDryRun)
          await delay(Math.ceil(wait), undefined, { signal: ctx.signal });
      } else ctx.vars.set("limit_req_status", "PASSED");
    }
    if (s.connectionLimits.length && !reservation.counted) {
      reservation.counted = true;
      if (this.connections(ctx, reservation))
        ctx.vars.set("limit_conn_status", "PASSED");
      else {
        ctx.vars.set(
          "limit_conn_status",
          s.connectionDryRun ? "REJECTED_DRY_RUN" : "REJECTED",
        );
        if (!s.connectionDryRun) return s.connectionStatus;
      }
    }
  }
  leave(ctx: Context) {
    const reservation = this.reservations.get(ctx);
    if (!reservation) return;
    for (const release of reservation.release) release();
    this.reservations.delete(ctx);
  }
}
