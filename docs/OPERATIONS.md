# Operating rbx-pulse

## The scheduled job

`pulse run` is the one command a schedule needs. It syncs (resuming a paused run if
there is one), then assembles profiles, extracts facts and segments, derives
milestones, flags and stat deltas, regenerates the wide views, and enriches any
players that have no username yet. Exit code 0 means everything completed; 2 means the
sync paused (Ctrl-C, key limit, or outside the sync window) and the next run will
resume it; 1 means an error.

Weekly is a sensible cadence for longitudinal questions; run it more often if you
want finer milestone timing. Every run re-reads every key unless a last-login index is
configured (below), so budget the time: at the 300-per-minute floor of the DataStore
read budget, 157k keys is about nine hours.

### Windows Task Scheduler

`scripts\pulse-run.cmd` runs the job and appends to `logs\pulse-<date>.log`.
Register it weekly at 03:00 on Sundays:

```
schtasks /Create /TN "rbx-pulse weekly" /SC WEEKLY /D SUN /ST 03:00 ^
  /TR "\"D:\java\rbx-pulse\scripts\pulse-run.cmd\"" /F
```

Docker Desktop must be running for Postgres and Grafana to be reachable. If the
machine may be asleep at that time, enable "Wake the computer to run this task" in the
task's Conditions tab, or pick a time it is awake.

### cron

```
0 3 * * 0  /path/to/rbx-pulse/scripts/pulse-run.sh
```

### Sync window

To keep the job inside quiet hours regardless of when it starts, set a window in
`game.yaml`; the sync sleeps outside it and resumes when it opens:

```yaml
sync:
  window: { start: "02:00", end: "07:00", timezone: "America/New_York" }
```

## Incremental sync with a last-login index

Open Cloud cannot list "entries changed since". If the game writes an OrderedDataStore
keyed by user id with the login time as the value, the sync can list that index newest
first and stop at the previous run's start time, fetching only players who actually
played. Configure it in `game.yaml`:

```yaml
sync:
  index:
    orderedDatastore: LastLogin   # OrderedDataStore name
    scope: global
    keyTemplate: "{userId}"       # how index keys map to user ids
    valueUnit: seconds            # or millis
    marginMinutes: 120            # look back a little before the previous run
```

The first run, and any run with `--full`, still lists every key. The API key needs the
extra scope `universe.ordered-data-store.scope.entry:read`. Players who never log in
after the index was introduced are never re-fetched, which is correct: their records
cannot have changed.

It is safe to configure the index before the game writes it. A run uses the index only
when the index's oldest entry is older than the cutoff (previous run minus the margin).
Until then, including while the index is empty, it lists every key. Once the game code
ships, the next full run becomes the baseline. When you publish, restart or migrate
servers: old servers keep running old code and never write the index.

`pulse sync --since <time>` fetches only the players the index reports active since
then. Like any completed run, it is the baseline for the next plain run, which continues
from its start minus the margin. Choose a time no later than the previous run's start
minus the margin, or players active in between are skipped until they log in again.
Run `--full` when you want every key re-read.

Game side, the write is one line per login, for example
`OrderedDataStore:SetAsync(tostring(userId), os.time())`, budgeted like any other
DataStore write.

## Adding a supplemental datastore

Any datastore listed after the first in `game.yaml` is supplemental: a piece of the
player record kept under a separate key. Mount it so expressions read it as a field of
the record, and pick how its keys are discovered:

```yaml
datastores:
  - name: PlayerData_v4                # primary: the root document
    keyTemplate: "{userId}"
    envelope: documentservice
  - name: Purchases_v1                 # supplemental
    keyTemplate: "{userId}"
    envelope: raw
    mount: purchases                   # appears as `purchases` in every expression
    sync:
      discovery: list                  # or index (default when sync.index is configured)
      backfill: false                  # rows are timestamped already
```

`discovery: list` enumerates the store's own keys and reads each existing entry on every
run (pages of 256 keys, one read per key). `discovery: index` reads the store for every
player the login index reports active, and most of those reads return nothing for a
sparse store. Rule of thumb: use `list` when the store has fewer keys than the index
reports active players per run, `index` otherwise. Both are correct.

Onboarding a new store does not disturb the primary's incremental sync:

