import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateDataset, tickDataset, levelForXp, type DemoSession } from '../src/demo/generate.js';
import { sessionLogEntries } from '../src/demo/session-log.js';
import { writeDataset } from '../src/demo/dataset.js';
import { MockOpenCloud } from '../src/demo/mock-open-cloud.js';
import { unwrap } from '../src/envelope/index.js';
import { evaluate } from '../src/expr/engine.js';

const NOW = 1_789_700_000;
const base = { players: 200, seed: 7, now: NOW, keyTemplate: 'Player_{userId}', envelope: 'documentservice' as const };

describe('demo generator', () => {
  it('is deterministic for a seed', () => {
    const a = generateDataset(base);
    const b = generateDataset(base);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.length).toBeGreaterThan(190);
  });

  it('produces records the demo config can evaluate', async () => {
    const [e] = generateDataset({ ...base, players: 5 });
    const { data } = unwrap('documentservice', e!.value);
    const level = await evaluate('$floor($sqrt(stats.xp / 100)) + 1', data);
    const xp = await evaluate('stats.xp', data);
    expect(level).toBe(levelForXp(xp as number));
    expect(await evaluate('$size(collection)', data)).toBeGreaterThanOrEqual(0);
    expect(await evaluate('$count($objects(inventory.slots))', data)).toBeLessThanOrEqual(8);
    const events = (await evaluate('recentEvents.{ "type": t, "data": $string(d), "ts": ts }', data)) as unknown[];
    expect(Array.isArray(events) || events === undefined).toBe(true);
  });

  it('tick changes roughly the requested fraction and bumps revisions', () => {
    const entries = generateDataset(base);
    const before = new Map(entries.map((e) => [e.key, e.revisionId]));
    const changed = tickDataset(entries, { fraction: 0.2, seed: 3, now: NOW + 7 * 86400 });
    expect(changed).toBeGreaterThan(entries.length * 0.1);
    expect(changed).toBeLessThan(entries.length * 0.3);
    const bumped = entries.filter((e) => before.get(e.key) !== e.revisionId).length;
    expect(bumped).toBe(changed);
  });
});

