// SPDX-License-Identifier: MIT

import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

import {readLinkAsync, readTextFileAsync} from './io.js';
import {dateKey} from './util.js';

const SS_COMMAND = ['ss', '-tinp'];
const SS_CANDIDATES = [
    '/usr/sbin/ss',
    '/sbin/ss',
    '/usr/bin/ss',
    '/bin/ss',
];
const BASELINE_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE = 8;
const MAX_BASELINES = 4096;

function resolveSsCommand() {
    // GNOME Shell's PATH often omits /usr/sbin, where ss lives on Fedora.
    for (const candidate of SS_CANDIDATES) {
        if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE))
            return candidate;
    }
    return SS_COMMAND[0];
}

const USERS_RE = /users:\(\("([^"]+)",pid=(\d+)/;
const SENT_RE = /bytes_sent:(\d+)/;
const RECEIVED_RE = /bytes_received:(\d+)/;

function hostOf(address) {
    if (!address)
        return '';
    if (address.startsWith('[')) {
        const end = address.indexOf(']');
        return end > 0 ? address.slice(1, end) : address;
    }
    const colon = address.lastIndexOf(':');
    return colon > 0 ? address.slice(0, colon) : address;
}

function isLoopback(address) {
    const host = hostOf(address);
    return host === 'localhost' ||
        host === '::1' ||
        host === '0.0.0.0' ||
        host === '*' ||
        host.startsWith('127.');
}

/**
 * Parse the output of `ss -tinp` into per-socket byte counters.
 * TCP_INFO exposes bytes_sent/bytes_received for established sockets.
 */
export function parseSsOutput(text) {
    const sockets = [];
    let current = null;

    const flush = () => {
        if (!current)
            return;
        if (current.rx > 0 || current.tx > 0)
            sockets.push(current);
        current = null;
    };

    for (const line of String(text ?? '').split('\n')) {
        if (/^[\t ]/.test(line)) {
            if (!current)
                continue;
            const sent = SENT_RE.exec(line);
            const received = RECEIVED_RE.exec(line);
            if (sent)
                current.tx = Math.max(current.tx, Number(sent[1]) || 0);
            if (received)
                current.rx = Math.max(current.rx, Number(received[1]) || 0);
            continue;
        }

        flush();
        const user = USERS_RE.exec(line);
        if (!user)
            continue;

        const columns = line.trim().split(/\s+/);
        const local = columns[3] ?? '';
        const peer = columns[4] ?? '';
        if (isLoopback(local) || isLoopback(peer))
            continue;

        current = {
            pid: Number(user[2]) || 0,
            process: user[1],
            local,
            peer,
            rx: 0,
            tx: 0,
            key: `${user[2]}|${local}|${peer}`,
        };
    }

    flush();
    return sockets;
}

function prettyProcessName(name) {
    return String(name ?? '')
        .replace(/[-_.]+/g, ' ')
        .replace(/\b\w/g, character => character.toUpperCase());
}

function flatpakIdFromCgroup(contents) {
    const match = /app-flatpak-(.+?)-\d+\.scope/.exec(contents);
    return match ? match[1] : null;
}

async function readCgroup(pid) {
    try {
        return await readTextFileAsync(`/proc/${pid}/cgroup`) ?? '';
    } catch {
        // Process may have exited between the ss call and this lookup.
        return '';
    }
}

async function readExecutable(pid) {
    try {
        return await readLinkAsync(`/proc/${pid}/exe`);
    } catch {
        return null;
    }
}

let execMap = null;

function getExecMap() {
    if (execMap)
        return execMap;

    execMap = new Map();
    for (const info of Gio.AppInfo.get_all()) {
        const executable = info.get_executable?.();
        if (!executable)
            continue;
        const base = GLib.path_get_basename(executable);
        if (base && !execMap.has(base))
            execMap.set(base, info);
    }
    return execMap;
}

async function findDesktopApp(pid, processName) {
    const cgroup = await readCgroup(pid);
    const flatpakId = flatpakIdFromCgroup(cgroup);
    if (flatpakId) {
        const app = GioUnix.DesktopAppInfo.new(`${flatpakId}.desktop`);
        if (app)
            return app;
    }

    const executable = await readExecutable(pid);
    const base = executable ? GLib.path_get_basename(executable) : processName;
    const map = getExecMap();
    if (map.has(base))
        return map.get(base);

    // Process names are often truncated or shorter than the desktop
    // executable (for example "brave" vs "brave-origin").
    if (base) {
        for (const [key, info] of map) {
            if (key.startsWith(base) || base.startsWith(key))
                return info;
        }
    }
    return null;
}

/**
 * Resolve a persisted app key back to a display name and icon.
 * Keys are either `app:<desktop-id>` or `proc:<process-name>`.
 */
export function describeAppKey(key) {
    if (key.startsWith('app:')) {
        const desktopId = key.slice(4);
        const app = GioUnix.DesktopAppInfo.new(desktopId);
        if (app) {
            return {
                key,
                name: app.get_name(),
                gicon: app.get_icon(),
                iconName: null,
            };
        }
        return {
            key,
            name: prettyProcessName(desktopId.replace(/\.desktop$/, '')),
            gicon: null,
            iconName: 'application-x-executable',
        };
    }

    return {
        key,
        name: prettyProcessName(key.slice(5)),
        gicon: null,
        iconName: 'application-x-executable',
    };
}

/**
 * Attribute TCP bytes to the owning process by polling `ss -tinp`.
 *
 * The kernel exposes cumulative bytes per socket through TCP_INFO, which ss
 * prints. UDP sockets have no such counters, so QUIC/UDP traffic is not
 * attributed. Only processes owned by the current user are visible.
 */
