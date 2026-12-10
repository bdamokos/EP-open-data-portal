# Development

## Running locally

Use the Node version in `.nvmrc`. SQLite full-text search (FTS5) needs Node.js 22.16 or 24+; Node.js 23 lacks it.

```sh
npm ci
npm run dev:api   # API server on 127.0.0.1:8790
npm run dev       # Vite frontend, proxying /api to the server
```

Without the activity index the app reads the Open Data API on demand. Question and legislative history, Following and Topics need the local index:

```sh
mkdir -p var/cache var/index var/corpus
ODP_CACHE_DIR="$PWD/var/cache" ACTIVITY_INDEX_DIR="$PWD/var/index" ACTIVITY_INDEX_ENABLED=true \
  CORPUS_ENABLED=true CORPUS_DIR="$PWD/var/corpus" npm start
```

The indexer starts from nothing, works within a request budget and keeps its progress, so coverage starts partial and grows over days. Never run two processes against the same index or corpus directory. `.env.example` lists the settings with their defaults; load them through your shell or service manager.

The unfinished amendment catalogue is hidden by `publicAmendmentsEnabled` in `src/publicFeatures.ts`. Its API, parsing and indexing keep running, and motion outcomes and wording comparisons stay public.

## Architecture

- The frontend (`src/main.tsx`) is a single page; navigation uses query parameters at the root. The server serves only the root page, `index.html` and `assets/`, plus flat JSON routes under `/api/`.
- The HTTP thread answers visitors from read-only SQLite connections and bounded caches. Raw ODP records and assembled views that are also on disk share one least-recently-used memory budget per thread (`EXPLORER_MEMORY_CACHE_MIB`, default 32). It owns the shared upstream request queue. Activity-index writers use a larger SQLite page cache (`ACTIVITY_INDEX_WRITER_CACHE_MIB`, default 32). Keep memory mapping off: on the Raspberry host it multiplied disk reads.
- One worker thread hosts the source writers: the activity-index writer, the corpus writer when enabled, and the background collectors (documents, official context, sitting snapshots, press, topics). Each writer holds a lease in its database, so a second process can’t write by accident. Requests from visitors never write.
- Documents (amendment lists, Commission and Council texts, document bodies) are parsed off the HTTP thread, and the results are cached by source hash and parser version in `document-parse-v1` under `ODP_CACHE_DIR`. Bump the parser version whenever a parser’s output changes.
- The index is published in generations: the writer builds a working generation and switches readers to it atomically.
- Follows and reading state stay in browser storage (`ep.following.*`). The server sees only which MEPs, questions or dossiers a tab checks for updates.
- Data lives in `activities-v1.sqlite` and `press-v1.sqlite` (index directory), `corpus-v1.sqlite` (corpus directory) and file caches under `ODP_CACHE_DIR`. All of it stays outside Git.

## Process modes

`EXPLORER_PROCESS_MODE=single` (default) runs everything in one process. `split` keeps a small always-on front (`server/front.mjs`) that serves static files and health checks, owns the upstream queue, the writer thread and the error log, and starts the API process (`server/api-child.mjs`) only when a visitor needs it:

- The API process exits after `EXPLORER_API_IDLE_MINUTES` (default 20; 0 keeps it running) without API requests. Memory returns to the system only when a process exits. Plain `/healthz` checks don’t count, but a health check with a query or an `Origin` header is passed to the API and keeps it alive.
- Requests wait for a starting process within their normal time budget; while it can’t start, the front answers 503 with `Retry-After`.
- The plenary warm-up runs only while the API process is alive, so the first visit after a long idle starts cold. To soften that, the front answers a few home-page reads from its last good copies (`EXPLORER_FRONT_SNAPSHOT_MB`, default 16; 0 turns it off; off without `ODP_CACHE_DIR`) while the API starts.

Start with `node server/main.mjs` (the Docker `CMD`); `node server/index.mjs` always runs single mode.

## Upstream requests

The Open Data API allows 500 requests per five minutes. The server enforces this as one rolling window for the whole API, reserving 20% for visitors. `ODP_REQUEST_MODE` sets background pacing:

| Mode | Behaviour |
| --- | --- |
| `normal` (default) | No extra spacing within the shared window |
| `steady` | At least 1.5 s between background starts, for periodic updates |
| `backfill` | At least 750 ms between starts (80% of the published rate), slowing after 429/503 |

`ACTIVITY_INDEX_RECOVERY_MODE=backfill` lets the writer work through recorded source gaps and overdue document refreshes between daily refreshes, within the same limits, starting a recovery generation at most every `ACTIVITY_INDEX_RECOVERY_BEGIN_INTERVAL_HOURS` (default 24: each recovery rotation copies the whole generation).

