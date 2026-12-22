import type { Pool } from '../db/client.js';
import type { Entry } from '../sync/open-cloud.js';

export interface StoredItem {
  itemId: string;
  userId: number | null;
  isTest: boolean;
  contentHash: string;
  body: unknown;
}

export interface BatchResult {
  /** Items new to the database. */
  inserted: number;
  /** Items whose id was already stored with different content (a retried write that changed). */
  replaced: number;
}

/** Database access for stream ingestion. */
export class StreamStore {
  constructor(private readonly pool: Pool) {}

  /** The subset of `keys` already read for this stream. */
  async knownKeys(stream: string, keys: string[]): Promise<Set<string>> {
    if (!keys.length) return new Set();
    const r = await this.pool.query<{ key: string }>(`SELECT key FROM stream_batch WHERE stream = $1 AND key = ANY($2::text[])`, [stream, keys]);
    return new Set(r.rows.map((x) => x.key));
  }

  /**
   * The last UTC day (yyyy-mm-dd) a completed run listed this stream through, so the next
   * run can start from there.
   */
  async listedThrough(stream: string): Promise<string | undefined> {
    const r = await this.pool.query<{ through: string }>(
      `SELECT cursor->'streams'->$1->>'to' AS through FROM sync_run
        WHERE status = 'completed' AND (cursor->'streams'->$1->>'done') = 'true' AND (cursor->'streams'->$1->>'to') IS NOT NULL
        ORDER BY started_at DESC LIMIT 1`,
      [stream],
    );
    return r.rows[0]?.through;
  }

  /** Store one key's batch and its items in one transaction. Re-reading a key replaces its header. */
  async recordBatch(args: {
    stream: string;
    key: string;
    header: unknown;
    items: StoredItem[];
    skippedTest: number;
    bytes: number;
    entry: Entry;
    fetchedAt: Date;
    runId: number | null;
  }): Promise<BatchResult> {
    const { stream, key, header, skippedTest, bytes, entry, fetchedAt, runId } = args;
    // One upsert cannot touch a row twice, so an id repeated within a batch keeps its last copy.
    const items = [...new Map(args.items.map((i) => [i.itemId, i])).values()];
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const b = await client.query<{ id: number }>(
        `INSERT INTO stream_batch (stream, key, header, item_count, skipped_test, bytes, revision_id, revision_created_at, entry_created_at, fetched_at, sync_run_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (stream, key) DO UPDATE SET header = EXCLUDED.header, item_count = EXCLUDED.item_count, skipped_test = EXCLUDED.skipped_test,
           bytes = EXCLUDED.bytes, revision_id = EXCLUDED.revision_id, revision_created_at = EXCLUDED.revision_created_at,
           entry_created_at = EXCLUDED.entry_created_at, fetched_at = EXCLUDED.fetched_at, sync_run_id = EXCLUDED.sync_run_id
         RETURNING id`,
        [
          stream,
          key,
          JSON.stringify(header ?? {}),
          items.length,
          skippedTest,
          bytes,
          entry.revisionId ?? null,
          entry.revisionCreateTime ? new Date(entry.revisionCreateTime) : null,
          entry.createTime ? new Date(entry.createTime) : null,
          fetchedAt,
          runId,
        ],
      );
      const batchId = b.rows[0]!.id;
      let inserted = 0;
      let replaced = 0;
      if (items.length) {
        const r = await client.query<{ inserted: boolean }>(
          `INSERT INTO stream_item (stream, item_id, batch_id, user_id, is_test, content_hash, body)
           SELECT $1, t.item_id, $2, t.user_id, t.is_test, t.content_hash, t.body
             FROM unnest($3::text[], $4::bigint[], $5::boolean[], $6::text[], $7::jsonb[]) AS t(item_id, user_id, is_test, content_hash, body)
           ON CONFLICT (stream, item_id) DO UPDATE SET batch_id = EXCLUDED.batch_id, user_id = EXCLUDED.user_id, is_test = EXCLUDED.is_test,
             content_hash = EXCLUDED.content_hash, body = EXCLUDED.body, extracted_hash = NULL
             WHERE stream_item.content_hash <> EXCLUDED.content_hash
           RETURNING (xmax = 0) AS inserted`,
          [
            stream,
            batchId,
            items.map((i) => i.itemId),
            items.map((i) => i.userId),
            items.map((i) => i.isTest),
            items.map((i) => i.contentHash),
            items.map((i) => JSON.stringify(i.body)),
          ],
        );
        for (const row of r.rows) {
          if (row.inserted) inserted++;
          else replaced++;
        }
      }
      await client.query('COMMIT');
      return { inserted, replaced };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
