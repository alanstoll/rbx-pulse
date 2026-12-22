/**
 * The demo game's session telemetry: a write-once "stream" store, as games write it.
 * Every server flushes the sessions that ended (or crossed a segment boundary) every few
 * minutes to one new key, `<yyyy-mm-dd>/<server>/<n>`, whose value holds a small header
 * and a list of session segments for many players. The numbers come from the same
 * simulated play sessions that change the player records, so telemetry and records
 * agree. Shaped like real telemetry, warts included: Lua `[]` for empty maps, long
 * sessions split into segments, Studio playtests from test servers, a server that dies
 * before writing a session's last segment, and a retried write landing twice.
 */
import { levelForXp, rng, type DemoEntry, type DemoSession } from './generate.js';

export interface SessionLogOptions {
  seed: number;
  /** A server writes a key at most this often. */
  flushMinutes?: number;
  /** A session segment is closed at the first flush after it has been open this long. */
  segmentMinutes?: number;
  /** Game servers per UTC day; each session lands on one of them. */
  serversPerDay?: number;
  /** Extra Studio playtest sessions (test players, `studio-` servers) to mix in. */
  testSessions?: number;
  /** Share of sessions whose server dies before their last segment is marked final. */
  crashFraction?: number;
  /** Share of keys whose first segment is written again into the server's next key. */
  duplicateFraction?: number;
  /** Place id written in the header. */
  placeId?: number;
}

const DEVICES = ['touch', 'touch', 'touch', 'keyboard', 'keyboard', 'gamepad'] as const;

const iso = (unix: number): string => new Date(unix * 1000).toISOString();
const day = (unix: number): string => iso(unix).slice(0, 10);
const hex = (rand: () => number, n: number): string => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
const luaMap = <T>(m: Record<string, T>): Record<string, T> | never[] => (Object.keys(m).length ? m : []);
const levelAt = (s: DemoSession, levelStart: number, t: number): number => levelStart + s.levels.filter((l) => l.at <= t).length;

