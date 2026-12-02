// SPDX-License-Identifier: MIT

import GLib from 'gi://GLib';

import {readTextFileAsync} from './io.js';
import {dateKey, matchGlob} from './util.js';

const PROC_NET_DEV = '/proc/net/dev';
const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';
const SMOOTHING = 0.55;

/**
 * Reads /proc/net/dev on an interval, turns the cumulative counters into
 * deltas, attributes them to the network active on each interface, and hands
 * them to the UsageStore.
 */
export class NetworkSampler {
    constructor({
        store,
        settings,
        getNetworks,
        onTick,
        onDayChange,
        readCounters = null,
    }) {
        this._store = store;
        this._settings = settings;
        this._getNetworks = getNetworks ?? (() => new Map());
        this._onTick = onTick ?? (() => {});
        this._onDayChange = onDayChange ?? (() => {});
        this._readCountersFn = readCounters ?? (() => this._readCounters());

        this._timer = 0;
        this._starting = false;
        this._ticking = false;
        this._destroyed = false;
        this._baseline = new Map();
        this._bootId = null;
        this._lastTime = 0;
        this._day = dateKey(new Date());
        this._down = null;
        this._up = null;
    }

    get downSpeed() {
        return this._down ?? 0;
    }

    get upSpeed() {
        return this._up ?? 0;
    }

    async start() {
        if (this._timer || this._starting || this._destroyed)
            return;

        this._starting = true;
        try {
            const bootId = await this._readBootId();
            if (this._destroyed)
                return;

            this._bootId = bootId;
            await this._seedBaseline();
            if (this._destroyed)
                return;

            this._day = dateKey(new Date());
            this._lastTime = GLib.get_monotonic_time();
            this._schedule();

            // Establish a baseline immediately instead of showing a bogus first
            // sample after the first interval.
            await this._tick();
        } finally {
            this._starting = false;
        }
    }

    stop() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
    }

    restart() {
        this.stop();
        this.start();
    }

    destroy() {
        this._destroyed = true;
        this.stop();
    }

    _schedule() {
        const interval = Math.min(10, Math.max(1, this._settings.get_uint('sample-interval') || 1));
        this._timer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            interval,
            () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            });
    }

    async _readBootId() {
        try {
            const contents = await readTextFileAsync(BOOT_ID_FILE);
            if (contents !== null)
                return contents.trim();
        } catch {
            // fall through
        }
        return 'unknown';
    }

    /**
     * On a new boot the kernel counters start again from zero, so stored
     * values must not be used. Within the same boot they are reused to avoid
     * double counting traffic when the extension is restarted.
     */
    async _seedBaseline() {
        const raw = await this._readCountersFn();
        const sameBoot = this._store.data.bootId === this._bootId;
        const saved = sameBoot ? this._store.data.counters : {};

        this._baseline.clear();

        const present = new Set(raw.keys());
        for (const iface of Object.keys(this._store.data.counters)) {
            if (!present.has(iface))
                delete this._store.data.counters[iface];
        }

        for (const [iface, current] of raw) {
            const previous = saved[iface];
            if (previous &&
                Number.isFinite(previous.rx) && Number.isFinite(previous.tx) &&
                current.rx >= previous.rx && current.tx >= previous.tx) {
                this._baseline.set(iface, {rx: previous.rx, tx: previous.tx});
            } else {
                this._baseline.set(iface, {rx: current.rx, tx: current.tx});
            }
        }

        if (!sameBoot)
            this._store.data.counters = {};
        this._store.setBootId(this._bootId);
    }

    async _tick() {
        if (this._ticking || this._destroyed)
            return;
        this._ticking = true;
        try {
            const now = new Date();
            const today = dateKey(now);
            const raw = await this._readCountersFn();
            if (this._destroyed)
                return;
            const monotonic = GLib.get_monotonic_time();
            const elapsed = this._lastTime
                ? Math.max(0.05, (monotonic - this._lastTime) / 1e6)
                : 1;
            this._lastTime = monotonic;

            const networks = this._getNetworks();
            let down = 0;
            let up = 0;

            for (const [iface, current] of raw) {
                if (this._isExcluded(iface))
                    continue;

                let previous = this._baseline.get(iface);
                if (!previous) {
                    previous = {rx: current.rx, tx: current.tx};
                    this._baseline.set(iface, previous);
                }

                let rx = 0;
                let tx = 0;
                if (current.rx >= previous.rx && current.tx >= previous.tx) {
                    rx = current.rx - previous.rx;
                    tx = current.tx - previous.tx;
                }

                this._baseline.set(iface, {rx: current.rx, tx: current.tx});
                this._store.setCounter(iface, current.rx, current.tx);

                if (rx || tx) {
                    const network = networks.get(iface);
                    const key = network?.key ?? `iface:${iface}`;
                    this._store.addUsage(today, iface, key, rx, tx);
                    down += rx;
                    up += tx;
                }
            }

            for (const iface of [...this._baseline.keys()]) {
                if (!raw.has(iface))
                    this._baseline.delete(iface);
            }

            const instantDown = down / elapsed;
            const instantUp = up / elapsed;
            this._down = this._down === null
                ? instantDown
                : this._down * SMOOTHING + instantDown * (1 - SMOOTHING);
            this._up = this._up === null
                ? instantUp
                : this._up * SMOOTHING + instantUp * (1 - SMOOTHING);

            if (today !== this._day) {
                const previousDay = this._day;
                this._day = today;
                this._onDayChange(previousDay, today);
            }

            this._onTick(this._down, this._up, {now, down, up, elapsed});
        } catch (error) {
            console.warn(`NetMeter: sampling failed: ${error.message}`);
        } finally {
            this._ticking = false;
        }
    }

    _isExcluded(iface) {
        if (iface === 'lo')
            return true;
        for (const pattern of this._settings.get_strv('exclude-interfaces')) {
            if (matchGlob(iface, pattern))
                return true;
        }
        return false;
    }

    async _readCounters() {
        const counters = new Map();
        try {
            const contents = await readTextFileAsync(PROC_NET_DEV);
            if (contents === null)
                return counters;

            const lines = contents.split('\n');
            for (const line of lines.slice(2)) {
                const colon = line.indexOf(':');
                if (colon <= 0)
                    continue;

                const iface = line.slice(0, colon).trim();
                const fields = line.slice(colon + 1).trim().split(/\s+/);
                if (fields.length < 16)
                    continue;

                const rx = Number(fields[0]);
                const tx = Number(fields[8]);
                if (iface && Number.isFinite(rx) && Number.isFinite(tx))
                    counters.set(iface, {rx, tx});
            }
        } catch (error) {
            console.warn(`NetMeter: could not read ${PROC_NET_DEV}: ${error.message}`);
        }
        return counters;
    }
}
