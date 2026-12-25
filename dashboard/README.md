# Real Estates Watcher — Standalone Dashboard

A zero-dependency Node.js (>= 22.12) web dashboard that runs alongside `RealEstatesWatcher.UI.Console` in the same Docker container (or locally) to manage multiple watcher instances.

## Features

- **Hybrid instance discovery**:
  - Auto-discovers `config.ini` files under `INSTANCES_DIR` (`instances/*/config.ini` or `instances/*.ini`).
  - Accepts arbitrary config paths via CLI `--config` / `-c` flags, the `INSTANCE_CONFIGS` env var, or the **+ Add** button in the UI (without moving your files).
  - Detects externally running `RealEstatesWatcher.UI.Console` processes by reading their `--config` / `-c` argument (via `/proc/<pid>/cmdline` on Linux/Docker or `Win32_Process` on Windows), loads their config, and lets you **Adopt** them under dashboard control for live stdout stats and graceful shutdown.
- **Instance control**: Start, stop (graceful `exit` via stdin with timeout fallback), and restart individual or all instances. Remembers running instances across container restarts.
- **Run statistics**: Parses NLog console output in real time to record each initial and periodic run, per-portal downloaded ad counts, new ads processed, duration, and errors.
- **Downloaded ads browser**: Reads ads from `[storage]` (SQLite via built-in `node:sqlite` or JSON) with fallback to `[file]` output (`PlainText` / `Html`), with search, portal/layout/price filters, and sorting.
- **Configuration viewer & editor**: View and edit all `config.ini` sections (including toggling individual portal URLs on/off) with `[email]` passwords redacted and preserved when left blank.
- **Live logs**: Real-time log streaming over Server-Sent Events (SSE) with level and text filtering.
- **Optional authentication**: Set `DASHBOARD_USER` and `DASHBOARD_PASSWORD` to protect the dashboard with HTTP Basic Auth.

## Quick Start (Docker Compose)

1. Create an `instances/` folder in the repository root and place one `config.ini` per subfolder (or one `*.ini` file per instance), e.g.:
   ```text
   instances/
   ├── brno-flats/
   │   └── config.ini
   └── prague-houses/
       └── config.ini
   ```
   Make sure each instance uses its own `[storage]` `path` (e.g. `/app/data/brno-flats.db`) and/or `[file]` `main_path` (e.g. `/app/output/brno-flats.txt`) so instances do not overwrite each other.

2. Start the container:
   ```sh
   docker compose up -d --build
   ```

3. Open `http://localhost:8080`.

## Running Locally (Outside Docker)

```sh
PORT=8080 \
WATCHER_BIN=dotnet \
WATCHER_ARGS_PREFIX="RealEstatesWatcher.UI.Console/bin/Release/net10.0/RealEstatesWatcher.UI.Console.dll" \
WATCHER_CWD="." \
INSTANCES_DIR="./instances" \
DASHBOARD_DATA_DIR="./dashboard-data" \
node dashboard/server.js
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port to listen on |
| `HOST` | `0.0.0.0` | Bind address |
| `WATCHER_BIN` | `/app/RealEstatesWatcher.UI.Console` | Watcher executable path |
| `WATCHER_ARGS_PREFIX` | *(empty)* | Optional space-separated args prepended before `--config <path>` (e.g. DLL path when `WATCHER_BIN=dotnet`) |
| `WATCHER_CWD` | `/app` | Working directory for spawned watcher processes & relative path resolution |
| `INSTANCES_DIR` | `/app/instances` | Directory scanned for `*/config.ini` and `*.ini` |
| `INSTANCE_CONFIGS` | *(empty)* | Optional comma/newline-separated list of explicit `config.ini` paths (supports `name=/path/to/config.ini`); can also be passed via `--config` / `-c` CLI args |
| `EXTERNAL_SCAN_INTERVAL_MS` | `10000` | Interval (ms) for scanning externally running watcher processes (`0` disables periodic scan) |
| `DASHBOARD_DATA_DIR` | `/app/dashboard-data` | Directory where persisted run history, registered instances, and auto-start state are saved |
| `DASHBOARD_USER` | *(unset)* | Optional HTTP Basic Auth username |
| `DASHBOARD_PASSWORD` | *(unset)* | Optional HTTP Basic Auth password (both must be set to enable auth) |

## Running Tests

```sh
cd dashboard
npm test
```
