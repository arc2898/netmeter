// SPDX-License-Identifier: MIT

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {addDays, billingCycle, dateKey} from './util.js';
import {readTextFileAsync} from './io.js';

const STORE_VERSION = 1;
const DEFAULT_SAVE_DELAY = 30;

function emptyReminders() {
    return {
        cycleKey: null,
        thresholds: [],
        capSignature: null,
        lastDaily: null,
        lastWeekly: null,
        metered: {},
    };
}

function emptyData() {
    return {
        version: STORE_VERSION,
        created: Date.now(),
        days: {},
        lifetime: {rx: 0, tx: 0},
        counters: {},
        bootId: null,
        reminders: emptyReminders(),
    };
}

function validTotals(value) {
    if (!value || typeof value !== 'object')
        return null;
    return {
        rx: Math.max(0, Number(value.rx) || 0),
        tx: Math.max(0, Number(value.tx) || 0),
    };
}

function validBreakdown(value) {
    const result = {};
    if (!value || typeof value !== 'object')
        return result;
    for (const [key, item] of Object.entries(value)) {
        if (!key || key === '__proto__')
            continue;
        const totals = validTotals(item);
        if (totals)
            result[key] = totals;
    }
    return result;
}

function validDay(value) {
    if (!value || typeof value !== 'object')
        return null;
    return {
        rx: Math.max(0, Number(value.rx) || 0),
        tx: Math.max(0, Number(value.tx) || 0),
        ifaces: validBreakdown(value.ifaces),
        networks: validBreakdown(value.networks),
        apps: validBreakdown(value.apps),
    };
}

export function getDataPath() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'netmeter', 'stats.json']);
}

export function getDataDir() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'netmeter']);
}

/**
 * Persistent usage history. Records are kept per local calendar day and per
 * interface / network so daily, weekly, monthly and per-provider totals can be
 * derived without keeping a second copy of the data.
 */
export class UsageStore {
    constructor({path = getDataPath(), retentionDays = 400, saveDelay = DEFAULT_SAVE_DELAY} = {}) {
        this.path = path;
        this.retentionDays = retentionDays;
        this.saveDelay = saveDelay;
        this.data = emptyData();
        this._loaded = false;
        this._dirty = false;
        this._saveId = 0;
        this._lastDay = null;
    }