Other origins (website files, OEIL, Publications Office, Multimedia Centre) have their own small pools. `OFFICIAL_CONTEXT_DAILY_ORIGIN_LIMIT` limits context warming to 2,000 requests per origin per Brussels day by default. Topic collection uses the writer’s request budget instead. A cold procedure needs about 72 Publications Office requests across 24 languages, so warming a full term takes weeks.

Older speech months are re-checked less often: metadata every 30 days at 4–12 months old, 90 days at 1–2 years and 180 days after that, with a full text verification at 90, 180 and 365 days. A correction to an old speech can therefore take up to a year to appear.

## HTTP caching and the gateway

The server sends separate `Cache-Control` and `CDN-Cache-Control` headers. A gateway or CDN in front of it must:

- overwrite forwarded headers before `TRUST_PROXY=true` is enabled;
- keep the full query string in the cache key, and respect origin `no-store`. `Origin` need not be in the key: every read carries the same `Access-Control-Allow-Origin`, and rejected requests are `no-store`;
- forward `stale-while-revalidate` and `stale-if-error` in `CDN-Cache-Control` (up to a week). Cloudflare ignores both while Always Online is on;
- treat JSON and the extensionless portrait route as cacheable;
- require the `v` parameter on API GETs. The frontend sends `v=<API_VERSION>` (portraits use `PORTRAIT_VERSION`). Without `v` responses are CDN `no-store`, except document images, which are addressed by hash; a different version returns HTTP 409 `api_version_mismatch`, and the app shows a reload notice;
- admit `POST /api/client-errors` without caching it.

The API rejects requests from other sites. `API_READ_ORIGIN` names one exact origin that may read it with GET and HEAD, for a separately hosted client such as the media station; writes stay same-origin.

Fingerprinted assets and content-addressed document images are immutable for a year. HTML and source maps revalidate. Site routing, access control, host configuration and credentials belong outside this repository.

### Compression Dictionary Transport

Optional Compression Dictionary Transport (`dcz`) lets browsers download the entry script and large JS/CSS chunks as deltas against the previous release. After building a release, run `node scripts/prepare-entry-dictionary.mjs DIST --history-dir HISTORY_DIR` (or set `ENTRY_DICTIONARY_HISTORY_DIR`); it keeps a week of earlier releases and writes `DIST/.vite/entry-dictionary.json` plus any useful deltas into `DIST/.vite/dictionaries/`. On a first release the manifest only registers assets for later use. Without delta files the server uses ordinary compression. Stage the manifest and the delta directory from the same run, outside release backups, and mount both read-only.

It needs an HTTPS origin. The gateway must set the forwarded scheme, pass the negotiation headers on fingerprinted asset paths, preserve `Use-As-Dictionary`, `Vary`, `Content-Encoding` and the body, and bypass shared caches for requests that offer a dictionary. Check a release in Chrome and Firefox, and Safari with ordinary compression, before relying on it.

## Container and deployment

```sh
docker build --build-arg APP_REVISION="$(git rev-parse HEAD)" -t parliament-explorer .
docker run --rm -p 127.0.0.1:8790:8790 parliament-explorer
node scripts/check-runtime-image.mjs parliament-explorer "$(git rev-parse HEAD)"
```

The image runs as UID 1000 with production dependencies and built assets only. Mount persistent directories at `/data/cache`, `/data/index` and `/data/diagnostics`, owned by UID 1000, and set `ACTIVITY_INDEX_ENABLED=true`. To enable the corpus, also mount a persistent directory owned by UID 1000 at `/data/corpus` and set `CORPUS_ENABLED=true CORPUS_DIR=/data/corpus`. Outside-speaker titles also need `CORPUS_DIR`; without it they fall back to country names. `NODE_IMAGE` pins the base image; keep it aligned with `.nvmrc`. The API process runs on Node's unofficial pointer-compression build in `/opt/node-pc`, which uses less memory; an empty `EXPLORER_API_NODE` runs it on the standard Node instead.

- **Stop the old container before starting the new one.** Two writers on the same directories are not allowed.
- **Startup preparation:** before listening, the server prepares SQLite indexes and projections for the enabled services. It makes no upstream requests and skips completed work, but after schema changes it can take 20–30 minutes or more on a slow disk. The image allows a 60-minute health-check start period; deployment readiness deadlines must allow for it. `node server/migrate-indexes.mjs` runs the same preparation for maintenance.
- **Keep the data when replacing a container.** Don’t reset generations or bulk-download sources as a release check.

Disk budgets (MiB unless stated):

