import type { Directive } from "./parser.js";
import {
  check,
  duration,
  endpoint,
  fail,
  integer,
  once,
} from "./validation.js";

export interface Peer {
  host: string;
  port: number;
  weight: number;
  maxFails: number;
  failTimeout: number;
  maxConns: number;
  backup: boolean;
  down: boolean;
}

export interface Upstream {
  peers: Peer[];
  leastConnections: boolean;
  keepalive: number;
}

export interface Target {
  tls: boolean;
  authority: string;
  host: string;
  port: number;
  uri: string;
}

export function target(node: Directive): Target {
  check(node);
  const match = /^(https?):\/\/([^/?#\s$]+)((?:\/|\$)[^#\s]*)?$/.exec(
    node.args[0]!,
  );
  if (!match) fail(node, "expected a static HTTP or HTTPS URL");
  const tls = match[1] === "https";
  return {
    tls,
    authority: match[2]!,
    ...endpoint(node, match[2]!, tls ? 443 : 80),
    uri: match[3] ?? "",
  };
}

export function compileUpstream(node: Directive): Upstream {
  check(node, 1, 1, true);
  const upstream: Upstream = {
    peers: [],
    leastConnections: false,
    keepalive: 0,
  };
  const seen = new Set<string>();
  for (const d of node.children!) {
    if (d.name !== "server") once(seen, d);
    switch (d.name) {
      case "least_conn":
        check(d, 0);
        upstream.leastConnections = true;
        break;
      case "keepalive":
        check(d);
        upstream.keepalive = integer(d, d.args[0], 1);
        break;
      case "server": {
        check(d, 1, Infinity);
        const peer: Peer = {
          ...endpoint(d, d.args[0]!, 80),
          weight: 1,
          maxFails: 1,
          failTimeout: 10000,
          maxConns: 0,
          backup: false,
          down: false,
        };
        for (const option of d.args.slice(1)) {
          if (option === "backup" || option === "down") {
            peer[option] = true;
            continue;
          }
          const [key, value, extra] = option.split("=");
          if (!value || extra !== undefined)
            fail(d, `invalid parameter "${option}"`);
          switch (key) {
            case "weight":
              peer.weight = integer(d, value, 1);
              break;
            case "max_conns":
              peer.maxConns = integer(d, value);
              break;
            case "max_fails":
              peer.maxFails = integer(d, value);
              break;
            case "fail_timeout":
              peer.failTimeout = duration(d, value);
              break;
            default:
              fail(d, `unknown parameter "${option}"`);
          }
        }
        upstream.peers.push(peer);
        break;
      }
      default:
        fail(d, "unsupported upstream directive");
    }
  }
  if (!upstream.peers.some((p) => !p.backup))
    fail(node, "expected a primary server");
  return upstream;
}

function state(peer: Peer) {
  return { ...peer, active: 0, current: 0, failures: 0, lastFailure: 0 };
}
export type Member = ReturnType<typeof state>;

/** One pool per upstream per running configuration. Requests share weights and failure history. */
export class Pool {
  readonly members: Member[];
  constructor(readonly config: Upstream) {
    this.members = config.peers.map(state);
  }
  acquire(tried: Set<Member>, now = Date.now()): Member | undefined {
    const candidates: Member[] = [];
    let backups = true,
      minimum = Infinity;
    for (const p of this.members) {
      if (
        (p.backup && !backups) ||
        p.down ||
        tried.has(p) ||
        (p.maxConns && p.active >= p.maxConns) ||
        (this.members.length > 1 &&
          p.maxFails &&
          p.failures >= p.maxFails &&
          now - p.lastFailure < p.failTimeout)
      )
        continue;
      // The first eligible primary supersedes every backup, regardless of load.
      if (backups && !p.backup) {
        backups = false;
        candidates.length = 0;
        minimum = Infinity;
      }
      if (this.config.leastConnections) {
        const load = p.active / p.weight;
        if (load > minimum) continue;
        if (load < minimum) {
          minimum = load;
          candidates.length = 0;
        }
      }
      candidates.push(p);
    }
    if (!candidates.length) return;
    let total = 0,
      best = candidates[0]!;
    for (const p of candidates) {
      total += p.weight;
      p.current += p.weight;
      if (p.current > best.current) best = p;
    }
    best.current -= total;
    best.active++;
    tried.add(best);
    return best;
  }
  release(peer: Member, failed: boolean, now = Date.now()) {
    peer.active--;
    if (!failed) {
      peer.failures = 0;
      return;
    }
    peer.failures =
      now - peer.lastFailure > peer.failTimeout ? 1 : peer.failures + 1;
    peer.lastFailure = now;
  }
}
