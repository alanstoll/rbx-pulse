# Changelog

## Unreleased

- **Streams** (`streams.yaml`): stores whose keys are written once, each holding a
  batch of items for many players, such as session telemetry. Sync reads each key once
  (listing day by day through a dated key prefix, or the whole store) and stores every
  item, upserted on a configured id. Extract flattens each item into one row per scalar
  leaf (`stream_value`) with no per-field config, harvests lists as `stream_event`, and
  combines items sharing a group into `stream_group` / `stream_group_value` by path-glob
  rollup rules. A configured `test` condition flags items; `includeTest` keeps them.
  New commands `pulse streams status` and `pulse streams preview`; `pulse sync --stream`
  and `--refetch`; purge covers stream items. Schema 0.2.0.
- **Demo**: the demo game gains a `SessionLog` stream, session telemetry written by
  its servers and generated from the same simulated play as the player records, with
  segmented long sessions, Studio test sessions, crashed servers and retried writes.
  `demo seed` replays it weekly; `examples/demo-game/sample-session-log.json` is one
  key's value. A demo tick no longer plays sessions after its `now`.
- **Tenants**: a database records the universe it holds (`tenant`) on the first sync
  and refuses a config for another universe.

- **Sync**: an incremental run falls back to a full listing when the last-login index
  is empty, missing, or newer than the cutoff, so the index can be configured before
  the game writes it. The mock server now lists a missing ordered datastore as empty,
  as Open Cloud does.
- **Sync**: `pulse sync --since <time>` fetches only the players the last-login index
  reports active since then. Like any completed run, it is the baseline for the next
  plain run, so catch-ups chain; only `--full` (or no previous run at all) lists every
  key, and a run that falls back to a full listing says why.

## 0.1.0 (2026-09-18)

First release.

- **Sync** of any number of DataStores through Open Cloud v2: hash-deduplicated
  snapshots, an observation per check, resumable runs, request pacing with a
  schedule window, Studio test player filtering, incremental runs via a game-written
  last-login OrderedDataStore, revision-history backfill, users API enrichment,
  right-to-erasure purge.
- **Profiles**: composite versions across datastores ordered by Roblox write time;
  supplemental datastores mounted into the document with per-store discovery mode.
- **Facts** in JSONata: scalar, keyed and event shapes; counter, gauge, boolean,
  timestamp and label semantics; DocumentService envelope support; helpers for Lua
  serialisation quirks; constants as bindings.
- **Derivation**: milestones and flags with bounded timing and precision, stat deltas
  with per-day rates and reset detection, segment membership per version.
- **Views**: generated wide current-state and history views, one column per fact and
  segment.
- **Grafana**: provisioned datasources per tenant and four config-agnostic dashboards
  (sync health, player state, progression, cohorts).
- **Demo**: a synthetic game with a sparse purchase store, a mock Open Cloud server,
  and `pulse demo seed`, which replays weeks of history into a separate demo database.
- **Schema management**: one `schema.sql` for fresh databases, one migration per release.
