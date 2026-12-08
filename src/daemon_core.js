'use strict';
/**
 * ChopShop daemon.
 *
 * Self-healing layout:
 *   - When started directly (`node daemon_core.js`) this process becomes a small
 *     SUPERVISOR that forks the real daemon (the WORKER) and restarts it with
 *     backoff whenever it crashes, reporting each crash to Slack + the sheet.
 *   - The WORKER keeps its Pub/Sub stream alive: it reconnects on any stream
 *     error or unexpected close, refreshes the connection after the Mac wakes
 *     from sleep, and periodically refreshes it while idle.
 *   - Every failure that used to be silent is reported to the editor in Slack
 *     and logged to the ChopShop sheet (rows with client = "DAEMON").
 *
 * Set CHOPSHOP_NO_SUPERVISOR=1 to run the worker without the supervisor.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync, spawn, fork } = require('child_process');

const DAEMON_VERSION = '2.0.0';
const ROLE = process.env.CHOPSHOP_DAEMON_ROLE === 'worker' ? 'worker' : 'main';

const ENGINE_DIR = path.join(os.homedir(), '.chopshop_local');
const GCP_PROJECT_ID = (process.env.GCP_PROJECT_ID || 'your-gcp-project-id').trim();
const KEY_FILENAME = process.env.GOOGLE_APPLICATION_CREDENTIALS || path.join(ENGINE_DIR, 'chopshop-daemon-key.json');
const WORKER_URL = (process.env.WORKER_URL || 'https://your-worker-url.workers.dev').replace(/\/+$/, '');
const LOCAL_USER = os.userInfo().username.toLowerCase();
const CHOPSHOP_ROOT = process.env.CHOPSHOP_ROOT || path.join(
    os.homedir(),
    'Documents/ChopShop_Templates'
);

const STATE_FILE = path.join(ENGINE_DIR, 'daemon_state.json');
const LOG_FILE = path.join(ENGINE_DIR, 'daemon.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024;

const minutes = (envName, fallback) => {
    const n = Number(process.env[envName]);
    return (Number.isFinite(n) && n >= 0 ? n : fallback) * 60_000;
};
const JOB_TIMEOUT_MS = minutes('CHOPSHOP_JOB_TIMEOUT_MIN', 20);      // kill a render that runs longer than this
const MAX_JOB_AGE_MS = minutes('CHOPSHOP_MAX_JOB_AGE_MIN', 30);      // skip (and report) jobs older than this; 0 = never skip
const STREAM_REFRESH_MS = minutes('CHOPSHOP_STREAM_REFRESH_MIN', 60); // refresh the Pub/Sub stream this often when idle
const OUTAGE_ALERT_MS = 5 * 60_000;                                  // tell the editor if the stream is down this long
const WATCHDOG_INTERVAL_MS = 30_000;
const SLEEP_GAP_MS = 90_000;

// Printed by chopshop.js after it has already told the editor about a failure.
const NOTIFIED_MARKER = '[ChopShop] USER_NOTIFIED';

process.env.GOOGLE_APPLICATION_CREDENTIALS = KEY_FILENAME;

if (!fs.existsSync(ENGINE_DIR)) {
    fs.mkdirSync(ENGINE_DIR, { recursive: true, mode: 0o700 });
}

// ========================================================
// SHARED HELPERS (used by supervisor and worker)
// ========================================================

function getMachineHash() {
    try {
        const rawUuid = execSync("ioreg -rd1 -c IOPlatformExpertDevice | awk '/IOPlatformUUID/ { split($0, line, \"\\\"\"); print line[4] }'").toString().trim();
        if (!rawUuid) throw new Error('empty IOPlatformUUID');
        return crypto.createHash('sha256').update(rawUuid).digest('hex');
    } catch {
        return crypto.createHash('sha256').update(os.hostname()).digest('hex');
    }
}

const MACHINE_HASH = getMachineHash();
const SHORT_HASH = MACHINE_HASH.slice(0, 12);
// One filtered subscription per Mac by default; set PUBSUB_SUBSCRIPTION to use a shared one.
const SUBSCRIPTION_NAME = process.env.PUBSUB_SUBSCRIPTION || `chopshop-daemon-${SHORT_HASH}`;

function log(level, ...parts) {
    const msg = parts.map(p => (p instanceof Error ? (p.stack || p.message) : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    const line = `${new Date().toISOString()} [${ROLE === 'worker' ? 'daemon' : 'supervisor'}] ${level.toUpperCase()} ${msg}`;
    if (level === 'error' || level === 'warn') console.error(line); else console.log(line);
    try {
        if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
            fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
        }
        fs.appendFileSync(LOG_FILE, line + '\n', { mode: 0o600 });
    } catch { /* logging must never crash the daemon */ }
}

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch { return {}; }
}