| Setting | Default | Notes |
| --- | --- | --- |
| `ACTIVITY_INDEX_MAX_DISK_MIB` | 8192 | Includes retained generations and WAL |
| `CORPUS_MAX_DISK_MIB` | 2048 | A full term in all languages needs about 10–15 GB |
| `OFFICIAL_CONTEXT_MAX_DISK_MIB` | 32768 | OEIL and Publications Office pages; collection pauses at 90% |
| `AMENDMENT_SOURCE_MAX_DISK_MIB` | 512 | Term-10 amendment-list DOCX; about 80 MiB now, a few MiB per plenary week |
| `DOCUMENT_TEXT_MAX_DISK_MIB` | 256 | Extracted document texts |
| `DOCUMENT_PARSE_MAX_DISK_MIB` | 256 | Parsed documents; the least recently read are evicted |
| `SITTING_SNAPSHOT_MAX_DISK_MIB` | 256 | Compressed vote and attendance snapshots, inside the activity budget |
| `BASE_SOURCE_MAX_DISK_MIB` | 128 | Native base documents; set 4096 (with `BASE_SOURCE_MAX_BINDINGS=65536`) for a one-time `BASE_SOURCE_BACKFILL=1` collection |

When one of these budgets is full, collection pauses until it is raised; retained sources aren’t evicted. Portraits have their own 1.4 GB cap.

### Shared amendment and source bodies

The activity index can store identical amendment and source bodies once across generations instead of once per generation. The app reads either layout. To convert, stop the app, wait for the writer lease to release or expire, and run:

```sh
node server/migrate-amendment-bodies.mjs --activity-dir DIR
node server/migrate-source-bodies.mjs --activity-dir DIR
```

Keep the app stopped until each command finishes; after an interruption, rerun it to continue. The conversion needs room for both layouts plus SQLite’s temporary files and WAL. The file stays the same size afterwards and counts toward the disk budget until `VACUUM`.

**Before rolling back to an older image**, stop the app and run the same commands with `--reverse` from the newer image, and wait for them to finish. `ACTIVITY_SOURCE_LAYOUT=shared` starts new databases in the shared layout (used by the tests).

## Operations

- `node server/placement-log-report.mjs --since YYYY-MM-DD` lists amendments on newly held lists that could not be placed, by reason and week. It reads `ACTIVITY_INDEX_DIR` (or `--index-dir`); `PLACEMENT_LOG_ENABLED=false` stops the logging.
- When the API lists a speech that has no record, the writer logs `[speech-source-gap]` and the data audit lists it under `speechSourceGaps`. A maintainer can load such a speech from website XML captured outside the app with `server/import-speech-record-xml.mjs`; the record gives way to any later API record.
- `npm run data:audit -- --reconcile` inventories queues, recorded gaps and missing question/answer files without starting a writer. Save the JSON and pass `--baseline FILE` later to see what was resolved and what is newly missing. Keep reports outside Git.
- Errors are logged as JSONL in `ERROR_LOG_DIR` (default `var/diagnostics`), with failed index tasks under `activity-index/`. Each directory keeps about 20 MiB and must have one writing process. `node scripts/error-summary.mjs DIR` groups them. Browser reports arrive through `POST /api/client-errors` and exclude free text, page URLs, cookies, IP addresses and user agents.
- Service log prefixes:

| Prefix | Meaning |
| --- | --- |
| `[odp-throttle]` | An upstream 429/503 and the pause applied |
| `[odp-monitor]` | Per-minute request summary: status counts, route families, quota headroom, the HTTP thread's response cache |
| `[writer-memory]` | At start and every 10 minutes: the writer thread's own memory (not its nested threads), response cache and forced collections so far |
| `[heap-release]` | The HTTP thread collected its garbage after 30 s without requests: pause, and used and committed heap before and after |
| `[event-loop-delay]` | HTTP thread delay over 100 ms (p99) or 250 ms (max) |
| `[request-slow]` | An API request that took 1 s or more: route (no query), status, elapsed time, main-thread CPU and memory change |
| `[sqlite-slow]` | A main-thread SQLite statement that took 250 ms or more |
| `[sqlite-profile]` | Only with `SQLITE_PROFILE_MINUTES` (1–60): per thread and window, the statements that read the most bytes and took the most time. Reads are kernel read calls, page-cache hits included, so they show statements that miss SQLite's cache |
| `[roster-gap]` | A check of Parliament’s member roster: people listed, people sitting and how many sitting members were missing |
| `[background-slow]` | A writer loop or task that took 250 ms or more (some 5 s); `threadReadMiB` is everything its thread read meanwhile |
| `[generation-begin]` | A finished rotation: time and MiB read per step |
| `[base-source-backfill]` | Progress of the optional base-document collection |

## Verification

Run the checks in [Contributing](../CONTRIBUTING.md). For visible changes, check the directory, a profile, question and speech reading, vote and country views, language selection, Following, and mobile layouts, in light and dark appearance. Test media through the official player after an explicit Play, including the requested audio language. Local fixtures omit parts of the archive, so their counts are not live figures.
