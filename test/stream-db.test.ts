/**
 * Streams end to end against Postgres and the mock server: dated-prefix and full
 * listings, known keys never refetched, test items dropped or flagged, retried items
 * deduplicated, extraction of values, events and group rollups, rebuild, purge, and the
 * one-universe-per-database guard.
 * Skipped unless PULSE_TEST_DATABASE_URL is set. Wipes the pulse tables first.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeDataset } from '../src/demo/dataset.js';
import type { DemoEntry } from '../src/demo/generate.js';
import { MockOpenCloud } from '../src/demo/mock-open-cloud.js';
import { migrate } from '../src/db/migrate.js';
import { resetDatabase } from './helpers/db.js';
import { loadConfig } from '../src/config/load.js';
import { streamSchema, type PulseConfig } from '../src/config/schema.js';
import { OpenCloudClient, RateLimiter, SyncStore, runSync } from '../src/sync/index.js';
import { extractStreams } from '../src/stream/index.js';

const url = process.env.PULSE_TEST_DATABASE_URL;

const DAY1 = '2027-01-14';
const DAY2 = '2027-01-15';
const T0 = Date.parse(`${DAY1}T10:00:00Z`) / 1000;

const part = (player: number, visit: string, n: number, from: number, opts: { last?: boolean; gold?: number; spent?: number } = {}) => ({
  player,
  visit,
  part: n,
  from,
  to: from + 1800,
  ...(opts.last ? { last: true } : {}),
  coins: { gold: { start: 100 * n, end: 100 * n + (opts.gold ?? 10), ins: { quest: opts.gold ?? 10 }, outs: opts.spent ? { shop: opts.spent } : [] } },
  fps: [n, 1, 0],
  log: [{ t: 1, k: 'buy', item: `hat${n}` }],
});

const entry = (key: string, server: string, visits: unknown[]): DemoEntry => ({
  key,
  userId: 0,
  createTime: `${key.slice(0, 10)}T12:00:00Z`,
  revisionCreateTime: `${key.slice(0, 10)}T12:00:00Z`,
  revisionId: 'r1',
  value: { v: 1, server, dropped: 0, visits },
});

describe.skipIf(!url)('streams (Postgres integration)', () => {
  let pool: pg.Pool;
  let mock: MockOpenCloud;
  let dir: string;
  let config: PulseConfig;
  const log = { info: () => {}, warn: (m: string) => console.warn(m) };
  const n = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query(sql, params)).rows[0].n);
  const entries: DemoEntry[] = [
    entry(`${DAY1}/aaa/1`, 'aaa', [part(7, 'v1', 1, T0), part(8, 'v2', 1, T0, { last: true })]),
    entry(`${DAY1}/local-xyz/1`, 'local-xyz', [part(9, 'v3', 1, T0, { last: true })]),
    entry(`${DAY2}/aaa/2`, 'aaa', [part(7, 'v1', 2, T0 + 1800, { last: true, gold: 5, spent: 30 })]),
  ];

  const sync = async (cfg: PulseConfig, opts: { refetch?: boolean; full?: boolean; today?: string } = {}) => {
    const limiter = new RateLimiter({ maxPerMinute: 60_000, budgetFraction: 1 });
    const client = new OpenCloudClient({ baseUrl: cfg.game.baseUrl, apiKey: 'demo-key', universeId: '1', limiter });
    const clock = () => new Date(`${opts.today ?? DAY2}T20:00:00Z`);
    const r = await runSync({ config: cfg, store: new SyncStore(pool), client, limiter, log, ignoreWindow: true, streams: ['visits'], clock, refetch: opts.refetch, full: opts.full });
    return { ...r, s: r.stats.streams!.visits!, requests: client.stats.requests };
  };
  const withStream = (over: Record<string, unknown> = {}): PulseConfig => ({
    ...config,
    streams: [
      streamSchema.parse({
        name: 'ServerLog_v1',
        alias: 'visits',
        items: 'visits',
        discovery: { prefix: '{date}/', lookbackDays: 1 },
        item: { id: 'visit & ":" & part', userId: 'player', start: { expr: 'from' }, end: { expr: 'to' }, group: 'visit', seq: 'part', final: 'last' },
        test: '$contains($batch.server, /^local-/)',
        flatten: { exclude: ['player', 'visit', 'part', 'from', 'to', 'last'] },
        rollup: { rules: [{ path: 'coins.*.start', fn: 'first' }, { path: 'coins.*.end', fn: 'last' }] },
        events: [{ key: 'log', expr: 'log.{"type": k, "ts": $$.from + t, "data": item}' }],
        ...over,
      }),
    ],
  });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    await resetDatabase(pool);
    await migrate(pool);
    dir = await mkdtemp(path.join(tmpdir(), 'pulse-stream-'));
    await writeDataset(dir, 'ServerLog_v1', entries);
    mock = new MockOpenCloud({ dataDir: dir, universeId: '1', apiKey: 'demo-key', rpm: 1_000_000 });
    const port = await mock.listen(0);
    const demo = await loadConfig(path.resolve('examples/demo-game/config'));
    config = { ...demo, game: { ...demo.game, universeId: '1', baseUrl: `http://localhost:${port}` } };
  });
  afterAll(async () => {
    await mock.close();
    await pool.end();
  });

  it('first run lists the whole store, stores items and drops test items', async () => {
    const r = await sync(withStream());
    expect(r.status).toBe('completed');
    expect(r.s).toMatchObject({ listed: 3, known: 0, fetched: 3, items: 3, skippedTest: 1, missing: 0, errors: 0 });
    expect(r.requests).toBe(4);
    expect(await n(`SELECT count(*) AS n FROM stream_batch`)).toBe(3);
    expect(await n(`SELECT skipped_test AS n FROM stream_batch WHERE key LIKE '%local-%'`)).toBe(1);
    expect(await n(`SELECT count(*) AS n FROM stream_item WHERE user_id = 9`)).toBe(0);
    const header = (await pool.query(`SELECT header FROM stream_batch WHERE key = $1`, [`${DAY1}/aaa/1`])).rows[0].header;
    expect(header).toEqual({ v: 1, server: 'aaa', dropped: 0 });
  });

  it('a later run lists only recent days by prefix and never refetches a known key', async () => {
    entries.push(
      // A retried write: v1:2 again, unchanged, alongside a new visit.
      entry(`${DAY2}/aaa/3`, 'aaa', [part(7, 'v1', 2, T0 + 1800, { last: true, gold: 5, spent: 30 }), part(10, 'v4', 1, T0 + 3600, { last: true })]),
    );
    await writeDataset(dir, 'ServerLog_v1', entries);
    mock.invalidate();
    const r = await sync(withStream(), { today: DAY2 });
    // Days DAY1 (lookback) and DAY2: two list requests, one fetch.
    expect(r.s).toMatchObject({ listed: 4, known: 3, fetched: 1, items: 1, replaced: 0 });
    expect(r.requests).toBe(3);
    const cursor = (await pool.query(`SELECT cursor FROM sync_run WHERE id = $1`, [r.runId])).rows[0].cursor;
    expect(cursor.streams.visits.days).toEqual([DAY1, DAY2]);
    expect(await n(`SELECT count(*) AS n FROM stream_item`)).toBe(4);
  });

  it('extract flattens values, harvests events and combines groups by rule', async () => {
    const cfg = withStream();
    const st = await extractStreams(pool, cfg, log);
    expect(st).toMatchObject({ items: 4, errors: {} });
    expect(await n(`SELECT count(*) AS n FROM stream_item WHERE extracted_hash IS NULL`)).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM stream_value WHERE path = '{player}'`)).toBe(0);
    expect(await n(`SELECT num AS n FROM v_stream_value WHERE item_id = 'v1:2' AND key = 'coins.gold.outs.shop'`)).toBe(30);
    expect(await n(`SELECT count(*) AS n FROM stream_event WHERE type = 'buy'`)).toBe(4);

    const g = (await pool.query(`SELECT * FROM stream_group WHERE group_id = 'v1'`)).rows[0];
    expect(g).toMatchObject({ user_id: '7', items: 2, first_seq: 1, last_seq: 2, missing: 0, complete: true, is_test: false });
    const v = Object.fromEntries((await pool.query(`SELECT key, num FROM v_stream_group_value WHERE group_id = 'v1'`)).rows.map((r) => [r.key, r.num]));
    expect(v['coins.gold.start']).toBe(100);
    expect(v['coins.gold.end']).toBe(205);
    expect(v['coins.gold.ins.quest']).toBe(15);
    expect(v['fps.0']).toBe(3);
    expect(await n(`SELECT count(*) AS n FROM stream_group`)).toBe(3);
    expect(await n(`SELECT count(*) AS n FROM stream_group WHERE NOT complete`)).toBe(0);

    const again = await extractStreams(pool, cfg, log);
    expect(again).toMatchObject({ items: 0, groups: 0 });
  });

  it('a config change re-extracts; a rebuild gives the same result', async () => {
    const changed = withStream({ rollup: { default: 'max' } });
    const st = await extractStreams(pool, changed, log);
    expect(st.items).toBe(4);
    expect(await n(`SELECT num AS n FROM v_stream_group_value WHERE group_id = 'v1' AND key = 'coins.gold.ins.quest'`)).toBe(10);
    const before = await n(`SELECT count(*) AS n FROM stream_group_value`);
    await extractStreams(pool, changed, log, { rebuild: true });
    expect(await n(`SELECT count(*) AS n FROM stream_group_value`)).toBe(before);
  });

  it('includeTest keeps test items, flagged, after a refetch', async () => {
    const cfg = withStream({ includeTest: true });
    const r = await sync(cfg, { refetch: true, full: true });
    expect(r.s).toMatchObject({ fetched: 4, items: 1, skippedTest: 0, replaced: 0 });
    await extractStreams(pool, cfg, log);
    expect(await n(`SELECT count(*) AS n FROM stream_item WHERE is_test`)).toBe(1);
    expect(await n(`SELECT count(*) AS n FROM stream_group WHERE is_test AND user_id = 9`)).toBe(1);
  });

  it('an item that comes back with different content replaces the stored one', async () => {
    entries.push(entry(`${DAY2}/aaa/4`, 'aaa', [part(10, 'v4', 1, T0 + 3600, { last: true, gold: 99 })]));
    await writeDataset(dir, 'ServerLog_v1', entries);
    mock.invalidate();
    const cfg = withStream({ includeTest: true });
    const r = await sync(cfg);
    expect(r.s).toMatchObject({ fetched: 1, items: 0, replaced: 1 });
    await extractStreams(pool, cfg, log);
    expect(await n(`SELECT num AS n FROM v_stream_group_value WHERE group_id = 'v4' AND key = 'coins.gold.ins.quest'`)).toBe(99);
  });

  it('purge removes a player from every stream table', async () => {
    const r = await new SyncStore(pool).purge(7);
    expect(r.streamItems).toBe(2);
    expect(await n(`SELECT count(*) AS n FROM stream_group WHERE user_id = 7`)).toBe(0);
    expect(await n(`SELECT count(*) AS n FROM v_stream_value WHERE user_id = 7`)).toBe(0);
  });

  it('refuses a config for another universe', async () => {
    await expect(new SyncStore(pool).claimUniverse('2')).rejects.toThrow(/holds universe 1/);
    await expect(new SyncStore(pool).claimUniverse('1')).resolves.toBeUndefined();
  });
});