function updateState(patch) {
    const next = { ...readState(), ...patch };
    try {
        const tmp = `${STATE_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
        log('warn', 'Could not write daemon state:', e.message);
    }
    return next;
}

function isProcessAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const truncate = (s, n) => {
    const str = String(s ?? '');
    return str.length > n ? `${str.slice(0, n - 1)}…` : str;
};

// slackUserId from the Worker is "channelId|userId". For alerts that are not a
// reply to a specific request, DM the editor instead of posting in a channel.
function dmTarget(slackUserId) {
    if (!slackUserId) return null;
    const parts = String(slackUserId).split('|');
    const user = parts[parts.length - 1];
    return user && user !== 'undefined' && user !== 'null' ? `|${user}` : null;
}

async function postToWorker(urlPath, body, timeoutMs = 10_000) {
    return fetch(`${WORKER_URL}${urlPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
    });
}

// Rows go through the same Worker -> Apps Script path as the engine's render
// analytics, so they land in the existing sheet without any server change:
// client = "DAEMON", ip = the request's project name, time = "EVENT: detail".
// The extra fields (event, level, detail, machine, version) are there for the
// Apps Script to use if it is ever extended to write a dedicated tab.
async function logToSheet(event, level, detail, ip) {
    try {
        const res = await postToWorker('/', {
            action: 'analytics',
            username: LOCAL_USER,
            client: 'DAEMON',
            ip: ip || '-',
            count: 0,
            time: truncate(`${event}${detail ? `: ${detail}` : ''}`.replace(/\s+/g, ' '), 250),
            source: 'daemon',
            event,
            level,
            detail: truncate(detail, 1000),
            machine: SHORT_HASH,
            version: DAEMON_VERSION
        });
        if (!res.ok) log('warn', `Sheet log for ${event} failed (${res.status})`);
    } catch (e) {
        log('warn', `Sheet log for ${event} failed:`, e.message);
    }
}

async function notifySlack(slackUserId, text) {
    try {
        const res = await postToWorker('/notify', { userId: slackUserId, text });
        if (!res.ok) log('warn', `Slack notification failed (${res.status})`);
    } catch (e) {
        log('warn', 'Slack notification failed:', e.message);
    }
}

const recentReports = new Map();

/**
 * Log an event locally, to the sheet, and (optionally) to the editor in Slack.
 * dedupeKey suppresses repeats of the same problem within dedupeMs.
 */
async function report({ event, level = 'error', detail = '', ip = '', slackUserId = null, slackText = null, sheet = true, dedupeKey = null, dedupeMs = 10 * 60_000 }) {
    log(level, `${event}${ip ? ` [${ip}]` : ''}: ${detail}`);
    if (dedupeKey) {
        // Remembered in the state file too, so restarts don't re-send the same alert.
        const persisted = (readState().lastAlerts || {});
        const last = Math.max(recentReports.get(dedupeKey) || 0, persisted[dedupeKey] || 0);
        if (Date.now() - last < dedupeMs) return;
        recentReports.set(dedupeKey, Date.now());
        updateState({ lastAlerts: { ...persisted, [dedupeKey]: Date.now() } });
    }
    const tasks = [];
    if (sheet) tasks.push(logToSheet(event, level, detail, ip));
    if (slackUserId && slackText) tasks.push(notifySlack(slackUserId, slackText));
    await Promise.allSettled(tasks);
}

// ========================================================
// SUPERVISOR: restarts the worker whenever it dies
// ========================================================