/** Split `total` across parts in proportion to their lengths, exactly. */
function share(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const out = weights.map((w) => Math.floor((total * w) / sum));
  out[out.length - 1]! += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/** Seconds spent in each frame-rate bucket (<20, 20-30, 30-45, 45-55, >=55 fps). */
function fps(rand: () => number, seconds: number, device: string): number[] {
  const weights = device === 'touch' ? [0.05, 0.15, 0.4, 0.25, 0.15] : [0.01, 0.02, 0.07, 0.2, 0.7];
  const noisy = weights.map((w) => w * (0.5 + rand()));
  return share(seconds, noisy);
}

interface Item {
  server: string;
  flushAt: number;
  body: Record<string, unknown>;
}

function segments(s: DemoSession, rand: () => number, server: string, o: Required<SessionLogOptions>): Item[] {
  const flush = o.flushMinutes * 60;
  const end = s.start + s.seconds;
  // Cut points: the first flush after each segment has been open `segmentMinutes`.
  const bounds = [s.start];
  for (;;) {
    const last = bounds[bounds.length - 1]!;
    const cut = Math.ceil((last + o.segmentMinutes * 60) / flush) * flush;
    if (cut >= end) break;
    bounds.push(cut);
  }
  bounds.push(end);
  const lengths = bounds.slice(1).map((b, i) => b - bounds[i]!);
  const earned = share(s.coinsEarned, lengths);
  const spent = share(s.coinsSpent, lengths);
  const xp = share(s.xpEnd - s.xpStart, lengths);
  const enemies = share(s.enemies, lengths);
  const distance = share(s.distance, lengths);
  const gemDrop = s.gemsEnd - s.gemsStart;
  const device = DEVICES[Math.floor(rand() * DEVICES.length)]!;
  const session = `${hex(rand, 8)}-${hex(rand, 4)}-${hex(rand, 4)}-${hex(rand, 4)}-${hex(rand, 12)}`;
  const levelStart = levelForXp(s.xpStart);
  const crashed = rand() < o.crashFraction;

  let coins = s.coinsStart;
  let xpSoFar = s.xpStart;
  const items: Item[] = [];
  for (let i = 0; i < lengths.length; i++) {
    const from = bounds[i]!;
    const to = bounds[i + 1]!;
    const last = i === lengths.length - 1;
    const finds: Record<string, number> = {};
    for (const f of s.finds) if (f.at >= from && (f.at < to || (last && f.at <= to))) finds[f.id] = (finds[f.id] ?? 0) + 1;
    const inPart = (at: number) => at >= from && (at < to || (last && at <= to));
    const events = [
      ...s.quests.filter((q) => inPart(q.at)).map((q) => ({ t: q.at - s.start, k: 'quest', id: q.id })),
      ...s.levels.filter((l) => inPart(l.at)).map((l) => ({ t: l.at - s.start, k: 'level', id: String(l.level) })),
      ...s.finds.filter((f) => inPart(f.at)).map((f) => ({ t: f.at - s.start, k: 'find', id: f.id })),
    ].sort((a, b) => a.t - b.t);
    const coinsEnd = coins + earned[i]! - spent[i]!;
    const gems = last ? gemDrop : 0;
    const body: Record<string, unknown> = {
      userId: s.userId,
      session,
      part: i + 1,
      joinedAt: s.start,
      startedAt: from,
      endedAt: to,
      ...(last && !crashed ? { final: true, leftAt: to } : {}),
      device,
      levelStart: levelAt(s, levelStart, from),
      levelEnd: levelAt(s, levelStart, to),
      wallet: {
        coins: { start: coins, end: coinsEnd, ins: luaMap(earned[i]! ? { play: earned[i]! } : {}), outs: luaMap(spent[i]! ? { shop: spent[i]! } : {}) },
        gems: { start: s.gemsStart, end: s.gemsStart + gems, ins: luaMap(gems ? { drop: gems } : {}), outs: [] },
        xp: { start: xpSoFar, end: xpSoFar + xp[i]!, ins: luaMap(xp[i]! ? { play: xp[i]! } : {}), outs: [] },
      },
      combat: { enemiesDefeated: enemies[i]! },
      movement: { distance: distance[i]! },
      finds: luaMap(finds),
      fps: fps(rand, to - from, device),
      events,
    };
    coins = coinsEnd;
    xpSoFar += xp[i]!;
    items.push({ server, flushAt: Math.ceil(to / flush) * flush, body });
  }
  return items;
}

/**
 * Pack sessions into flush keys. Deterministic for a seed. Returns one DemoEntry per key,
 * ready for `writeDataset` (the mock serves it like any datastore).
 */
export function sessionLogEntries(sessions: DemoSession[], opts: SessionLogOptions): DemoEntry[] {
  const o: Required<SessionLogOptions> = {
    flushMinutes: 5,
    segmentMinutes: 30,
    serversPerDay: 3,
    testSessions: 2,
    crashFraction: 0.02,
    duplicateFraction: 0.01,
    placeId: 424242,
    ...opts,
  };
  const rand = rng(o.seed);
  const servers = new Map<string, string[]>();
  const serverFor = (unix: number): string => {
    const d = day(unix);
    let pool = servers.get(d);
    if (!pool) servers.set(d, (pool = Array.from({ length: o.serversPerDay }, () => hex(rand, 32))));
    return pool[Math.floor(rand() * pool.length)]!;
  };

  const items: Item[] = [];
  for (const s of sessions) items.push(...segments(s, rand, serverFor(s.start), o));
  // Studio playtests: test players (negative ids) on a `studio-` server, replaying a real session's shape.
  for (let i = 0; i < o.testSessions && sessions.length; i++) {
    const template = sessions[Math.floor(rand() * sessions.length)]!;
    items.push(...segments({ ...template, userId: -(i + 1) }, rand, `studio-${hex(rand, 20)}`, o));
  }

  // One key per server per flush, numbered per server in time order.
  const byServer = new Map<string, Map<number, Record<string, unknown>[]>>();
  for (const it of items) {
    const flushes = byServer.get(it.server) ?? new Map<number, Record<string, unknown>[]>();
    byServer.set(it.server, flushes);
    const list = flushes.get(it.flushAt) ?? [];
    list.push(it.body);
    flushes.set(it.flushAt, list);
  }
  const out: DemoEntry[] = [];
  for (const [server, flushes] of byServer) {
    const ordered = [...flushes.entries()].sort((a, b) => a[0] - b[0]);
    ordered.forEach(([flushAt, list], i) => {
      // A write that timed out but landed, retried into the next key.
      const next = ordered[i + 1];
      if (next && rand() < o.duplicateFraction) next[1].push(structuredClone(list[0]!));
      out.push({
        key: `${day(flushAt)}/${server}/${i + 1}`,
        userId: 0,
        createTime: iso(flushAt),
        revisionCreateTime: iso(flushAt),
        revisionId: `f${flushAt}`,
        value: { v: 1, server, placeId: o.placeId, flushedAt: flushAt, dropped: 0, sessions: list },
      });
    });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