    async load() {
        this.data = emptyData();
        this._loaded = true;

        let contents;
        try {
            contents = await readTextFileAsync(this.path);
        } catch (error) {
            console.warn(`NetMeter: could not read stats file: ${error.message}`);
            this._lastDay = dateKey(new Date());
            return false;
        }

        if (contents === null) {
            this._lastDay = dateKey(new Date());
            return false;
        }

        try {
            const parsed = JSON.parse(contents);
            if (!parsed || typeof parsed !== 'object' || !parsed.days)
                throw new Error('invalid stats file');

            const days = {};
            for (const [key, value] of Object.entries(parsed.days)) {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(key))
                    continue;
                const day = validDay(value);
                if (day)
                    days[key] = day;
            }

            const data = emptyData();
            data.created = Number(parsed.created) || Date.now();
            data.days = days;
            data.lifetime = {
                rx: Math.max(0, Number(parsed.lifetime?.rx) || 0),
                tx: Math.max(0, Number(parsed.lifetime?.tx) || 0),
            };
            data.counters = parsed.counters && typeof parsed.counters === 'object'
                ? parsed.counters
                : {};
            data.bootId = typeof parsed.bootId === 'string' ? parsed.bootId : null;

            const reminders = parsed.reminders && typeof parsed.reminders === 'object'
                ? parsed.reminders
                : {};
            data.reminders = {
                ...emptyReminders(),
                ...reminders,
                thresholds: Array.isArray(reminders.thresholds)
                    ? reminders.thresholds.filter(value => Number.isFinite(value))
                    : [],
                metered: reminders.metered && typeof reminders.metered === 'object'
                    ? reminders.metered
                    : {},
            };

            this.data = data;
            this._lastDay = dateKey(new Date());
            this.prune(this.retentionDays);
            return true;
        } catch (error) {
            console.warn(`NetMeter: ignoring damaged stats file: ${error.message}`);
            this._backupDamagedFile();
            this._lastDay = dateKey(new Date());
            return false;
        }
    }

    _backupDamagedFile() {
        try {
            const backup = `${this.path}.corrupt-${Date.now()}`;
            GLib.rename(this.path, backup);
        } catch {
            // Nothing else to do; a fresh file will replace it when we save.
        }
    }

    _ensureDirectory() {
        const dir = GLib.path_get_dirname(this.path);
        if (!GLib.file_test(dir, GLib.FileTest.IS_DIR))
            GLib.mkdir_with_parents(dir, 0o755);
    }

    addUsage(day, iface, networkKey, rx, tx) {
        rx = Math.max(0, Math.round(Number(rx) || 0));
        tx = Math.max(0, Math.round(Number(tx) || 0));
        if (!rx && !tx)
            return;

        if (this._lastDay !== day) {
            this._lastDay = day;
            this.prune(this.retentionDays);
        }

        let record = this.data.days[day];
        if (!record) {
            record = {rx: 0, tx: 0, ifaces: {}, networks: {}, apps: {}};
            this.data.days[day] = record;
        }

        record.rx += rx;
        record.tx += tx;

        if (iface && iface !== '__proto__') {
            let item = record.ifaces[iface];
            if (!item)
                item = record.ifaces[iface] = {rx: 0, tx: 0};
            item.rx += rx;
            item.tx += tx;
        }

        if (networkKey && networkKey !== '__proto__') {
            let item = record.networks[networkKey];
            if (!item)
                item = record.networks[networkKey] = {rx: 0, tx: 0};
            item.rx += rx;
            item.tx += tx;
        }

        this.data.lifetime.rx += rx;
        this.data.lifetime.tx += tx;
        this._dirty = true;
        this.queueSave();
    }

    /**
     * Record per-application traffic. App usage is a subset of the totals
     * recorded by addUsage(), so it must not touch the lifetime counters.
     */
    addAppUsage(day, appKey, rx, tx) {
        rx = Math.max(0, Math.round(Number(rx) || 0));
        tx = Math.max(0, Math.round(Number(tx) || 0));
        if ((!rx && !tx) || !appKey || appKey === '__proto__')
            return;

        if (this._lastDay !== day) {
            this._lastDay = day;
            this.prune(this.retentionDays);
        }

        let record = this.data.days[day];
        if (!record) {
            record = {rx: 0, tx: 0, ifaces: {}, networks: {}, apps: {}};
            this.data.days[day] = record;
        }
        if (!record.apps)
            record.apps = {};

        let item = record.apps[appKey];
        if (!item)
            item = record.apps[appKey] = {rx: 0, tx: 0};
        item.rx += rx;
        item.tx += tx;

        this._dirty = true;
        this.queueSave();
    }

    /** Totals for an inclusive range of YYYY-MM-DD keys. */
    getRange(startKey, endKey) {
        let rx = 0;
        let tx = 0;
        for (const [key, day] of Object.entries(this.data.days)) {
            if (key < startKey || key > endKey)
                continue;
            rx += day.rx;
            tx += day.tx;
        }
        return {rx, tx, total: rx + tx};
    }

    /** Range totals split by interface and network. */
    getBreakdown(startKey, endKey) {
        const result = {
            rx: 0,
            tx: 0,
            total: 0,
            ifaces: new Map(),
            networks: new Map(),
            apps: new Map(),
        };

        const add = (map, key, rx, tx) => {
            let item = map.get(key);
            if (!item) {
                item = {rx: 0, tx: 0, total: 0};
                map.set(key, item);
            }
            item.rx += rx;
            item.tx += tx;
            item.total += rx + tx;
        };

        for (const [key, day] of Object.entries(this.data.days)) {
            if (key < startKey || key > endKey)
                continue;
            result.rx += day.rx;
            result.tx += day.tx;

            for (const [iface, item] of Object.entries(day.ifaces))
                add(result.ifaces, iface, item.rx, item.tx);

            for (const [network, item] of Object.entries(day.networks))
                add(result.networks, network, item.rx, item.tx);

            for (const [app, item] of Object.entries(day.apps ?? {}))
                add(result.apps, app, item.rx, item.tx);
        }

        result.total = result.rx + result.tx;
        return result;
    }

    getToday(now = new Date()) {
        const key = dateKey(now);
        return this.getRange(key, key);
    }

    getWeek(now = new Date()) {
        const end = dateKey(now);
        const start = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7), 12));
        return this.getRange(start, end);
    }

    getMonth(now = new Date()) {
        const start = dateKey(new Date(now.getFullYear(), now.getMonth(), 1, 12));
        return this.getRange(start, dateKey(now));
    }

    getCycle(now = new Date(), billingDay = 1) {
        const cycle = billingCycle(now, billingDay);
        return {
            ...this.getRange(cycle.startKey, dateKey(now)),
            cycle,
        };
    }

    getLifetime() {
        const {rx, tx} = this.data.lifetime;
        return {rx, tx, total: rx + tx};
    }

    /**
     * Return per-day totals for the last `days` days ending at `endDate`,
     * oldest first. Missing days are included as zeros.
     */
    getDailySeries(endDate = new Date(), days = 14) {
        const count = Math.max(1, Math.min(366, Math.trunc(Number(days) || 14)));
        const series = [];
        for (let offset = count - 1; offset >= 0; offset--) {
            const date = addDays(endDate, -offset);
            const key = dateKey(date);
            const day = this.data.days[key];
            series.push({
                key,
                date,
                rx: day?.rx ?? 0,
                tx: day?.tx ?? 0,
                total: (day?.rx ?? 0) + (day?.tx ?? 0),
            });
        }
        return series;
    }

    getRecordedDays() {
        return Object.keys(this.data.days).length;
    }

    get reminders() {
        if (!this.data.reminders)
            this.data.reminders = emptyReminders();
        return this.data.reminders;
    }

    setCounter(iface, rx, tx) {
        if (!iface || iface === '__proto__')
            return;
        const previous = this.data.counters[iface];
        if (previous && previous.rx === rx && previous.tx === tx)
            return;
        this.data.counters[iface] = {rx, tx};
        this._dirty = true;
        this.queueSave();
    }

    setBootId(bootId) {
        this.data.bootId = bootId;
        this._dirty = true;
        this.queueSave();
    }

    prune(days = this.retentionDays) {
        const cutoff = dateKey(addDays(new Date(), -days));
        let changed = false;

        for (const key of Object.keys(this.data.days)) {
            if (key < cutoff) {
                delete this.data.days[key];
                changed = true;
            }
        }

        const meteredCutoff = dateKey(addDays(new Date(), -7));
        for (const key of Object.keys(this.reminders.metered)) {
            if (key.slice(0, 10) < meteredCutoff) {
                delete this.reminders.metered[key];
                changed = true;
            }
        }

        if (changed) {
            this._dirty = true;
            this.queueSave();
        }
        return changed;
    }

    reset() {
        const counters = this.data.counters;
        const bootId = this.data.bootId;

        this.data = emptyData();
        this.data.counters = counters;
        this.data.bootId = bootId;
        this._dirty = true;

        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
        this.saveNow();
    }

    queueSave() {
        if (!this._loaded || this._saveId)
            return;
        this._saveId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            this.saveDelay,
            () => {
                this._saveId = 0;
                this.saveNow();
                return GLib.SOURCE_REMOVE;
            });
    }

    saveNow() {
        if (!this._loaded)
            return false;

        try {
            this._ensureDirectory();
            const file = Gio.File.new_for_path(this.path);
            file.replace_contents(
                JSON.stringify(this.data),
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null);
            this._dirty = false;
            return true;
        } catch (error) {
            this._dirty = true;
            console.warn(`NetMeter: could not save usage data: ${error.message}`);
            return false;
        }
    }

    flush() {
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
        if (this._dirty)
            this.saveNow();
    }

    destroy() {
        this.flush();
        this._loaded = false;
    }
}
