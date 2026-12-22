/**
 * Turning one stream entry into items, and evaluating an item's configured fields.
 * Pure apart from JSONata; the sync and extract stages share it, and so does
 * `pulse streams preview`.
 */
import { createHash } from 'node:crypto';
import type { StreamConfig } from '../config/schema.js';
import { unwrap } from '../envelope/index.js';
import { evaluate } from '../expr/engine.js';
import { isTruthy } from '../profile/derive.js';
import { eventRows, toDate, type EventRow } from '../profile/extract.js';
import { canonicalJson, contentHash } from '../sync/hash.js';
import { compileGlob, flatten, getPath, withoutPath, type Leaf } from './paths.js';

export interface EntryTimes {
  createTime?: string | null;
  revisionCreateTime?: string | null;
}

export interface SplitBatch {
  /** The unwrapped value without its item array. */
  header: unknown;
  items: unknown[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Separate an entry's value into its header and its items. Throws when the item path holds neither a list nor a map. */
export function splitValue(stream: StreamConfig, value: unknown): SplitBatch {
  const { data } = unwrap(stream.envelope, value);
  if (!stream.items) {
    if (Array.isArray(data)) return { header: {}, items: data };
    return { header: {}, items: data === undefined || data === null ? [] : [data] };
  }
  const list = getPath(data, stream.items);
  const header = withoutPath(data, stream.items);
  if (list === undefined || list === null) return { header, items: [] };
  if (Array.isArray(list)) return { header, items: list };
  // A Lua array with holes, or one keyed by id, arrives as a map.
  if (isPlainObject(list)) return { header, items: Object.values(list) };
  throw new Error(`"${stream.items}" is a ${typeof list}, not a list of items`);
}

/** The bindings every stream expression sees. */
export function itemBindings(header: unknown, key: string, entry: EntryTimes, constants: Record<string, unknown>): Record<string, unknown> {
  return { ...constants, batch: header, key, entry: { createTime: entry.createTime ?? undefined, revisionCreateTime: entry.revisionCreateTime ?? undefined } };
}

/** What sync needs to decide where an item goes: its identity, owner and whether it is test data. */
export interface ItemIdentity {
  itemId: string;
  userId: number | null;
  isTest: boolean;
}

const asText = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : canonicalJson(v));

const asInt = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && Number.isSafeInteger(Math.trunc(n)) ? Math.trunc(n) : null;
};

export async function itemIdentity(stream: StreamConfig, item: unknown, bindings: Record<string, unknown>): Promise<ItemIdentity> {
  const itemId = asText(await evaluate(stream.item.id, item, bindings));
  if (itemId === null) throw new Error(`item.id (${stream.item.id}) yielded nothing for an item`);
  const userId = stream.item.userId ? asInt(await evaluate(stream.item.userId, item, bindings)) : null;
  const isTest = stream.test ? isTruthy(await evaluate(stream.test, item, bindings)) : false;
  return { itemId, userId, isTest };
}

/** Every derived column of an item, plus its flattened values and events. */
export interface ItemFields extends ItemIdentity {
  groupId: string | null;
  seq: number | null;
  isFinal: boolean;
  startAt: Date | null;
  endAt: Date | null;
  values: Leaf[];
  events: (EventRow & { key: string; ordinal: number })[];
  /** Definition -> error message, for expressions that threw. */
  errors: Record<string, string>;
}

export interface CompiledStream {
  config: StreamConfig;
  include?: ReturnType<typeof compileGlob>[];
  exclude: ReturnType<typeof compileGlob>[];
  rules: { glob: ReturnType<typeof compileGlob>; fn: StreamConfig['rollup']['default'] }[];
  /** Changes whenever anything that shapes extracted rows changes. */
  hash: string;
}

export function compileStream(config: StreamConfig, constants: Record<string, unknown> = {}): CompiledStream {
  // Discovery and includeTest act at sync; everything else shapes extracted rows.
  const shaping: Partial<StreamConfig> = { ...config };
  delete shaping.discovery;
  delete shaping.includeTest;
  return {
    config,
    include: config.flatten.include?.map(compileGlob),
    exclude: config.flatten.exclude.map(compileGlob),
    rules: config.rollup.rules.map((r) => ({ glob: compileGlob(r.path), fn: r.fn })),
    hash: createHash('sha256').update(canonicalJson({ shaping, constants })).digest('hex').slice(0, 16),
  };
}

export async function itemFields(cs: CompiledStream, item: unknown, bindings: Record<string, unknown>): Promise<ItemFields> {
  const s = cs.config;
  const errors: Record<string, string> = {};
  const run = async (name: string, expr: string | undefined): Promise<unknown> => {
    if (!expr) return undefined;
    try {
      return await evaluate(expr, item, bindings);
    } catch (err) {
      errors[name] = (err as Error).message;
      return undefined;
    }
  };
  const id = await itemIdentity(s, item, bindings);
  const groupId = asText(await run('item.group', s.item.group));
  const seq = asInt(await run('item.seq', s.item.seq));
  const isFinal = s.item.final ? isTruthy(await run('item.final', s.item.final)) : false;
  const startAt = s.item.start ? toDate(await run('item.start', s.item.start.expr), s.item.start.unit) : null;
  const endAt = s.item.end ? toDate(await run('item.end', s.item.end.expr), s.item.end.unit) : null;
  const values = flatten(item, { include: cs.include, exclude: cs.exclude });
  const events: ItemFields['events'] = [];
  for (const e of s.events) {
    const result = await run(`events.${e.key}`, e.expr);
    eventRows(result, e.unit).forEach((row, ordinal) => events.push({ ...row, key: e.key, ordinal }));
  }
  return { ...id, groupId, seq, isFinal, startAt, endAt, values, events, errors };
}

export { contentHash };
