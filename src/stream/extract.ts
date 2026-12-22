/**
 * Stream extraction: for every item not yet extracted with the stream's current config,
 * evaluate its derived columns, flatten it into stream_value rows and harvest its events;
 * then recombine every group those items belong to (or used to belong to).
 * Incremental by stream_item.extracted_hash; `rebuild` re-extracts everything.
 */
import type { Pool } from '../db/client.js';
import type { PulseConfig } from '../config/schema.js';
import { compileStream, itemBindings, itemFields, type CompiledStream } from './split.js';
import { rollupGroup, type GroupItem } from './rollup.js';

export interface StreamExtractStats {
  items: number;
  values: number;
  events: number;
  groups: number;
  /** "<alias> <definition>" -> first error message. */
  errors: Record<string, string>;
}

interface PendingRow {
  id: number;
  group_id: string | null;
  body: unknown;
  header: unknown;
  key: string;
  entry_created_at: Date | null;
  revision_created_at: Date | null;
}

const CHUNK = 250;

export async function extractStreams(
  pool: Pool,
  config: PulseConfig,
  log: { info: (m: string) => void; warn: (m: string) => void },
  opts: { rebuild?: boolean; streams?: string[] } = {},
): Promise<StreamExtractStats> {
  const stats: StreamExtractStats = { items: 0, values: 0, events: 0, groups: 0, errors: {} };
  for (const s of config.streams) {
    if (opts.streams && !opts.streams.includes(s.alias)) continue;
    const cs = compileStream(s, config.constants);
    if (opts.rebuild) {
      await pool.query(`UPDATE stream_item SET extracted_hash = NULL WHERE stream = $1`, [s.alias]);
      await pool.query(`DELETE FROM stream_group WHERE stream = $1`, [s.alias]);
    }
    const dirty = new Set<string>();
    const itemsBefore = stats.items;
    let lastId = 0;
    for (;;) {
      const r = await pool.query<PendingRow>(
        `SELECT i.id, i.group_id, i.body, b.header, b.key, b.entry_created_at, b.revision_created_at
           FROM stream_item i JOIN stream_batch b ON b.id = i.batch_id
          WHERE i.stream = $1 AND i.extracted_hash IS DISTINCT FROM $2 AND i.id > $3
          ORDER BY i.id LIMIT ${CHUNK}`,
        [s.alias, cs.hash, lastId],
      );
      if (!r.rows.length) break;
      lastId = r.rows[r.rows.length - 1]!.id;
      await extractChunk(pool, cs, config.constants, r.rows, dirty, stats);
    }
    if (opts.rebuild) {
      const all = await pool.query<{ group_id: string }>(`SELECT DISTINCT group_id FROM stream_item WHERE stream = $1 AND group_id IS NOT NULL`, [s.alias]);
      for (const g of all.rows) dirty.add(g.group_id);
    }
    stats.groups += await rollupGroups(pool, cs, [...dirty]);
    if (stats.items > itemsBefore || dirty.size) log.info(`stream ${s.alias}: ${stats.items - itemsBefore} items extracted, ${dirty.size} groups recombined`);
  }
  return stats;
}