function runSupervisor() {
    log('info', `ChopShop daemon v${DAEMON_VERSION} supervisor starting (pid ${process.pid}, machine ${SHORT_HASH})`);

    let child = null;
    let stopping = false;
    let backoffMs = 1000;
    let crashTimes = [];
    let crashLoopAlerted = false;

    const startWorker = () => {
        if (stopping) return;
        const startedAt = Date.now();
        const stderrTail = [];
        let fatalDetail = null;
        let exited = false;

        child = fork(__filename, process.argv.slice(2), {
            env: { ...process.env, CHOPSHOP_DAEMON_ROLE: 'worker' },
            stdio: ['inherit', 'inherit', 'pipe', 'ipc']
        });

        child.stderr.on('data', chunk => {
            process.stderr.write(chunk);
            for (const line of chunk.toString().split(/\r?\n/)) {
                if (!line.trim()) continue;
                stderrTail.push(line);
                if (stderrTail.length > 20) stderrTail.shift();
            }
        });
        child.on('message', m => {
            if (m && m.type === 'fatal') fatalDetail = m.detail;
        });
        child.on('error', err => {
            log('error', 'Daemon process error:', err);
            if (!child.pid && !exited) {
                exited = true;
                onWorkerExit(1, null, startedAt, `failed to start: ${err.message}`, stderrTail);
            }
        });
        child.on('exit', (code, signal) => {
            if (exited) return;
            exited = true;
            onWorkerExit(code, signal, startedAt, fatalDetail, stderrTail);
        });
    };

    const onWorkerExit = async (code, signal, startedAt, fatalDetail, stderrTail) => {
        child = null;
        if (stopping) process.exit(0);

        const now = Date.now();
        if (now - startedAt > 5 * 60_000) {
            backoffMs = 1000;
            crashLoopAlerted = false;
        }
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, 60_000);

        const crashed = code !== 0 || signal;
        try {
            if (crashed) {
                crashTimes = crashTimes.filter(t => now - t < 10 * 60_000);
                crashTimes.push(now);

                const state = readState();
                const inflight = state.inflight;
                const reason = fatalDetail || (signal ? `killed by ${signal}` : `exited with code ${code}`);
                const detail = fatalDetail ? reason : `${reason}${stderrTail.length ? ` | ${stderrTail.slice(-5).join(' | ')}` : ''}`;
                const target = dmTarget((inflight && inflight.slackUserId) || state.lastSlackUserId);
                // The worker is gone: clear its "running" marker so the next start does not report it again.
                updateState({ running: null });

                if (crashTimes.length >= 5) {
                    await report({
                        event: 'DAEMON_CRASH_LOOP',
                        detail: `${crashTimes.length} crashes in 10 min. Last: ${detail}`,
                        ip: inflight && inflight.ip,
                        slackUserId: crashLoopAlerted ? null : target,
                        slackText: '🚨 *ChopShop:* the render helper on your Mac keeps crashing, so renders won\'t work until it\'s fixed. It will keep trying to restart. Please let the ChopShop admin know.'
                    });
                    crashLoopAlerted = true;
                } else {
                    await report({
                        event: 'DAEMON_CRASHED',
                        detail,
                        ip: inflight && inflight.ip,
                        slackUserId: target,
                        slackText: inflight
                            ? `⚠️ *ChopShop:* the render helper on your Mac crashed while working on \`${inflight.ip}\`. It has restarted itself and will retry that render automatically within about 10 minutes. You'll get a message here if it fails again.`
                            : '⚠️ *ChopShop:* the render helper on your Mac crashed and restarted itself automatically. No action needed, but if a render you requested doesn\'t start, please resubmit it.'
                    });
                }
            } else {
                log('warn', 'Daemon process exited unexpectedly (code 0)');
            }
        } catch (e) {
            log('error', 'Supervisor failed to report worker exit:', e);
        }

        log('info', `Restarting daemon in ${Math.round(delay / 1000)}s`);
        setTimeout(startWorker, delay);
    };

    const shutdown = (sig) => {
        if (stopping) return;
        stopping = true;
        log('info', `Supervisor received ${sig}, stopping`);
        if (child) {
            child.kill('SIGTERM');
            setTimeout(() => process.exit(0), 8000).unref();
        } else {
            process.exit(0);
        }
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => shutdown('SIGHUP'));
    // The supervisor must never die on its own.
    process.on('uncaughtException', err => log('error', 'Supervisor error (continuing):', err));
    process.on('unhandledRejection', err => log('error', 'Supervisor rejection (continuing):', err));

    startWorker();
}

// ========================================================
// WORKER: the actual daemon
// ========================================================

class JobError extends Error {
    constructor(code, detail, userReason, { userAction, level = 'error', userNotified = false } = {}) {
        super(detail);
        this.code = code;
        this.detail = detail;
        this.userReason = userReason;
        this.userAction = userAction;
        this.level = level;
        this.userNotified = userNotified;
    }
}

function verifySignature(payload, signatureHex, secret) {
    if (!signatureHex || typeof signatureHex !== 'string') return false;
    const expectedHex = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
    const sigBuf = Buffer.from(signatureHex, 'hex');
    const expBuf = Buffer.from(expectedHex, 'hex');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
}

