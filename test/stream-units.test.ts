/**
 * Streams without a database: path globs, flattening, splitting a value into items,
 * item fields, group rollups, day planning, and streams.yaml validation.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, ConfigError } from '../src/config/load.js';
import { streamSchema, type StreamConfig } from '../src/config/schema.js';
import { compileGlob, flatten, getPath, withoutPath } from '../src/stream/paths.js';
import { compileStream, itemBindings, itemFields, itemIdentity, splitValue } from '../src/stream/split.js';
import { rollupGroup, type GroupItem } from '../src/stream/rollup.js';
import { addDays, daysBetween, planStreamCursor } from '../src/stream/sync.js';

/** A made-up server log: each key is one server's flush, holding visits split into parts. */
const stream = (over: Partial<Record<string, unknown>> = {}): StreamConfig =>
  streamSchema.parse({
    name: 'ServerLog_v1',
    alias: 'visits',
    items: 'visits',
    discovery: { prefix: '{date}/' },
    item: {
      id: 'visit & ":" & part',
      userId: 'player',
      start: { expr: 'from' },
      end: { expr: 'to' },
      group: 'visit',
      seq: 'part',
      final: 'last = true',
    },
    test: '$contains($batch.server, /^local-/)',
    flatten: { exclude: ['player', 'visit', 'part', 'from', 'to', 'last'] },
    rollup: { rules: [{ path: 'coins.*.start', fn: 'first' }, { path: 'coins.*.end', fn: 'last' }, { path: 'peak*', fn: 'max' }] },
    events: [{ key: 'log', expr: 'log.{"type": k, "ts": $$.from + t, "attrs": $}' }],
    ...over,
  });

const value = {
  v: 1,
  server: 'abc123',
  visits: [
    { player: 42, visit: 'g1', part: 1, from: 1_800_000_000, to: 1_800_001_800, coins: { gold: { start: 10, end: 25, ins: { quest: 15 }, outs: [] } }, fps: [1, 2, 3], peakFriends: 2, mode: 'solo', log: [{ t: 5, k: 'buy', item: 'hat' }] },
    { player: 42, visit: 'g1', part: 2, from: 1_800_001_800, to: 1_800_002_000, last: true, coins: { gold: { start: 25, end: 20, ins: { quest: 1 }, outs: { shop: 6 } } }, fps: [0, 1, 0], peakFriends: 5, mode: 'party', log: [] },
  ],
};

describe('path globs', () => {
  it('match within and across segments', () => {
    expect(compileGlob('coins.*.start').match(['coins', 'gold', 'start'])).toBe(true);
    expect(compileGlob('coins.*.start').match(['coins', 'gold', 'end'])).toBe(false);
    expect(compileGlob('*Start').match(['levelStart'])).toBe(true);
    expect(compileGlob('*Start').match(['x', 'levelStart'])).toBe(false);
    expect(compileGlob('client.**').match(['client'])).toBe(true);
    expect(compileGlob('client.**').match(['client', 'fps', 'world', '0'])).toBe(true);
    expect(compileGlob('**.start').match(['a', 'b', 'start'])).toBe(true);
    expect(compileGlob('a.b').match(['a', 'b', 'c'])).toBe(false);
  });

  it('get and remove dotted paths without touching the original', () => {
    const v = { a: { b: [1], c: 2 } };
    expect(getPath(v, 'a.b')).toEqual([1]);
    expect(withoutPath(v, 'a.b')).toEqual({ a: { c: 2 } });
    expect(v).toEqual({ a: { b: [1], c: 2 } });
    expect(withoutPath(v, 'x.y')).toBe(v);
  });
});

describe('flatten', () => {
  it('keeps scalar leaves, indexes scalar arrays, skips lists of records and empty arrays', () => {
    const leaves = flatten({ n: 1, s: 'x', b: true, empty: [], fps: [3, 4], rows: [{ a: 1 }], deep: { m: { k: 2 } }, nul: null });
    const byPath = Object.fromEntries(leaves.map((l) => [l.path.join('.'), l.num ?? l.text]));
    expect(byPath).toEqual({ n: 1, s: 'x', b: 1, 'fps.0': 3, 'fps.1': 4, 'deep.m.k': 2 });
  });

  it('applies include and exclude globs', () => {
    const v = { a: { x: 1, y: 2 }, b: 3 };
    expect(flatten(v, { exclude: [compileGlob('a')] }).map((l) => l.path.join('.'))).toEqual(['b']);
    expect(flatten(v, { include: [compileGlob('a.*')] }).map((l) => l.path.join('.'))).toEqual(['a.x', 'a.y']);
  });
});