```sh
pulse sync --datastore Purchases_v1      # list + one read per existing key
pulse extract                            # rebuilds versions for players who have the store
```

Expect `playersRebuilt` to jump on that extract: each of those players' histories gains
the store at its revision time, and everything after that point is recomputed. Players
without the store are untouched, and for them the mount is simply absent (`$count` is
0, `$sum` is undefined, comparisons are false).

Test expressions against local samples before syncing:

```sh
pulse eval '$count(purchases)' --record samples/record.json --store purchases=samples/purchases.json --config config
```

`pulse runs` and the "Latest run by datastore" panel in the sync-health dashboard show
each store's outcome, with `absent` (no entry for a player reached through the index;
expected) separate from `missing` (a listed key vanished).

## Adding a stream

A stream (`streams.yaml`) is a store whose keys are written once, each holding a batch of
items: session telemetry flushed by every server, for example. `pulse sync` reads it
after the datastores, fetching only keys it has not read before; `pulse extract`
flattens every item into values, harvests its events and combines its groups.

```sh
pulse streams preview samples/flush.json --stream sessions --values   # what one value yields, offline
pulse sync --stream sessions                                            # this stream only
pulse extract
pulse streams status
```

Cost per run: one list request per 256 keys (per listed day with a `{date}` prefix),
plus one read per new key. Without a prefix every run lists the whole store, so give
day-partitioned keys a prefix. rbx-pulse never deletes; if the store must be emptied,
something else does it, and keys deleted after they were read cost nothing here.

Query values through `v_stream_value` (per item) and `v_stream_group_value` (per group,
combined by the rollup rules). Each row carries the path as `key` (`wallet.gold.ins.Quest`)
and as an array, so dimensions come out positionally:

```sql
SELECT path[2] AS currency, path[4] AS reason, sum(num)
  FROM v_stream_group_value
 WHERE stream = 'sessions' AND NOT is_test AND path[1] = 'wallet' AND path[3] = 'ins'
   AND start_at >= now() - interval '7 days'
 GROUP BY 1, 2 ORDER BY 3 DESC;
```

`user_id` joins to `player` and to `v_player_history` on `start_at` between
`valid_from` and `valid_to`, which gives each session the player's facts and segments as
they were when it was played.

## A second universe (development, staging)

One database holds one universe; the first sync claims it in the `tenant` table and a
config for any other universe is refused. To work against another universe, give it its
own config directory and database:

```sh
docker compose exec postgres createdb -U pulse pulse_dev
pulse db migrate --database-url postgres://pulse:pulse@localhost:5433/pulse_dev
pulse sync --config config-dev --database-url postgres://pulse:pulse@localhost:5433/pulse_dev
```

`config-*/` is gitignored like `config/`. The config's `apiKeyEnv` names the variable
holding that universe's key. Studio playtests only write to development universes, so
that is where `includeTestPlayers` and a stream's `includeTest` are usually turned on.

## Backfill from revision history

Roblox keeps prior revisions of an entry for about 30 days after they are overwritten.
`pulse backfill` reads them for recently active players and stores them as earlier
snapshots, so milestone timing and stat deltas start with history instead of waiting
for the next sync. Each revision is one read request; `--max-revisions` caps the cost
per player. Run it once after the first full sync, and optionally again after a long
gap between syncs.

## Enrichment

`pulse enrich` fills username, display name, account creation time, locale and premium
status from the public users API. `pulse run` does this for new players automatically;
use `--refresh-days 90` to refresh older rows.

## Purging a player

`pulse purge <userId> --yes` removes every stored trace: snapshots, observations,
profile versions, facts, events, milestones, deltas, segment rows, the player row, and
the player's stream items with their values, events and groups.
Use it to honour deletion requests forwarded by Roblox.

## Upgrading

```sh
git pull && npm install
npm run pulse -- db migrate     # applies any release migrations this database has not seen
```

Migrations are idempotent, so a run that failed halfway is safe to repeat. A database
created during rbx-pulse's pre-release development is recognised and carried forward
automatically. See `db/README.md` for how migrations are organised.

## Backups

The database is the only state. `docker compose exec postgres pg_dump -U pulse pulse > backup.sql`
is enough; raw snapshots are the source of truth and everything else is rebuildable
with `pulse extract --rebuild`.
