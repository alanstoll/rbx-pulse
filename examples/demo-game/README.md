# Demo game

A synthetic game used for tests, docs, and starter dashboards. It has nothing to do
with any real game; it exists so the framework can be exercised end to end without a
private schema.

The one-command path is `npm run pulse -- demo seed`: it generates the world, starts the
mock server on an ephemeral port, replays weekly syncs through sync, extract, derive and
enrich into the `pulse_demo` database, and prints where to look. Everything below is the
same machinery exposed piece by piece.

```sh
# 1. generate 500 players' worth of records (deterministic for a seed)
npm run pulse -- demo generate --players 500 --seed 42

# 2. serve them as a mock Open Cloud v2 API with rate limiting
npm run pulse -- demo serve --rpm 300

# 3. validate the demo config
npm run pulse -- config validate --config examples/demo-game/config

# 4. try expressions against a single record
npm run pulse -- eval "progress.quests.completed" --record examples/demo-game/sample-record.json

# later: 10% of players return and play (within the last day), then sync again
npm run pulse -- demo tick --fraction 0.1
```

Record shape (inside a DocumentService-style envelope by default):

| Path | Kind | Notes |
|---|---|---|
| `profile.createdAt`, `profile.lastSeenAt` | timestamps (unix seconds) | |
| `profile.playtimeSeconds`, `stats.xp`, `stats.enemiesDefeated`, `stats.distance` | counters | |
| `stats.coins`, `stats.gems` | gauges | |
| `progress.areas` | map of booleans | `[]` when empty (Lua quirk) |
| `progress.quests.completed` | map of `{at, count}` | exact timestamps for milestones |
| `flags.*` | booleans | |
| `collection` | map of `{found, firstAt, count}` | keyed fact source |
| `inventory.slots` | array of object or `false` | `false` placeholders (Lua quirk) |
| `recentEvents` | rolling last 10 `{t, d, ts}` | event harvesting source |

Level is intentionally not stored; it is derived from `stats.xp` in config.

## The `Purchases` store

About 5% of players also have an entry in a second, sparse datastore: a flat array of
`{at, currency, placeId, productId, productKey, purchaseId, robuxSpent}` with no
envelope, keyed by bare user id. `game.yaml` mounts it at `purchases`, so
`facts.yaml` reads `$count(purchases)` as if the array lived inside the record, and
`sync.discovery: list` keeps the sync from probing the 95% who have no entry.
`demo tick` adds purchases for some buyers and a few first-time buyers.

```sh
npm run pulse -- eval '$count(purchases)' --record examples/demo-game/sample-record.json \
  --store purchases=examples/demo-game/sample-purchases.json --config examples/demo-game/config
```

## The `SessionLog` stream

Session telemetry, written by the game servers rather than kept per player
(`config/streams.yaml`). Every few minutes each server writes one new key,
`<yyyy-mm-dd>/<server>/<n>`, holding the session segments that closed since its last
write, for whichever players were on it. Keys are never rewritten. The numbers come from
the same simulated play that changes the player records, so a player's last session
ends with the xp their record holds. `sample-session-log.json` is one key's value.

| Path | Kind | Notes |
|---|---|---|
| `v`, `server`, `placeId`, `flushedAt`, `dropped` | header | the batch header, `$batch` in expressions |
| `sessions[]` | list of segments | the items |
| `userId`, `session`, `part` | identity | `session:part` is the item id; `part` orders a session's segments |
| `joinedAt`, `startedAt`, `endedAt`, `leftAt` | timestamps (unix seconds) | `leftAt` only on the last segment |
| `final` | `true` on the last segment | missing when the server died first |
| `device` | text | `touch`, `keyboard`, `gamepad` |
| `levelStart`, `levelEnd` | readings | first / last across a session |
| `wallet.<currency>.start`, `.end` | readings | coins, gems, xp |
| `wallet.<currency>.ins.<reason>`, `.outs.<reason>` | counters | `[]` when nothing moved (Lua quirk) |
| `combat.enemiesDefeated`, `movement.distance` | counters | |
| `finds.<itemId>` | counters | items found this segment |
| `fps` | five numbers | seconds in each frame-rate bucket |
| `events[]` | `{t, k, id}` | `t` = seconds since the session began; `k` = `quest`, `level`, `find` |

Counters cover their own segment, so a session's total is the sum of its segments,
which is the default rollup; readings take the first or last segment. The demo's
servers cut a session into a new segment every 30 minutes, run some Studio playtests
(`studio-` servers, test players with negative ids, dropped by `includeTest: false`),
occasionally die before marking a session's last segment `final`, and occasionally
write a segment twice; the item id makes that count once.

Telemetry starts with the demo's first weekly sync, as if the game added it then: the
records' earlier history has none. `demo generate` writes the last seven days of
sessions; `demo tick` adds the new ones.

```sh
npm run pulse -- streams preview examples/demo-game/sample-session-log.json --stream sessions \
  --config examples/demo-game/config --values
npm run pulse -- streams status --database-url postgres://pulse:pulse@localhost:5432/pulse_demo
```

After `demo seed`, for example, coins earned per day against the level players were at
when they played:

```sql
SELECT date_trunc('day', g.start_at) AS day, h.level, count(*) AS sessions, sum(v.num) AS coins_earned
  FROM stream_group g
  JOIN v_stream_group_value v ON v.stream = g.stream AND v.group_id = g.group_id AND v.key = 'wallet.coins.ins.play'
  JOIN v_player_history h ON h.user_id = g.user_id AND g.end_at >= h.valid_from AND (h.valid_to IS NULL OR g.end_at < h.valid_to)
 WHERE g.stream = 'sessions' AND NOT g.is_test
 GROUP BY 1, 2 ORDER BY 1, 2;
```