describe('splitting and item fields', () => {
  it('separates the header from the items', () => {
    const { header, items } = splitValue(stream(), value);
    expect(header).toEqual({ v: 1, server: 'abc123' });
    expect(items).toHaveLength(2);
  });

  it('treats a bare list, a single object and a map of items sensibly', () => {
    const bare = stream({ items: undefined });
    expect(splitValue(bare, [{ a: 1 }, { a: 2 }]).items).toHaveLength(2);
    expect(splitValue(bare, { a: 1 }).items).toEqual([{ a: 1 }]);
    expect(splitValue(stream(), { visits: { x: { a: 1 } } }).items).toEqual([{ a: 1 }]);
    expect(splitValue(stream(), { other: 1 }).items).toEqual([]);
    expect(() => splitValue(stream(), { visits: 5 })).toThrow(/not a list/);
  });

  it('evaluates identity, test flag and derived fields with $batch bound', async () => {
    const s = stream();
    const { header, items } = splitValue(s, value);
    const b = itemBindings(header, '2027-01-15/abc123/1', {}, {});
    expect(await itemIdentity(s, items[0], b)).toEqual({ itemId: 'g1:1', userId: 42, isTest: false });
    const local = itemBindings({ server: 'local-1' }, 'k', {}, {});
    expect((await itemIdentity(s, items[0], local)).isTest).toBe(true);

    const f = await itemFields(compileStream(s), items[1], b);
    expect(f).toMatchObject({ itemId: 'g1:2', groupId: 'g1', seq: 2, isFinal: true });
    expect(f.startAt?.toISOString()).toBe(new Date(1_800_001_800_000).toISOString());
    expect(f.values.map((v) => v.path.join('.'))).toContain('coins.gold.outs.shop');
    expect(f.values.map((v) => v.path.join('.'))).not.toContain('player');
    const first = await itemFields(compileStream(s), items[0], b);
    expect(first.events).toEqual([{ key: 'log', ordinal: 0, type: 'buy', data: '', ts: new Date((1_800_000_000 + 5) * 1000), attrs: { t: 5, k: 'buy', item: 'hat' } }]);
  });

  it('refuses an item with no id', async () => {
    const s = stream();
    await expect(itemIdentity({ ...s, item: { id: 'visitId' } }, { visit: 'g1' }, itemBindings({}, 'k', {}, {}))).rejects.toThrow(/item\.id/);
  });

  it('changes the stream hash only for settings that shape extracted rows', () => {
    const base = compileStream(stream()).hash;
    expect(compileStream(stream({ includeTest: true })).hash).toBe(base);
    expect(compileStream(stream({ discovery: { lookbackDays: 3 } })).hash).toBe(base);
    expect(compileStream(stream({ rollup: { default: 'max' } })).hash).not.toBe(base);
    expect(compileStream(stream(), { k: 1 }).hash).not.toBe(base);
  });
});

describe('group rollup', () => {
  it('combines parts by rule, in seq order regardless of arrival', async () => {
    const s = stream();
    const cs = compileStream(s);
    const { header, items } = splitValue(s, value);
    const b = itemBindings(header, 'k', {}, {});
    const parts: GroupItem[] = [];
    for (const [i, it] of items.entries()) {
      const f = await itemFields(cs, it, b);
      parts.push({ id: 10 - i, seq: f.seq, startAt: f.startAt, endAt: f.endAt, isFinal: f.isFinal, isTest: f.isTest, userId: f.userId, values: f.values });
    }
    const g = rollupGroup(cs, parts.reverse());
    const v = Object.fromEntries(g.values.map((x) => [x.path.join('.'), x.num ?? x.text]));
    expect(v['coins.gold.start']).toBe(10);
    expect(v['coins.gold.end']).toBe(20);
    expect(v['coins.gold.ins.quest']).toBe(16);
    expect(v['coins.gold.outs.shop']).toBe(6);
    expect(v['fps.1']).toBe(3);
    expect(v['peakFriends']).toBe(5);
    expect(v['mode']).toBe('party');
    expect(g).toMatchObject({ userId: 42, items: 2, firstSeq: 1, lastSeq: 2, missing: 0, complete: true });
    expect(g.startAt?.getTime()).toBe(1_800_000_000_000);
    expect(g.endAt?.getTime()).toBe(1_800_002_000_000);
  });

  it('reports gaps and an incomplete group', () => {
    const cs = compileStream(stream());
    const mk = (id: number, seq: number): GroupItem => ({ id, seq, startAt: null, endAt: null, isFinal: false, isTest: false, userId: null, values: [] });
    expect(rollupGroup(cs, [mk(1, 1), mk(2, 4)])).toMatchObject({ missing: 2, complete: false, firstSeq: 1, lastSeq: 4 });
  });
});

