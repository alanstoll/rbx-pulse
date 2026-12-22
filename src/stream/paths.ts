/**
 * Path helpers for stream items: dotted lookup and removal, glob matching over path
 * segments, and the automatic flattening of an item into one row per scalar leaf.
 */

export type Path = string[];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The value at a dotted path, or undefined. */
export function getPath(value: unknown, dotted: string): unknown {
  let cur = value;
  for (const seg of dotted.split('.')) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** A copy of `value` without the field at a dotted path (only the objects along the path are copied). */
export function withoutPath(value: unknown, dotted: string): unknown {
  if (!isPlainObject(value)) return value;
  const [head, ...rest] = dotted.split('.');
  if (!(head! in value)) return value;
  const copy: Record<string, unknown> = { ...value };
  if (rest.length === 0) delete copy[head!];
  else copy[head!] = withoutPath(value[head!], rest.join('.'));
  return copy;
}

/**
 * A path glob: segments separated by dots, `*` inside a segment matches any characters
 * of that segment, and a segment that is exactly `**` matches any number of segments
 * (including none). `economy.*.start`, `*Start`, `client.**`.
 */
export interface PathGlob {
  source: string;
  match(path: Path): boolean;
}

const escapeRe = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

export function compileGlob(source: string): PathGlob {
  const segs = source.split('.').map((s) => (s === '**' ? null : new RegExp(`^${s.split('*').map(escapeRe).join('.*')}$`)));
  const match = (path: Path, pi: number, si: number): boolean => {
    if (si === segs.length) return pi === path.length;
    const seg = segs[si];
    if (seg === null) {
      for (let k = pi; k <= path.length; k++) if (match(path, k, si + 1)) return true;
      return false;
    }
    return pi < path.length && seg!.test(path[pi]!) && match(path, pi + 1, si + 1);
  };
  return { source, match: (path) => match(path, 0, 0) };
}

export interface Leaf {
  path: Path;
  num: number | null;
  text: string | null;
}

export interface FlattenOptions {
  include?: PathGlob[];
  exclude?: PathGlob[];
}

const isScalar = (v: unknown): boolean => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';

/**
 * Every scalar leaf of a JSON value, keyed by its path. Numbers and booleans (as 1/0)
 * land in `num`, strings in `text`. Maps recurse by key. Arrays of scalars recurse by
 * index ("0", "1", ...); arrays holding objects are lists of records, not measurements,
 * and are skipped (harvest them with `events`). An empty array contributes nothing,
 * which is also how a Lua empty table that was meant as a map should read.
 * Include globs, when given, keep only leaves that match one; exclude globs prune
 * whole subtrees as well as single leaves.
 */
export function flatten(value: unknown, opts: FlattenOptions = {}): Leaf[] {
  const out: Leaf[] = [];
  const excluded = (p: Path): boolean => !!opts.exclude?.some((g) => g.match(p));
  const walk = (v: unknown, p: Path): void => {
    if (v === null || v === undefined) return;
    if (p.length && excluded(p)) return;
    if (isScalar(v)) {
      if (!p.length) return;
      if (opts.include && !opts.include.some((g) => g.match(p))) return;
      if (typeof v === 'string') out.push({ path: p, num: null, text: v });
      else if (typeof v === 'boolean') out.push({ path: p, num: v ? 1 : 0, text: null });
      else if (Number.isFinite(v)) out.push({ path: p, num: v as number, text: null });
      return;
    }
    if (Array.isArray(v)) {
      if (!v.every((x) => x === null || isScalar(x))) return;
      v.forEach((x, i) => walk(x, [...p, String(i)]));
      return;
    }
    if (isPlainObject(v)) for (const [k, x] of Object.entries(v)) walk(x, [...p, k]);
  };
  walk(value, []);
  return out;
}
