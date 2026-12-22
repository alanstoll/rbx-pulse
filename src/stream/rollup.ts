/**
 * Combining the items of a group (a session's segments) into one set of values, by the
 * configured rollup rules.
 */
import type { RollupFn } from '../config/schema.js';
import type { CompiledStream } from './split.js';
import type { Leaf, Path } from './paths.js';

export interface GroupItem {
  seq: number | null;
  startAt: Date | null;
  id: number;
  isFinal: boolean;
  isTest: boolean;
  userId: number | null;
  endAt: Date | null;
  values: Leaf[];
}

export interface GroupSummary {
  userId: number | null;
  isTest: boolean;
  items: number;
  firstSeq: number | null;
  lastSeq: number | null;
  /** Sequence numbers absent between the first and the last seen. */
  missing: number | null;
  complete: boolean;
  startAt: Date | null;
  endAt: Date | null;
  values: Leaf[];
}

/** Items in group order: by seq, then start time, then arrival. */
export function orderItems<T extends Pick<GroupItem, 'seq' | 'startAt' | 'id'>>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.seq !== b.seq) return a.seq === null ? 1 : b.seq === null ? -1 : a.seq - b.seq;
    const ta = a.startAt?.getTime() ?? Infinity;
    const tb = b.startAt?.getTime() ?? Infinity;
    if (ta !== tb) return ta - tb;
    return a.id - b.id;
  });
}

export function rollupFnFor(cs: CompiledStream, path: Path): RollupFn {
  return cs.rules.find((r) => r.glob.match(path))?.fn ?? cs.config.rollup.default;
}

function combine(fn: RollupFn, vals: Leaf[]): Leaf | undefined {
  const nums = vals.filter((v) => v.num !== null).map((v) => v.num!);
  const texts = vals.filter((v) => v.text !== null).map((v) => v.text!);
  const path = vals[0]!.path;
  // Text has no arithmetic: first means first, anything else means the latest.
  if (!nums.length) return texts.length ? { path, num: null, text: fn === 'first' ? texts[0]! : texts[texts.length - 1]! } : undefined;
  switch (fn) {
    case 'sum':
      return { path, num: nums.reduce((a, b) => a + b, 0), text: null };
    case 'first':
      return { path, num: nums[0]!, text: null };
    case 'last':
      return { path, num: nums[nums.length - 1]!, text: null };
    case 'min':
      return { path, num: Math.min(...nums), text: null };
    case 'max':
      return { path, num: Math.max(...nums), text: null };
  }
}

export function rollupGroup(cs: CompiledStream, items: GroupItem[]): GroupSummary {
  const ordered = orderItems(items);
  const byPath = new Map<string, Leaf[]>();
  for (const it of ordered) {
    for (const v of it.values) {
      const k = JSON.stringify(v.path);
      const list = byPath.get(k);
      if (list) list.push(v);
      else byPath.set(k, [v]);
    }
  }
  const values: Leaf[] = [];
  for (const vals of byPath.values()) {
    const v = combine(rollupFnFor(cs, vals[0]!.path), vals);
    if (v) values.push(v);
  }
  const seqs = [...new Set(ordered.map((i) => i.seq).filter((s): s is number => s !== null))];
  const firstSeq = seqs.length ? Math.min(...seqs) : null;
  const lastSeq = seqs.length ? Math.max(...seqs) : null;
  const starts = ordered.map((i) => i.startAt?.getTime()).filter((t): t is number => t !== undefined);
  const ends = ordered.map((i) => i.endAt?.getTime()).filter((t): t is number => t !== undefined);
  return {
    userId: ordered.find((i) => i.userId !== null)?.userId ?? null,
    isTest: ordered.some((i) => i.isTest),
    items: ordered.length,
    firstSeq,
    lastSeq,
    missing: firstSeq === null ? null : lastSeq! - firstSeq + 1 - seqs.length,
    complete: ordered.some((i) => i.isFinal),
    startAt: starts.length ? new Date(Math.min(...starts)) : null,
    endAt: ends.length ? new Date(Math.max(...ends)) : null,
    values,
  };
}