describe('day planning', () => {
  it('lists days between two dates inclusive', () => {
    expect(daysBetween('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
  });

  it('starts from the previous run less the lookback, else firstDate, else lists everything', () => {
    expect(planStreamCursor(stream(), '2027-01-10', '2027-01-08').days).toEqual(['2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10']);
    expect(planStreamCursor(stream({ discovery: { prefix: '{date}/', firstDate: '2027-01-09' } }), '2027-01-10', undefined).days).toEqual(['2027-01-09', '2027-01-10']);
    expect(planStreamCursor(stream(), '2027-01-10', undefined).days).toBeUndefined();
    expect(planStreamCursor(stream({ discovery: {} }), '2027-01-10', '2027-01-08').days).toBeUndefined();
  });
});

describe('streams.yaml validation', () => {
  const dir = async (streamsYaml: string): Promise<string> => {
    const d = await mkdtemp(path.join(tmpdir(), 'pulse-streams-cfg-'));
    await writeFile(path.join(d, 'game.yaml'), 'universeId: 1\ndatastores:\n  - name: PlayerData\n    keyTemplate: "{userId}"\n');
    await writeFile(path.join(d, 'streams.yaml'), streamsYaml);
    return d;
  };

  it('loads a valid stream', async () => {
    const cfg = await loadConfig(await dir('- name: Log\n  alias: log\n  item: { id: "id" }\n'));
    expect(cfg.streams[0]).toMatchObject({ alias: 'log', scope: 'global', includeTest: false, rollup: { default: 'sum' } });
  });

  it('reports duplicate aliases, bad expressions, seq without group and a datastore clash together', async () => {
    const yaml = [
      '- name: Log', '  alias: log', '  item: { id: "id(", seq: "n" }',
      '- name: PlayerData', '  alias: log', '  item: { id: "id" }',
    ].join('\n');
    const err = await loadConfig(await dir(yaml)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    const msg = (err as Error).message;
    expect(msg).toMatch(/duplicate stream alias "log"/);
    expect(msg).toMatch(/invalid JSONata/);
    expect(msg).toMatch(/set item.group too/);
    expect(msg).toMatch(/also configured as a datastore/);
  });
});

describe('the demo game example', () => {
  it('sample-session-log.json splits cleanly under the demo config', async () => {
    const { readFile } = await import('node:fs/promises');
    const cfg = await loadConfig(path.resolve('examples/demo-game/config'));
    const s = cfg.streams.find((x) => x.alias === 'sessions')!;
    const cs = compileStream(s, cfg.constants);
    const value = JSON.parse(await readFile(path.resolve('examples/demo-game/sample-session-log.json'), 'utf8')) as unknown;
    const { header, items } = splitValue(s, value);
    expect(Object.keys(header as object).sort()).toEqual(['dropped', 'flushedAt', 'placeId', 'server', 'v']);
    expect(items.length).toBeGreaterThanOrEqual(2);
    const fields = await Promise.all(items.map((it) => itemFields(cs, it, itemBindings(header, 'sample', {}, cfg.constants))));
    for (const f of fields) {
      expect(f.errors).toEqual({});
      expect(f.isTest).toBe(false);
      expect(f.userId).toBeGreaterThan(0);
      expect(f.groupId).toBeTruthy();
      expect(f.startAt!.getTime()).toBeLessThanOrEqual(f.endAt!.getTime());
      const paths = f.values.map((v) => v.path.join('.'));
      expect(paths).toContain('wallet.coins.start');
      expect(paths).toContain('fps.4');
      for (const excluded of ['userId', 'session', 'part', 'joinedAt', 'startedAt', 'endedAt', 'leftAt', 'final']) expect(paths).not.toContain(excluded);
    }
    expect(new Set(fields.map((f) => f.itemId)).size).toBe(fields.length);
    expect(fields.some((f) => f.seq! > 1)).toBe(true);
    expect(fields.flatMap((f) => f.events).length).toBeGreaterThan(0);
  });
});
