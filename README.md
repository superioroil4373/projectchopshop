# ChopShop: Secure Asynchronous Architecture

> **Automated, Cryptographically Verified Data Injection and Rendering for Video Design Systems**

`ChopShop` is a hardened, headless macOS background service that powers automated After Effects template injection. It operates on a zero-trust model—pulling jobs from GCP Pub/Sub, dynamically verifying payloads with HMAC-SHA256 signatures, and executing renders invisibly in the background via macOS `launchd`.

This repository hosts the sanitized background daemon (`daemon_core.js`), the render engine (`chopshop.js`), and the zero-touch deployment script (`install.sh`).

![ChopShop Architecture Diagram](./chopshop-architecture.png)

---

## 🏗️ Architecture Overview

1. **Client Trigger (Slack):** A designer triggers a render command via Slack.
2. **Webhook Ingest (GCP Cloud Functions):** Validates Slack's HMAC signature, sanitizes user inputs, and publishes the job payload to the queue.
3. **Job Queue (GCP Pub/Sub):** Decouples Slack from rendering and prevents runaway retry loops via explicit message acknowledgments.
4. **Signed Payload Delivery (Cloudflare Worker):** Validates the requesting machine's hardware hash against Google Sheets, pulls the latest render engine from GitHub, and signs the payload using `ENGINE_SIGNING_SECRET`.
5. **Background Execution (macOS Daemon):** A dependency-free `pkg` binary running via `launchd` in `~/.chopshop_local/`. It fetches `ENGINE_SIGNING_SECRET` from GCP Secret Manager, verifies the payload signature, executes the After Effects render in an isolated sandbox, syncs outputs to Box, and posts a completion update back to Slack.

---

## 🚀 Setup & Compilation

### 📋 Prerequisites
- **macOS** with Adobe After Effects installed in `/Applications`
- **Node.js 18+** (required on the build machine only)
- **GCP Project** with Cloud Functions, Pub/Sub, and Secret Manager configured

### 🔨 1. Compile the Daemon Binary
Bundle `daemon_core.js` into standalone macOS executables so end-users do not need Node.js or `npm` installed:

```bash
npm install -g pkg
npx pkg daemon_core.js --target node18-macos-arm64,node18-macos-x64 --output chopshop-daemon
```

### 📥 2. Zero-Touch Team Deployment
Package the compiled binary (`chopshop-daemon`), your GCP Service Account JSON (`chopshop-daemon-key.json`), and `install.sh` into a ZIP archive for your team.

Designers install the service without administrator (`sudo`) privileges by running:

```bash
chmod +x install.sh
./install.sh
```

This installs the files to `~/.chopshop_local/` with restricted permissions (`0700`/`0600`) and registers `com.chopshop.daemon` with macOS `launchd` so it starts automatically on login.

---

## 🔒 Security & Resilience

- **No Hardcoded Secrets:** Cryptographic keys (`ENGINE_SIGNING_SECRET`) are retrieved dynamically at runtime from GCP Secret Manager.
- **Cryptographic Verification:** The macOS daemon verifies the `X-Engine-Signature` header (HMAC-SHA256) before executing any engine code.
- **Permissionless User-Space Install:** Runs entirely within `~/.chopshop_local/`, avoiding system directory modifications or `sudo` prompts.
- **Loop Protection:** Explicit Pub/Sub message acknowledgments and delivery attempt limits prevent failed jobs from triggering infinite retry loops.

---

## 🩺 Self-Healing & Observability

The daemon is built to recover on its own and to never fail silently.

