# Results store: scrape on a schedule, analyze in milliseconds

`gstack-results` keeps the output of saved browser-skills (and any other command
that prints JSON) in a local SQLite database. Scrapes run on a schedule. Analyses
read the stored tables and never wait on a browser or the network.

## Set up a dataset

```bash
# A saved browser-skill, refreshed every 6 hours, considered fresh for 24
gstack-results add hn --skill hackernews-frontpage --every 6h --ttl 24h

# Any command that prints JSON works too
gstack-results add permits --cmd '["bun","run","scripts/pull-permits.ts"]' --every 1d --rows data.items

# Data you already have
gstack-results ingest leases --file leases.json
```

The payload can be a JSON array, an object with one array field (like the
`{ "stories": [...], "count": 30 }` that `hackernews-frontpage` prints), or
anything else with `--rows path.to.array`.

## Turn on the schedule

```bash
gstack-results schedule          # prints the cron line
```

Add that line with `crontab -e` (or the launchd equivalent it prints). The
heartbeat runs `gstack-results refresh --due`, which only refreshes datasets
whose own `--every` has elapsed, one at a time, so scrapes share one browser.

## Read

```bash
gstack-results list                                    # state, age, rows per dataset
gstack-results get hn --json                           # rows of the current good copy
gstack-results query "SELECT title, points FROM ds_hn WHERE points > 100"
```

Every dataset gets a view named `ds_<name>` (dashes become underscores) with one
column per top-level field, plus the raw row as `data`. Queries open the store
read-only.

From TypeScript:

```ts
import { openStore, readDataset } from '../lib/results-store';
const db = openStore({ readonly: true });
const { state, rows } = readDataset(db, 'hn');
```

## Freshness and failure

| State | Meaning |
|---|---|
| `warm` | Current copy is within its TTL |
| `stale` | Past TTL; the read still returns the stored copy immediately |
| `stale-fallback` | The latest refresh failed; you are reading the last good copy |
| `missing` | No good copy yet (`get` exits 3) |

A refresh replaces the current copy only when it fully succeeds. A crash, a
timeout, a non-JSON page (a captcha, a login wall), or an empty result keeps the
previous copy live and records the error. Use `--allow-empty` for datasets where
zero rows is a real answer. After a failure, `--due` waits 15 minutes before
retrying so a broken scraper does not hammer the site.

`get --refresh-if-stale` opts into an inline refresh when you would rather wait
than read stale data.

The store keeps the last 3 good copies of each dataset (`gstack-results history <name>`
shows attempts). It lives at `~/.gstack/results/results.db`; set
`GSTACK_RESULTS_DB` to put it elsewhere.
