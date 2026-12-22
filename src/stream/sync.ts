/**
 * Stream ingestion: list a stream's keys (all of them, or day by day through a dated
 * prefix), fetch the keys not read before, split each value into items and store them.
 * Keys are written once and never change, so a key with a stream_batch row is done.
 * Runs inside a sync run, sharing its limiter, cursor, stats and pause/resume.
 */
import type { StreamConfig } from '../config/schema.js';
import { contentHash } from '../sync/hash.js';
import { OpenCloudError, type OpenCloudClient } from '../sync/open-cloud.js';
import type { StreamStore, StoredItem } from './store.js';
import { itemBindings, itemIdentity, splitValue } from './split.js';

export interface StreamCursor {
  done: boolean;
  /** UTC days to list, in order; absent when the whole store is listed. */
  days?: string[];
  dayIndex: number;
  /** Token of the page in progress within the current day (or the whole listing). */
  pageToken?: string;
  pages: number;
  /** The last day this run covers: the run's start day. */
  to: string;
}

export interface StreamStats {
  listed: number;
  /** Listed keys already read by an earlier run. */
  known: number;
  fetched: number;
  items: number;
  /** Items stored again because their content differed from an earlier copy. */
  replaced: number;
  skippedTest: number;
  /** Listed keys that were gone when fetched. */
  missing: number;
  errors: number;
}

export const emptyStreamStats = (): StreamStats => ({ listed: 0, known: 0, fetched: 0, items: 0, replaced: 0, skippedTest: 0, missing: 0, errors: 0 });

export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Every UTC day from `from` through `to`, inclusive (yyyy-mm-dd). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Decide what a new run lists for a stream. */
export function planStreamCursor(stream: StreamConfig, today: string, listedThrough: string | undefined): StreamCursor {
  const base = { done: false, dayIndex: 0, pages: 0, to: today };
  const { prefix, lookbackDays, firstDate } = stream.discovery;
  if (!prefix) return base;
  const from = listedThrough ? addDays(listedThrough, -lookbackDays) : firstDate;
  if (!from) return base;
  return { ...base, days: daysBetween(from > today ? today : from, today) };
}

export interface StreamSyncContext {
  stream: StreamConfig;
  cursor: StreamCursor;
  stats: StreamStats;
  client: OpenCloudClient;
  store: StreamStore;
  runId: number;
  constants: Record<string, unknown>;
  concurrency: number;
  clock: () => Date;
  log: { info: (m: string) => void; warn: (m: string) => void };
  save: () => Promise<void>;
  /** Re-read keys that were read before. */
  refetch?: boolean;
  /** Returns a reason to stop (abort, key limit) or undefined to continue; may wait out the sync window. */
  shouldStop: () => Promise<string | undefined>;
  /** Counts a fetched key against the run's key limit. */
  countKey: () => void;
}

/** Run (or resume) one stream's listing. Returns a stop reason when it paused early. */
export async function syncStream(ctx: StreamSyncContext): Promise<string | undefined> {
  const { stream, cursor: c, stats, client, store } = ctx;
  const prefixFor = (day: string): string => stream.discovery.prefix!.replaceAll('{date}', day);

  while (!c.done) {
    const stop = await ctx.shouldStop();
    if (stop) {
      await ctx.save();
      return stop;
    }
    const day = c.days?.[c.dayIndex];
    if (c.days && day === undefined) {
      c.done = true;
      break;
    }
    const page = await client.listEntries(stream.name, stream.scope, c.pageToken, 256, day === undefined ? undefined : prefixFor(day));
    c.pages++;
    stats.listed += page.ids.length;
    const known = ctx.refetch ? new Set<string>() : await store.knownKeys(stream.alias, page.ids);
    stats.known += known.size;
    const todo = page.ids.filter((k) => !known.has(k));

    let next = 0;
    let stopped: string | undefined;
    const worker = async (): Promise<void> => {
      while (next < todo.length) {
        stopped ??= await ctx.shouldStop();
        // Other workers ran while this one waited: claim a key only if one is left.
        if (stopped || next >= todo.length) return;
        const key = todo[next++]!;
        ctx.countKey();
        await fetchKey(key);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, ctx.concurrency) }, worker));
    // A page is only passed once all of it is read; a stop mid-page re-lists it on resume,
    // and the keys already read are then known.
    if (stopped) {
      await ctx.save();
      return stopped;
    }
    if (page.nextPageToken) c.pageToken = page.nextPageToken;
    else {
      delete c.pageToken;
      if (c.days) c.dayIndex++;
      else c.done = true;
    }
    await ctx.save();
  }
  return undefined;

  async function fetchKey(key: string): Promise<void> {
    const fetchedAt = ctx.clock();
    try {
      const entry = await client.getEntry(stream.name, stream.scope, key);
      if (!entry) {
        stats.missing++;
        return;
      }
      stats.fetched++;
      const { header, items } = splitValue(stream, entry.value);
      const bindings = itemBindings(header, key, entry, ctx.constants);
      const stored: StoredItem[] = [];
      let skippedTest = 0;
      for (const item of items) {
        const id = await itemIdentity(stream, item, bindings);
        if (id.isTest && !stream.includeTest) {
          skippedTest++;
          continue;
        }
        stored.push({ ...id, contentHash: contentHash(item), body: item });
      }
      const r = await store.recordBatch({
        stream: stream.alias,
        key,
        header,
        items: stored,
        skippedTest,
        bytes: Buffer.byteLength(JSON.stringify(entry.value ?? null)),
        entry,
        fetchedAt,
        runId: ctx.runId,
      });
      stats.items += r.inserted;
      stats.replaced += r.replaced;
      stats.skippedTest += skippedTest;
    } catch (err) {
      if (err instanceof OpenCloudError && err.fatal) throw err;
      // Not recorded, so the key is tried again next run (after a config fix, say).
      stats.errors++;
      ctx.log.warn(`${stream.name}/${key}: ${(err as Error).message}`);
    }
  }
}