async function extractChunk(pool: Pool, cs: CompiledStream, constants: Record<string, unknown>, rows: PendingRow[], dirty: Set<string>, stats: StreamExtractStats): Promise<void> {
  const alias = cs.config.alias;
  const cols = { id: [] as number[], user: [] as (number | null)[], test: [] as boolean[], group: [] as (string | null)[], seq: [] as (number | null)[], final: [] as boolean[], start: [] as (Date | null)[], end: [] as (Date | null)[] };
  const vals = { item: [] as number[], path: [] as string[], num: [] as (number | null)[], text: [] as (string | null)[] };
  const evs = { item: [] as number[], key: [] as string[], ord: [] as number[], type: [] as string[], data: [] as string[], ts: [] as Date[], attrs: [] as (string | null)[] };
  const failed: number[] = [];

  for (const row of rows) {
    if (row.group_id) dirty.add(row.group_id);
    const bindings = itemBindings(row.header, row.key, { createTime: row.entry_created_at?.toISOString(), revisionCreateTime: row.revision_created_at?.toISOString() }, constants);
    let f;
    try {
      f = await itemFields(cs, row.body, bindings);
    } catch (err) {
      // The id expression no longer yields an id: keep the row as synced and say so.
      stats.errors[`${alias} item`] ??= (err as Error).message;
      failed.push(row.id);
      continue;
    }
    for (const [k, m] of Object.entries(f.errors)) stats.errors[`${alias} ${k}`] ??= m;
    if (f.groupId) dirty.add(f.groupId);
    cols.id.push(row.id);
    cols.user.push(f.userId);
    cols.test.push(f.isTest);
    cols.group.push(f.groupId);
    cols.seq.push(f.seq);
    cols.final.push(f.isFinal);
    cols.start.push(f.startAt);
    cols.end.push(f.endAt);
    for (const v of f.values) {
      vals.item.push(row.id);
      // Postgres arrays of arrays must be rectangular, so paths travel as JSON text.
      vals.path.push(JSON.stringify(v.path));
      vals.num.push(v.num);
      vals.text.push(v.text);
    }
    for (const e of f.events) {
      evs.item.push(row.id);
      evs.key.push(e.key);
      evs.ord.push(e.ordinal);
      evs.type.push(e.type);
      evs.data.push(e.data);
      evs.ts.push(e.ts);
      evs.attrs.push(e.attrs ? JSON.stringify(e.attrs) : null);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = rows.map((r) => r.id);
    await client.query(`DELETE FROM stream_value WHERE item_id = ANY($1::bigint[])`, [ids]);
    await client.query(`DELETE FROM stream_event WHERE item_id = ANY($1::bigint[])`, [ids]);
    if (cols.id.length) {
      await client.query(
        `UPDATE stream_item i SET user_id = t.u, is_test = t.t, group_id = t.g, seq = t.s, is_final = t.f, start_at = t.st, end_at = t.en, extracted_hash = $9
           FROM unnest($1::bigint[], $2::bigint[], $3::boolean[], $4::text[], $5::int[], $6::boolean[], $7::timestamptz[], $8::timestamptz[]) AS t(id, u, t, g, s, f, st, en)
          WHERE i.id = t.id`,
        [cols.id, cols.user, cols.test, cols.group, cols.seq, cols.final, cols.start, cols.end, cs.hash],
      );
    }
    if (vals.item.length) {
      await client.query(
        `INSERT INTO stream_value (item_id, path, num, text)
         SELECT t.i, ARRAY(SELECT jsonb_array_elements_text(t.p::jsonb)), t.n, t.x
           FROM unnest($1::bigint[], $2::text[], $3::float8[], $4::text[]) AS t(i, p, n, x)`,
        [vals.item, vals.path, vals.num, vals.text],
      );
    }
    if (evs.item.length) {
      await client.query(
        `INSERT INTO stream_event (item_id, key, ordinal, type, data, ts, attrs)
         SELECT * FROM unnest($1::bigint[], $2::text[], $3::int[], $4::text[], $5::text[], $6::timestamptz[], $7::jsonb[])`,
        [evs.item, evs.key, evs.ord, evs.type, evs.data, evs.ts, evs.attrs],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  stats.items += cols.id.length;
  stats.values += vals.item.length;
  stats.events += evs.item.length;
}

/** Recombine these groups from their current items; a group left with no items is deleted. */
async function rollupGroups(pool: Pool, cs: CompiledStream, groupIds: string[]): Promise<number> {
  const alias = cs.config.alias;
  let written = 0;
  for (let i = 0; i < groupIds.length; i += CHUNK) {
    const chunk = groupIds.slice(i, i + CHUNK);
    const items = await pool.query<{ id: number; group_id: string; user_id: string | null; is_test: boolean; seq: number | null; is_final: boolean; start_at: Date | null; end_at: Date | null }>(
      `SELECT id, group_id, user_id, is_test, seq, is_final, start_at, end_at FROM stream_item WHERE stream = $1 AND group_id = ANY($2::text[])`,
      [alias, chunk],
    );
    const values = await pool.query<{ item_id: number; path: string[]; num: number | null; text: string | null }>(
      `SELECT v.item_id, v.path, v.num, v.text FROM stream_value v JOIN stream_item i ON i.id = v.item_id WHERE i.stream = $1 AND i.group_id = ANY($2::text[])`,
      [alias, chunk],
    );
    const byItem = new Map<number, GroupItem['values']>();
    for (const v of values.rows) {
      const list = byItem.get(Number(v.item_id)) ?? [];
      list.push({ path: v.path, num: v.num, text: v.text });
      byItem.set(Number(v.item_id), list);
    }
    const groups = new Map<string, GroupItem[]>();
    for (const it of items.rows) {
      const list = groups.get(it.group_id) ?? [];
      list.push({ id: Number(it.id), seq: it.seq, startAt: it.start_at, endAt: it.end_at, isFinal: it.is_final, isTest: it.is_test, userId: it.user_id === null ? null : Number(it.user_id), values: byItem.get(Number(it.id)) ?? [] });
      groups.set(it.group_id, list);
    }

    const g = { id: [] as string[], user: [] as (number | null)[], test: [] as boolean[], items: [] as number[], first: [] as (number | null)[], last: [] as (number | null)[], missing: [] as (number | null)[], complete: [] as boolean[], start: [] as (Date | null)[], end: [] as (Date | null)[] };
    const gv = { id: [] as string[], path: [] as string[], num: [] as (number | null)[], text: [] as (string | null)[] };
    for (const [groupId, members] of groups) {
      const sum = rollupGroup(cs, members);
      g.id.push(groupId);
      g.user.push(sum.userId);
      g.test.push(sum.isTest);
      g.items.push(sum.items);
      g.first.push(sum.firstSeq);
      g.last.push(sum.lastSeq);
      g.missing.push(sum.missing);
      g.complete.push(sum.complete);
      g.start.push(sum.startAt);
      g.end.push(sum.endAt);
      for (const v of sum.values) {
        gv.id.push(groupId);
        gv.path.push(JSON.stringify(v.path));
        gv.num.push(v.num);
        gv.text.push(v.text);
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM stream_group WHERE stream = $1 AND group_id = ANY($2::text[])`, [alias, chunk]);
      if (g.id.length) {
        await client.query(
          `INSERT INTO stream_group (stream, group_id, user_id, is_test, items, first_seq, last_seq, missing, complete, start_at, end_at)
           SELECT $1, * FROM unnest($2::text[], $3::bigint[], $4::boolean[], $5::int[], $6::int[], $7::int[], $8::int[], $9::boolean[], $10::timestamptz[], $11::timestamptz[])`,
          [alias, g.id, g.user, g.test, g.items, g.first, g.last, g.missing, g.complete, g.start, g.end],
        );
      }
      if (gv.id.length) {
        await client.query(
          `INSERT INTO stream_group_value (stream, group_id, path, num, text)
           SELECT $1, t.g, ARRAY(SELECT jsonb_array_elements_text(t.p::jsonb)), t.n, t.x
             FROM unnest($2::text[], $3::text[], $4::float8[], $5::text[]) AS t(g, p, n, x)`,
          [alias, gv.id, gv.path, gv.num, gv.text],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    written += g.id.length;
  }
  return written;
}