describe('mock Open Cloud', () => {
  let mock: MockOpenCloud;
  let port: number;
  let entries: ReturnType<typeof generateDataset>;

  beforeAll(async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-demo-'));
    entries = generateDataset({ ...base, players: 30 });
    await writeDataset(dir, 'PlayerData', entries);
    mock = new MockOpenCloud({ dataDir: dir, universeId: '1', apiKey: 'k', rpm: 40 });
    port = await mock.listen(0);
  });
  afterAll(() => mock.close());

  const get = (p: string, key = 'k') => fetch(`http://localhost:${port}${p}`, { headers: { 'x-api-key': key } });

  it('rejects a bad api key', async () => {
    const r = await get('/cloud/v2/universes/1/data-stores/PlayerData/entries', 'nope');
    expect(r.status).toBe(401);
  });

  it('lists with pagination and gets an entry with metadata', async () => {
    const ids: string[] = [];
    let token: string | undefined;
    do {
      const r = await get(`/cloud/v2/universes/1/data-stores/PlayerData/entries?maxPageSize=12${token ? `&pageToken=${token}` : ''}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('x-ratelimit-limit')).toBe('40');
      const body = (await r.json()) as { dataStoreEntries: { id: string }[]; nextPageToken?: string };
      ids.push(...body.dataStoreEntries.map((e) => e.id.replace(/^global\//, '')));
      token = body.nextPageToken;
    } while (token);
    expect(ids.length).toBe(entries.length);

    const r = await get(`/cloud/v2/universes/1/data-stores/PlayerData/entries/${ids[0]}`);
    const body = (await r.json()) as { id: string; revisionCreateTime: string; createTime: string; value: { data: unknown } };
    expect(body.id).toBe(`global/${ids[0]}`);
    expect(body.createTime).toMatch(/T/);
    expect(body.value.data).toBeTruthy();

    const missing = await get('/cloud/v2/universes/1/data-stores/PlayerData/entries/Player_0');
    expect(missing.status).toBe(404);
    const wrongUniverse = await get('/cloud/v2/universes/2/data-stores/PlayerData/entries');
    expect(wrongUniverse.status).toBe(403);
  });

  it('throttles with 429 once the per-minute budget is spent', async () => {
    let last = 200;
    for (let i = 0; i < 60 && last !== 429; i++) {
      last = (await get('/cloud/v2/universes/1/data-stores/PlayerData/entries?maxPageSize=1')).status;
    }
    expect(last).toBe(429);
    expect(mock.stats.throttled).toBeGreaterThan(0);
  });
});

describe('demo session telemetry', () => {
  const sessionsOf = () => {
    const played: DemoSession[] = [];
    const entries = generateDataset({ ...base, players: 120 });
    tickDataset(entries, { fraction: 0.5, seed: 9, now: NOW + 7 * 86400, onSession: (s) => played.push(s) });
    return played;
  };
  type Seg = { userId: number; session: string; part: number; startedAt: number; endedAt: number; final?: boolean; wallet: { coins: { ins: { play?: number } | never[] }; xp: { start: number; end: number } } };
  const segs = (keys: ReturnType<typeof sessionLogEntries>) => keys.flatMap((k) => (k.value as { sessions: Seg[] }).sessions.map((s) => ({ ...s, key: k.key, server: (k.value as { server: string }).server })));

  it('a tick plays nothing after its now', () => {
    const played = sessionsOf();
    expect(played.length).toBeGreaterThan(30);
    expect(Math.max(...played.map((s) => s.start + s.seconds))).toBeLessThanOrEqual(NOW + 7 * 86400);
  });

  it('is deterministic and keys are <date>/<server>/<n>, numbered per server', () => {
    const played = sessionsOf();
    const a = sessionLogEntries(played, { seed: 5 });
    expect(JSON.stringify(sessionLogEntries(played, { seed: 5 }))).toBe(JSON.stringify(a));
    for (const k of a) expect(k.key).toMatch(/^\d{4}-\d{2}-\d{2}\/(studio-)?[0-9a-f]+\/\d+$/);
    const byServer = new Map<string, number[]>();
    for (const k of a) {
      const [, server, n] = k.key.split('/');
      byServer.set(server!, [...(byServer.get(server!) ?? []), Number(n)]);
    }
    for (const ns of byServer.values()) expect(ns.sort((x, y) => x - y)).toEqual(ns.map((_, i) => i + 1));
  });

  it('splits long sessions into segments whose numbers add up to the session', () => {
    const played = sessionsOf();
    const all = segs(sessionLogEntries(played, { seed: 5, duplicateFraction: 0, crashFraction: 0, testSessions: 0 }));
    expect(all.length).toBe(new Set(all.map((s) => `${s.session}:${s.part}`)).size);
    expect(all.some((s) => s.part > 1)).toBe(true);
    for (const s of all) expect(s.endedAt - s.startedAt).toBeLessThanOrEqual(35 * 60);
    const bySession = new Map<string, Seg[]>();
    for (const s of all) bySession.set(s.session, [...(bySession.get(s.session) ?? []), s]);
    expect(bySession.size).toBe(played.length);
    for (const parts of bySession.values()) {
      parts.sort((x, y) => x.part - y.part);
      const p = played.find((x) => x.userId === parts[0]!.userId && x.start === parts[0]!.startedAt)!;
      const earned = parts.reduce((n, s) => n + (Array.isArray(s.wallet.coins.ins) ? 0 : (s.wallet.coins.ins.play ?? 0)), 0);
      expect(earned).toBe(p.coinsEarned);
      expect(parts[0]!.wallet.xp.start).toBe(p.xpStart);
      expect(parts[parts.length - 1]!.wallet.xp.end).toBe(p.xpEnd);
      expect(parts.filter((s) => s.final)).toHaveLength(1);
      expect(parts[parts.length - 1]!.final).toBe(true);
    }
  });

  it('mixes in Studio test sessions, crashes and duplicated writes when asked', () => {
    const all = segs(sessionLogEntries(sessionsOf(), { seed: 5, testSessions: 3, crashFraction: 0.5, duplicateFraction: 0.5 }));
    const studio = all.filter((s) => s.server.startsWith('studio-'));
    expect(studio.length).toBeGreaterThan(0);
    expect(studio.every((s) => s.userId < 0)).toBe(true);
    expect(all.length).toBeGreaterThan(new Set(all.map((s) => `${s.session}:${s.part}`)).size);
    const finals = new Set(all.filter((s) => s.final).map((s) => s.session));
    expect(new Set(all.map((s) => s.session)).size).toBeGreaterThan(finals.size);
  });
});