export class AppMonitor {
    constructor({store, onUpdate, pollInterval = 2}) {
        this._store = store;
        this._onUpdate = onUpdate;
        this._pollInterval = Math.max(2, Math.trunc(pollInterval) || 2);

        this._timerId = 0;
        this._inFlight = false;
        this._destroyed = false;
        this._lastPollTime = 0;
        this._subprocess = null;

        this._baselines = new Map();
        this._pidApps = new Map();
        this._active = [];
        this._apps = new Map();
        this._failedOnce = false;
    }

    start() {
        if (this._timerId || this._destroyed)
            return;
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            this._pollInterval,
            () => {
                this.refresh();
                return GLib.SOURCE_CONTINUE;
            });
        this.refresh();
    }

    destroy() {
        this._destroyed = true;
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        this._subprocess?.force_exit();
        this._subprocess = null;
        this._baselines.clear();
        this._pidApps.clear();
        this._apps.clear();
        this._active = [];
        this._onUpdate = null;
        execMap = null;
    }

    get active() {
        return this._active;
    }

    get apps() {
        return this._apps;
    }

    refresh() {
        if (this._inFlight || this._destroyed)
            return;
        this._inFlight = true;

        let process;
        try {
            process = Gio.Subprocess.new(
                [resolveSsCommand(), ...SS_COMMAND.slice(1)],
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (error) {
            this._inFlight = false;
            this._fail(error);
            return;
        }

        process.communicate_utf8_async(null, null, (proc, result) => {
            if (this._subprocess === proc)
                this._subprocess = null;
            if (this._destroyed) {
                this._inFlight = false;
                return;
            }

            try {
                const [, stdout] = proc.communicate_utf8_finish(result);
                this._process(parseSsOutput(stdout))
                    .catch(error => this._fail(error))
                    .finally(() => {
                        this._inFlight = false;
                    });
            } catch (error) {
                this._inFlight = false;
                this._fail(error);
            }
        });

        this._subprocess = process;
    }

    _fail(error) {
        if (this._destroyed)
            return;
        if (!this._failedOnce) {
            this._failedOnce = true;
            console.warn(`NetMeter: per-app tracking unavailable: ${error.message}`);
        }
    }

    async _appInfo(pid, processName) {
        let info = this._pidApps.get(pid);
        if (info)
            return info;

        const app = await findDesktopApp(pid, processName);
        if (this._destroyed)
            return null;
        if (app) {
            const desktopId = app.get_id?.() ?? null;
            info = {
                key: desktopId ? `app:${desktopId}` : `proc:${processName}`,
                name: app.get_name?.() ?? prettyProcessName(processName),
                gicon: app.get_icon?.() ?? null,
                iconName: null,
            };
        } else {
            info = {
                key: `proc:${processName}`,
                name: prettyProcessName(processName),
                gicon: null,
                iconName: 'application-x-executable',
            };
        }

        this._pidApps.set(pid, info);
        return info;
    }

    async _process(sockets) {
        const now = GLib.get_monotonic_time();
        const elapsed = this._lastPollTime
            ? Math.max(0.2, (now - this._lastPollTime) / 1e6)
            : 1;
        this._lastPollTime = now;

        const day = dateKey(new Date());
        const nowMs = Date.now();
        const perProcess = new Map();

        for (const socket of sockets) {
            const previous = this._baselines.get(socket.key);
            let rxDelta = 0;
            let txDelta = 0;

            if (previous) {
                if (socket.rx >= previous.rx)
                    rxDelta = socket.rx - previous.rx;
                if (socket.tx >= previous.tx)
                    txDelta = socket.tx - previous.tx;
            }

            this._baselines.set(socket.key, {
                rx: socket.rx,
                tx: socket.tx,
                seen: nowMs,
            });

            if (!rxDelta && !txDelta)
                continue;

            const id = `${socket.pid}|${socket.process}`;
            let entry = perProcess.get(id);
            if (!entry) {
                entry = {
                    pid: socket.pid,
                    process: socket.process,
                    rx: 0,
                    tx: 0,
                };
                perProcess.set(id, entry);
            }
            entry.rx += rxDelta;
            entry.tx += txDelta;
        }

        this._pruneBaselines(nowMs);

        const deltas = new Map();
        for (const process of perProcess.values()) {
            const info = await this._appInfo(process.pid, process.process);
            if (!info) {
                if (this._destroyed)
                    return;
                continue;
            }

            let entry = deltas.get(info.key);
            if (!entry) {
                entry = {info, rx: 0, tx: 0};
                deltas.set(info.key, entry);
            }
            entry.rx += process.rx;
            entry.tx += process.tx;
            this._apps.set(info.key, info);
            this._store.addAppUsage(day, info.key, process.rx, process.tx);
        }

        if (this._destroyed)
            return;

        this._active = [];
        for (const [key, entry] of deltas) {
            this._active.push({
                ...entry.info,
                key,
                rxSpeed: entry.rx / elapsed,
                txSpeed: entry.tx / elapsed,
            });
        }

        this._active.sort((a, b) =>
            (b.rxSpeed + b.txSpeed) - (a.rxSpeed + a.txSpeed));
        if (this._active.length > MAX_ACTIVE)
            this._active.length = MAX_ACTIVE;

        this._onUpdate?.(this._active);
    }

    _pruneBaselines(nowMs) {
        if (this._baselines.size <= MAX_BASELINES)
            return;

        for (const [key, value] of this._baselines) {
            if (nowMs - value.seen > BASELINE_TTL_MS)
                this._baselines.delete(key);
        }
    }
}