// The engine currently running, so a crash or shutdown can stop it (and the
// After Effects work it started) instead of leaving it orphaned.
let currentEngine = null;
// Set when the worker is crashing or shutting down: an interrupted job is then
// left unacknowledged so Pub/Sub redelivers it to the restarted daemon.
let workerStopping = false;

function killEngineTree(child, sig) {
    if (!child) return;
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* already gone */ } }
}

function stopCurrentEngine() {
    workerStopping = true;
    if (currentEngine) {
        log('warn', 'Stopping the running render engine');
        killEngineTree(currentEngine, 'SIGTERM');
    }
}

function runEngine(enginePath, payload) {
    return new Promise((resolve) => {
        let output = '';
        const tail = [];
        let timedOut = false;
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (currentEngine === child) currentEngine = null;
            resolve({ ...result, timedOut, output, tail: tail.join(' | ') });
        };

        // detached: the engine gets its own process group, so a timeout can kill
        // it together with anything it started (osascript / aerender).
        const child = spawn(process.execPath, [enginePath], {
            env: {
                ...process.env,
                WORKER_URL,
                CHOPSHOP_ROOT,
                CHOPSHOP_PAYLOAD: JSON.stringify(payload)
            },
            cwd: CHOPSHOP_ROOT,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        currentEngine = child;

        const onData = (isErr) => (chunk) => {
            const text = chunk.toString();
            output += text;
            if (output.length > 200_000) output = output.slice(-100_000);
            for (const line of text.split(/\r?\n/)) {
                if (!line.trim()) continue;
                log(isErr ? 'warn' : 'info', `[engine] ${line}`);
                tail.push(truncate(line, 300));
                if (tail.length > 6) tail.shift();
            }
        };
        child.stdout.on('data', onData(false));
        child.stderr.on('data', onData(true));

        const killTree = (sig) => killEngineTree(child, sig);
        const timer = setTimeout(() => {
            timedOut = true;
            log('warn', `Engine exceeded ${JOB_TIMEOUT_MS / 60_000} min, stopping it`);
            killTree('SIGTERM');
            setTimeout(() => killTree('SIGKILL'), 10_000).unref();
        }, JOB_TIMEOUT_MS);

        child.on('error', err => {
            tail.push(err.message);
            finish({ code: -1, signal: null });
        });
        child.on('close', (code, signal) => finish({ code, signal }));
    });
}

async function runWorker() {
    const supervised = typeof process.send === 'function';

    // ---- crash handling -------------------------------------------------
    let fatalInProgress = false;
    const fatal = async (err, kind) => {
        if (fatalInProgress) return;
        fatalInProgress = true;
        const detail = truncate(`${kind}: ${err && (err.stack || err.message) || err}`, 1500);
        log('error', `Fatal ${detail}`);
        stopCurrentEngine();
        if (supervised) {
            // The supervisor reports it (with the editor's Slack ID) and restarts us.
            try { process.send({ type: 'fatal', detail }); } catch { /* parent gone */ }
            setTimeout(() => process.exit(1), 200);
            return;
        }
        const state = readState();
        await report({
            event: 'DAEMON_CRASHED',
            detail,
            ip: state.inflight && state.inflight.ip,
            slackUserId: dmTarget((state.inflight && state.inflight.slackUserId) || state.lastSlackUserId),
            slackText: '🚨 *ChopShop:* the render helper on your Mac crashed and is not running, so renders won\'t start. Please restart it, or let the ChopShop admin know.'
        }).catch(() => {});
        updateState({ running: null });
        process.exit(1);
    };
    process.on('uncaughtException', err => fatal(err, 'uncaughtException'));
    process.on('unhandledRejection', err => {
        if (supervised) return fatal(err, 'unhandledRejection');
        // Without a supervisor nothing would restart us, so log it and keep going.
        report({ event: 'DAEMON_ERROR', detail: truncate(`unhandledRejection: ${err && (err.stack || err.message) || err}`, 1500) });
    });

    // ---- dependencies -----------------------------------------------------
    let PubSub, SecretManagerServiceClient;
    try {
        ({ PubSub } = require('@google-cloud/pubsub'));
        ({ SecretManagerServiceClient } = require('@google-cloud/secret-manager'));
    } catch (e) {
        await fatal(new Error(`Missing Node dependency (${e.message}). Run: npm install @google-cloud/pubsub @google-cloud/secret-manager`), 'startup');
        return;
    }

    // ---- previous run -----------------------------------------------------
    const prev = readState();
    const lastEditor = dmTarget(prev.lastSlackUserId);
    if (prev.running && prev.running.pid !== process.pid && !isProcessAlive(prev.running.pid)) {
        // The last daemon died without shutting down cleanly and nobody reported it
        // (e.g. killed, force-quit, power loss, or running without the supervisor).
        await report({
            event: 'DAEMON_UNCLEAN_RESTART',
            level: 'warn',
            detail: `Previous daemon (pid ${prev.running.pid}, started ${prev.running.startedAt}) stopped without shutting down cleanly`,
            slackUserId: lastEditor,
            slackText: '⚠️ *ChopShop:* the render helper on your Mac had stopped unexpectedly and has now restarted. If you requested a render while it was down and it never started, please resubmit it.'
        });
    }
    const interrupted = {};
    for (const [id, entry] of Object.entries(prev.interrupted || {})) {
        if (entry && Date.now() - entry.at < 24 * 60 * 60_000) interrupted[id] = entry;
    }
    if (prev.inflight && prev.inflight.id) {
        const before = interrupted[prev.inflight.id];
        interrupted[prev.inflight.id] = { count: ((before && before.count) || 0) + 1, at: Date.now(), ip: prev.inflight.ip };
    }
    updateState({
        running: { pid: process.pid, startedAt: new Date().toISOString(), version: DAEMON_VERSION },
        inflight: null,
        interrupted
    });

    const pubsub = new PubSub({ projectId: GCP_PROJECT_ID });
    const secretClient = new SecretManagerServiceClient({ projectId: GCP_PROJECT_ID });

    async function getSigningSecret() {
        const secretPath = `projects/${GCP_PROJECT_ID}/secrets/ENGINE_SIGNING_SECRET/versions/latest`;
        const [version] = await secretClient.accessSecretVersion({ name: secretPath });
        return version.payload.data.toString('utf8').trim();
    }

    if (!fs.existsSync(KEY_FILENAME)) {
        await report({
            event: 'KEY_FILE_MISSING',
            detail: `Service account key not found at ${KEY_FILENAME}`,
            slackUserId: lastEditor,
            slackText: '🚨 *ChopShop:* the render helper on your Mac is missing its access key, so it can\'t receive renders. Please let the ChopShop admin know.',
            dedupeKey: 'KEY_FILE_MISSING', dedupeMs: 6 * 60 * 60_000
        });
    }

    await report({
        event: 'DAEMON_STARTED',
        level: 'info',
        detail: `v${DAEMON_VERSION}, node ${process.version}, ${supervised ? 'supervised' : 'unsupervised'}, project ${GCP_PROJECT_ID}`
    });

    async function fetchVerifiedEngine() {
        const url = `${WORKER_URL}/?hash=${MACHINE_HASH}&user=${encodeURIComponent(LOCAL_USER)}`;
        let res;
        try {
            res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        } catch (e) {
            throw new JobError('ENGINE_FETCH_NETWORK', `Engine fetch failed: ${e.message}`,
                'your Mac couldn\'t reach the ChopShop server.',
                { userAction: 'Check your internet/VPN connection, then resubmit.' });
        }
        if (!res.ok) {
            const body = truncate(await res.text().catch(() => ''), 200);
            if (res.status === 403) {
                throw new JobError('MACHINE_NOT_AUTHORIZED', `Engine fetch 403: ${body}`,
                    `this Mac (machine ID \`${SHORT_HASH}\`) isn't set to ACTIVE in the ChopShop allowlist.`,
                    { userAction: 'Ask the ChopShop admin to activate it.' });
            }
            throw new JobError('ENGINE_FETCH_FAILED', `Engine fetch ${res.status}: ${body}`,
                `the ChopShop server returned an error (${res.status}).`);
        }
        const engineCode = await res.text();
        const signature = res.headers.get('X-Engine-Signature');
        let signingSecret;
        try {
            signingSecret = await getSigningSecret();
        } catch (e) {
            throw new JobError('SIGNING_SECRET_FAILED', `Secret Manager: ${e.message}`,
                'your Mac couldn\'t verify the render engine (a credentials problem).',
                { userAction: 'Please let the ChopShop admin know.' });
        }
        if (!verifySignature(engineCode, signature, signingSecret)) {
            throw new JobError('ENGINE_SIGNATURE_INVALID', 'Engine payload HMAC-SHA256 signature verification failed',
                'the render engine failed its security check, so it wasn\'t run.',
                { userAction: 'Please let the ChopShop admin know.' });
        }
        return engineCode;
    }

    function checkBox() {
        const reason = 'the ChopShop_Global folder from Box isn\'t available on your Mac.';
        const userAction = 'Open Box Drive, check you\'re signed in and that ChopShop_Global is set to "Make Available Offline", then resubmit.';
        if (!fs.existsSync(CHOPSHOP_ROOT)) {
            throw new JobError('BOX_NOT_AVAILABLE', `CHOPSHOP_ROOT not found: ${CHOPSHOP_ROOT}`, reason, { userAction });
        }
        if (!fs.existsSync(path.join(CHOPSHOP_ROOT, 'render_layouts'))) {
            throw new JobError('BOX_NOT_AVAILABLE', `render_layouts missing in ${CHOPSHOP_ROOT}`, reason, { userAction });
        }
    }

    async function provision() {
        try {
            const res = await fetch(`${WORKER_URL}/provision?hash=${MACHINE_HASH}`, { signal: AbortSignal.timeout(15_000) });
            if (res.status === 403) {
                await report({
                    event: 'MACHINE_NOT_AUTHORIZED', level: 'warn',
                    detail: `Machine ${SHORT_HASH} is not ACTIVE in the allowlist`,
                    dedupeKey: 'MACHINE_NOT_AUTHORIZED', dedupeMs: 6 * 60 * 60_000
                });
            } else if (!res.ok) {
                const body = truncate(await res.text().catch(() => ''), 200);
                await report({ event: 'PROVISION_FAILED', level: 'warn', detail: `${res.status}: ${body}`, dedupeKey: 'PROVISION_FAILED', dedupeMs: 60 * 60_000 });
            }
            return res.ok;
        } catch (e) {
            await report({ event: 'PROVISION_FAILED', level: 'warn', detail: e.message, dedupeKey: 'PROVISION_FAILED', dedupeMs: 60 * 60_000 });
            return false;
        }
    }

    // ---- Pub/Sub connection management --------------------------------------
    const seenMessageIds = new Set();
    let subscription = null;
    let reconnectTimer = null;
    let shuttingDown = false;
    let busy = false;
    let lastJobEndedAt = 0;
    let connectedAt = 0;
    let failureCount = 0;
    let outageStartedAt = 0;
    let outageAlerted = false;
    let lastStreamError = '';
    let lastTick = Date.now();

    function connect(reason) {
        if (shuttingDown) return;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;

        const sub = pubsub.subscription(SUBSCRIPTION_NAME, {
            flowControl: { maxMessages: 1, allowExcessMessages: false }
        });
        subscription = sub;
        connectedAt = Date.now();

        sub.on('message', (message) => {
            handleMessage(message).catch(err => log('error', 'Unexpected job handler error:', err));
        });
        sub.on('error', (err) => {
            onStreamError(sub, err).catch(e => log('error', 'Stream error handler failed:', e));
        });
        sub.on('close', () => {
            if (sub !== subscription || shuttingDown) return;
            log('warn', 'Pub/Sub stream closed unexpectedly');
            subscription = null;
            if (!outageStartedAt) outageStartedAt = Date.now();
            failureCount++;
            lastStreamError = 'stream closed';
            scheduleReconnect('stream closed', 5000);
        });

        log('info', `Listening on ${SUBSCRIPTION_NAME} for machine ${SHORT_HASH} (${reason})`);
    }

    async function disconnect() {
        const sub = subscription;
        subscription = null;
        if (!sub) return;
        sub.removeAllListeners('message');
        try { await sub.close(); } catch { /* already closed */ }
    }

    function scheduleReconnect(why, delayMs, { provisionFirst = false } = {}) {
        if (shuttingDown || reconnectTimer) return;
        log('info', `Reconnecting in ${Math.round(delayMs / 1000)}s (${why})`);
        reconnectTimer = setTimeout(async () => {
            reconnectTimer = null;
            if (provisionFirst) await provision();
            connect(why);
        }, delayMs);
    }

    async function onStreamError(sub, err) {
        if (sub !== subscription || shuttingDown) return;
        await disconnect();

        if (err && err.code === 5) {
            // NOT_FOUND: the subscription doesn't exist yet. Ask the Worker to create it.
            log('info', `Subscription ${SUBSCRIPTION_NAME} not found yet, asking the server to provision it`);
            scheduleReconnect('waiting for subscription', 10_000, { provisionFirst: true });
            return;
        }

        failureCount++;
        if (!outageStartedAt) outageStartedAt = Date.now();
        lastStreamError = truncate(`${err && err.code !== undefined ? `code ${err.code} ` : ''}${(err && err.message) || err}`, 300);
        await report({
            event: 'STREAM_ERROR', level: 'warn', detail: lastStreamError,
            dedupeKey: `STREAM_ERROR:${err && err.code}`, dedupeMs: 30 * 60_000
        });
        const delay = Math.min(60_000, 2000 * 2 ** Math.min(failureCount - 1, 5));
        scheduleReconnect('stream error', delay);
    }

    // Watchdog: refresh after sleep, refresh periodically, report outages/recoveries.
    setInterval(async () => {
        try {
            const now = Date.now();
            const gap = now - lastTick;
            lastTick = now;
            if (shuttingDown) return;

            if (gap > SLEEP_GAP_MS) {
                log('info', `Clock jumped ${Math.round(gap / 1000)}s (Mac was probably asleep)`);
                if (!busy && subscription) {
                    await disconnect();
                    connect('woke from sleep');
                }
                return;
            }

            if (subscription && !busy && STREAM_REFRESH_MS > 0 &&
                now - connectedAt > STREAM_REFRESH_MS && now - lastJobEndedAt > 60_000) {
                await disconnect();
                connect('scheduled refresh');
                return;
            }

            if (outageStartedAt && subscription && now - connectedAt > 60_000) {
                const downMin = Math.max(1, Math.round((now - outageStartedAt) / 60_000));
                await report({
                    event: 'STREAM_RECOVERED', level: 'info',
                    detail: `Reconnected after ~${downMin} min (${failureCount} failed attempts, last error: ${lastStreamError})`,
                    slackUserId: outageAlerted ? dmTarget(readState().lastSlackUserId) : null,
                    slackText: '✅ *ChopShop:* the render helper on your Mac is connected again. If a render you requested while it was down never started, please resubmit it.'
                });
                outageStartedAt = 0;
                failureCount = 0;
                outageAlerted = false;
                return;
            }

            if (outageStartedAt && !outageAlerted && now - outageStartedAt > OUTAGE_ALERT_MS) {
                outageAlerted = true;
                await report({
                    event: 'STREAM_DOWN',
                    detail: `Not connected for ${Math.round((now - outageStartedAt) / 60_000)} min. Last error: ${lastStreamError}`,
                    slackUserId: dmTarget(readState().lastSlackUserId),
                    slackText: `⚠️ *ChopShop:* the render helper on your Mac can't reach the render queue (${lastStreamError}). It keeps retrying automatically; you'll get a message here when it's back.`
                });
            }
        } catch (e) {
            log('error', 'Watchdog error:', e);
        }
    }, WATCHDOG_INTERVAL_MS);

    // ---- job handling ---------------------------------------------------
    async function handleMessage(message) {
        if (seenMessageIds.has(message.id)) {
            message.ack();
            return;
        }
        seenMessageIds.add(message.id);
        if (seenMessageIds.size > 500) seenMessageIds.delete(seenMessageIds.values().next().value);

        busy = true;
        let ip = 'Untitled';
        let slackUserId = null;
        let enginePath = null;
        let leaveForRetry = false;

        try {
            let job;
            try {
                job = JSON.parse(message.data.toString('utf8'));
            } catch (e) {
                throw new JobError('JOB_PARSE_ERROR', `Could not parse job ${message.id}: ${e.message}`,
                    'the render request couldn\'t be read (it was malformed).');
            }

            const templateKey = job && (job.template || job.category);
            slackUserId = (job && job.slackUserId) || null;
            ip = truncate((job && job.ip) || templateKey || 'Untitled', 60);
            if (slackUserId) updateState({ lastSlackUserId: slackUserId });

            if (!templateKey) {
                throw new JobError('JOB_INVALID', `Job ${message.id} has no template/category`,
                    'the request didn\'t say which template to use.');
            }

            const publishedAt = message.publishTime ? new Date(message.publishTime).getTime() : Date.now();
            const ageMs = Date.now() - publishedAt;
            if (MAX_JOB_AGE_MS > 0 && ageMs > MAX_JOB_AGE_MS) {
                const sentAt = new Date(publishedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
                throw new JobError('JOB_EXPIRED',
                    `Job ${message.id} was ${Math.round(ageMs / 60_000)} min old when received (sent ${new Date(publishedAt).toISOString()}); the daemon was not running or not connected`,
                    `your request from ${sentAt} wasn't picked up in time because the ChopShop helper on your Mac wasn't running or connected.`,
                    { userAction: 'It\'s running again now, so please resubmit if you still need it.', level: 'warn' });
            }

            const interruptedEntry = (readState().interrupted || {})[message.id];
            if (interruptedEntry && interruptedEntry.count >= 2) {
                throw new JobError('JOB_ABANDONED', `Job ${message.id} was interrupted by a daemon crash ${interruptedEntry.count} times; not retrying`,
                    'it crashed the ChopShop helper twice, so it won\'t be retried automatically.',
                    { userAction: 'Please check the template/text and resubmit; if it happens again, let the ChopShop admin know.' });
            }
            if (interruptedEntry) log('info', `Retrying job ${message.id} after an interrupted attempt`);

            updateState({ inflight: { id: message.id, slackUserId, ip, startedAt: new Date().toISOString() } });
            log('info', `Received render job (${message.id}): ${templateKey} / ${ip}`);

            checkBox();
            const engineCode = await fetchVerifiedEngine();

            enginePath = path.join(ENGINE_DIR, `chopshop_${crypto.randomUUID()}.js`);
            fs.writeFileSync(enginePath, engineCode, { encoding: 'utf8', mode: 0o600 });

            const result = await runEngine(enginePath, { ...job, category: templateKey, template: templateKey });
            if (workerStopping) {
                leaveForRetry = true;
                log('warn', `Job ${message.id} interrupted by daemon stop; it will be retried after restart`);
                return;
            }
            if (result.timedOut) {
                throw new JobError('ENGINE_TIMEOUT',
                    `Engine ran longer than ${JOB_TIMEOUT_MS / 60_000} min and was stopped. Last output: ${result.tail}`,
                    `the render took longer than ${JOB_TIMEOUT_MS / 60_000} minutes and was stopped. After Effects may be stuck on a dialog.`,
                    { userAction: 'Check After Effects on your Mac, close any open dialogs, then resubmit.' });
            }
            if (result.code !== 0) {
                throw new JobError('ENGINE_FAILED',
                    `Engine exited with ${result.signal ? `signal ${result.signal}` : `code ${result.code}`}. Last output: ${result.tail}`,
                    'the render engine stopped with an error.',
                    { userNotified: result.output.includes(NOTIFIED_MARKER) });
            }

            message.ack();
            log('info', `Job ${message.id} completed and acknowledged.`);
        } catch (err) {
            const isJobError = err instanceof JobError;
            const event = isJobError ? err.code : 'JOB_FAILED';
            const detail = isJobError ? err.detail : truncate(err && (err.stack || err.message), 1500);
            const reason = isJobError ? err.userReason : 'an unexpected error happened on your Mac.';
            const action = (isJobError && err.userAction) || 'Please try again; if it keeps failing, let the ChopShop admin know.';
            const target = slackUserId || dmTarget(readState().lastSlackUserId);

            if (isJobError && err.userNotified) {
                // chopshop.js already told the editor and logged it to the sheet.
                log('error', `${event} [${ip}]: ${detail}`);
            } else {
                await report({
                    event,
                    level: (isJobError && err.level) || 'error',
                    detail,
                    ip,
                    slackUserId: target,
                    slackText: `❌ *ChopShop:* the render for \`${ip}\` didn't run: ${reason} ${action}`
                });
            }
            message.ack();
        } finally {
            if (enginePath && fs.existsSync(enginePath)) {
                try { fs.unlinkSync(enginePath); } catch { /* ignore */ }
            }
            if (!leaveForRetry) {
                const state = readState();
                const remaining = { ...(state.interrupted || {}) };
                delete remaining[message.id];
                updateState({ inflight: null, interrupted: remaining });
            }
            busy = false;
            lastJobEndedAt = Date.now();
        }
    }

    // ---- shutdown -------------------------------------------------------
    const shutdown = async (sig) => {
        if (shuttingDown) return;
        shuttingDown = true;
        log('info', `Received ${sig}, shutting down`);
        stopCurrentEngine();
        clearTimeout(reconnectTimer);
        await disconnect();
        updateState({ running: null });
        process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => shutdown('SIGHUP'));

    await provision();
    connect('startup');
}

// ========================================================
// ENTRY POINT
// ========================================================

if (ROLE === 'worker') {
    runWorker();
} else if (require.main === module && process.env.CHOPSHOP_NO_SUPERVISOR !== '1') {
    runSupervisor();
} else {
    runWorker();
}