- **Supervisor process:** the daemon runs as a small supervisor plus a worker process. If the worker crashes, the supervisor restarts it with exponential backoff (1s → 60s) and flags crash loops (5 crashes in 10 minutes). `launchd`'s `KeepAlive` covers the supervisor itself. Set `CHOPSHOP_NO_SUPERVISOR=1` to run the worker directly.
- **Self-healing Pub/Sub stream:** the StreamingPull connection is rebuilt after any stream error or unexpected close, after the Mac wakes from sleep, and periodically while idle. This prevents the classic "process alive, but no longer receiving jobs" failure on laptops.
- **Job safety:**
  - Renders are killed after `CHOPSHOP_JOB_TIMEOUT_MIN` (default 20), together with any After Effects processes they started.
  - A job interrupted by a crash is retried once; if it crashes the daemon again, it is dropped and the user is told.
  - Jobs older than `CHOPSHOP_MAX_JOB_AGE_MIN` (default 30, `0` = never skip) when they arrive are skipped with a message, rather than rendering hours late.
- **Every failure is reported:** each problem is sent to the requesting user in Slack (via the Worker's `/notify` route) and logged to the Google Sheet (via the Worker's telemetry route, as rows with `client = DAEMON` or `ENGINE`).

| Event | Slack | Meaning |
|---|---|---|
| `DAEMON_STARTED` | – | Daemon (re)started |
| `DAEMON_CRASHED` / `DAEMON_CRASH_LOOP` | ✔ | Worker crashed and was restarted / keeps crashing |
| `DAEMON_UNCLEAN_RESTART` | ✔ | Previous run was killed without shutting down |
| `STREAM_ERROR` | – | Pub/Sub connection error, reconnecting |
| `STREAM_DOWN` / `STREAM_RECOVERED` | ✔ | Disconnected for 5+ minutes / reconnected |
| `KEY_FILE_MISSING`, `MACHINE_NOT_AUTHORIZED`, `PROVISION_FAILED` | some | Setup problems |
| `BOX_NOT_AVAILABLE` | ✔ | Template folder or `render_layouts` not on disk |
| `ENGINE_FETCH_NETWORK`, `ENGINE_FETCH_FAILED`, `SIGNING_SECRET_FAILED`, `ENGINE_SIGNATURE_INVALID` | ✔ | Engine could not be downloaded or verified |
| `ENGINE_TIMEOUT`, `ENGINE_FAILED` | ✔ | Render hung / engine exited with an error |
| `JOB_EXPIRED`, `JOB_ABANDONED`, `JOB_INVALID`, `JOB_PARSE_ERROR` | ✔ | Job not run (see detail) |

Alerts that are not tied to one request (crashes, outages) are sent as a DM to the last user who rendered on that Mac.

### Local files (`~/.chopshop_local/`)

- `daemon.log`: full daemon log, including engine and `aerender` output (rotates at 5 MB)
- `daemon_state.json`: last user, the job in flight, crash bookkeeping
- `error_*.log`: After Effects script errors

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `GCP_PROJECT_ID` | – | GCP project hosting Pub/Sub and Secret Manager |
| `WORKER_URL` | – | Cloudflare Worker base URL |
| `CHOPSHOP_ROOT` | `~/Documents/ChopShop_Templates` | Shared templates folder |
| `PUBSUB_SUBSCRIPTION` | `chopshop-daemon-<machine hash prefix>` | Subscription to listen on |
| `CHOPSHOP_JOB_TIMEOUT_MIN` | `20` | Render timeout |
| `CHOPSHOP_MAX_JOB_AGE_MIN` | `30` | Skip jobs older than this (`0` = never) |
| `CHOPSHOP_STREAM_REFRESH_MIN` | `60` | Idle stream refresh interval |
| `CHOPSHOP_NO_SUPERVISOR` | unset | `1` disables the built-in supervisor |

### Troubleshooting a Mac

```bash
launchctl list | grep -i chopshop          # is the service loaded? (PID, last exit code)
tail -n 100 ~/.chopshop_local/daemon.log   # what the daemon has been doing
launchctl kickstart -k gui/$(id -u)/com.chopshop.daemon   # restart it
```

On start the daemon logs `Listening on chopshop-daemon-xxxxxxxxxxxx`. That suffix is the first 12 characters of the machine hash shown by `install.sh`.
