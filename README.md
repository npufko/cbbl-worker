# cbbl-worker

Demo parsing for [cbbl](https://v2.cbbl.net), a CS2 stats site. Public so the standard GitHub
Actions runners are free.

This repo holds no data and no site code. It is woken by a `repository_dispatch` from cbbl, downloads
one demo to the runner's disk, parses it, posts the result back, and exits. The demo is deleted with
the runner — nothing is stored here or anywhere else.

## What runs

`.github/workflows/parse-demo.yml`, triggered **only** by `repository_dispatch` (type `parse-demo`)
with `client_payload: { docId, url }`. There is no `pull_request` trigger, so a fork can never run
with these secrets.

1. Build `cbbl-parse` from `parser/` (Go 1.24, demoinfocs v5).
2. `worker/src/parse-job.mjs`: check the URL's host against the allowlist, download, parse.
3. `POST /api/ingest/parsed` to cbbl with a bearer token.

## Layout

| Path | What |
|---|---|
| `parser/cmd/cbbl-parse` | demo → per-map stats JSON (rating, KAST, opening duels, clutches) |
| `parser/internal/` | demo opening (`.dem`, `.dem.zst`, `.dem.bz2`), stats collector, rating |
| `worker/src/parse-job.mjs` | the job: allowlist, download, parse, report |

## Required configuration

Settings → Secrets and variables → Actions.

**Secrets**

| Name | Value |
|---|---|
| `CBBL_URL` | `https://v2.cbbl.net` |
| `WORKER_SECRET` | shared with cbbl's `WORKER_SECRET`; authenticates `POST /api/ingest/parsed` |
| `GOOGLE_SERVICE_ACCOUNT` | optional: the JSON key of a read-only Google service account, for lan-parse while public downloads are locked |

**Variables**

| Name | Value |
|---|---|
| `DEMO_URL_HOSTS` | comma-separated allowlist of demo CDN hosts |

The worker re-checks `DEMO_URL_HOSTS` itself before fetching anything, even though cbbl already
allowlisted the host — this repo must never become an open proxy.

## Local run

```powershell
Set-Location parser
go build -o ../worker/cbbl-parse ./cmd/cbbl-parse
go test ./...
```

```powershell
Set-Location worker
$env:DOC_ID = "faceit:<id>"
$env:DEMO_URL = "<presigned url>"
$env:CBBL_URL = "http://localhost:3000"
$env:WORKER_SECRET = "<same as cbbl>"
$env:ALLOWED_HOSTS = "<host of the url above>"
node src/parse-job.mjs
```
