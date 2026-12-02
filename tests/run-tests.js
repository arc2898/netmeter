// SPDX-License-Identifier: MIT

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {formatBytes, formatPercent, formatRate, formatRateShort} from '../lib/format.js';
import {describeAppKey, parseSsOutput} from '../lib/apps.js';
import {NetworkMonitor, describeNetworkKey, networkKeyType} from '../lib/network.js';
import {ReminderManager} from '../lib/reminders.js';
import {NetworkSampler} from '../lib/sampler.js';
import {UsageStore} from '../lib/store.js';
import {
    addDays,
    billingCycle,
    dateKey,
    dateFromKey,
    formatDays,
    startOfWeek,
    weekKey,
} from '../lib/util.js';

let failures = 0;
let tests = 0;

function assert(condition, message) {
    tests++;
    if (condition) {
        print(`ok ${tests} - ${message}`);
    } else {
        failures++;
        print(`not ok ${tests} - ${message}`);
    }
}

function equal(actual, expected, message) {
    assert(Object.is(actual, expected), `${message} (got ${actual}, expected ${expected})`);
}

class MockSettings {
    constructor(values) {
        this.values = values;
    }

    _get(key) {
        return this.values[key];
    }

    get_uint(key) {
        return Number(this._get(key));
    }

    get_int64(key) {
        return Number(this._get(key));
    }

    get_boolean(key) {
        return Boolean(this._get(key));
    }

    get_string(key) {
        return String(this._get(key));
    }

    get_strv(key) {
        const value = this._get(key);
        return Array.isArray(value) ? value : [];
    }
}

function tempStore(name) {
    const dir = GLib.build_filenamev([
        GLib.get_tmp_dir(),
        `netmeter-test-${GLib.get_monotonic_time()}-${name}`,
    ]);
    GLib.mkdir_with_parents(dir, 0o700);
    return new UsageStore({
        path: GLib.build_filenamev([dir, 'stats.json']),
        saveDelay: 3600,
    });
}

// ---------------------------------------------------------------------------
// Formatting

equal(formatBytes(0), '0 B', 'zero bytes');
equal(formatBytes(999), '999 B', 'bytes below one kilobyte');
equal(formatBytes(1000), '1 KB', 'one kilobyte');
equal(formatBytes(1500), '1.5 KB', 'fractional kilobytes');
equal(formatBytes(1_500_000), '1.5 MB', 'fractional megabytes');
equal(formatBytes(999_999), '1 MB', 'rounds across a unit boundary');
equal(formatBytes(1_500_000, {short: true}), '1.5MB', 'compact bytes');
equal(formatRate(1_500_000), '1.5 MB/s', 'full rate');
equal(formatRateShort(1_500_000), '1.5MB', 'compact rate');
equal(formatPercent(79.6), '80%', 'percent rounding');
equal(formatDays(1), '1 day', 'singular day count');
equal(formatDays(12), '12 days', 'plural day count');

// ---------------------------------------------------------------------------
// Dates and billing cycles

equal(dateKey(new Date(2026, 11, 1)), '2026-12-01', 'date key formatting');
equal(dateKey(dateFromKey('2026-02-09')), '2026-02-09', 'date key round trip');
equal(dateKey(startOfWeek(new Date(2026, 11, 6))), '2026-11-30', 'week starts on Monday');
equal(weekKey(new Date(2026, 11, 6)), '2026-11-30', 'week key');

let cycle = billingCycle(new Date(2026, 11, 10), 15);
equal(cycle.startKey, '2026-11-15', 'billing cycle starts last month');
equal(cycle.nextStartKey, '2026-12-15', 'billing cycle next start');
equal(cycle.daysLeft, 5, 'billing cycle days left');

cycle = billingCycle(new Date(2026, 11, 20), 15);
equal(cycle.startKey, '2026-12-15', 'billing cycle starts this month');
equal(cycle.nextStartKey, '2027-01-15', 'billing cycle crosses year');

cycle = billingCycle(new Date(2026, 1, 1), 31);
equal(cycle.startKey, '2026-01-28', 'billing day clamps to 28');

// ---------------------------------------------------------------------------
// Usage store

const store = tempStore('store');
equal(await store.load(), false, 'fresh store has no file');

store.addUsage('2026-12-01', 'wlan0', 'wifi:Home', 1000, 200);
store.addUsage('2026-12-01', 'eth0', 'ethernet:Office', 500, 100);
store.addUsage('2026-12-02', 'wlan0', 'wifi:Home', 300, 50);

let range = store.getRange('2026-12-01', '2026-12-02');
equal(range.rx, 1800, 'range download total');
equal(range.tx, 350, 'range upload total');
equal(range.total, 2150, 'range combined total');

const breakdown = store.getBreakdown('2026-12-01', '2026-12-01');
equal(breakdown.ifaces.get('wlan0').total, 1200, 'interface breakdown');
equal(breakdown.networks.get('wifi:Home').total, 1200, 'network breakdown');

const series = store.getDailySeries(new Date(2026, 11, 2), 3);
equal(series.length, 3, 'daily series length');
equal(series[0].key, '2026-11-30', 'daily series starts at requested day');
equal(series[0].total, 0, 'daily series fills missing days with zero');
equal(series[1].rx, 1500, 'daily series download total');
equal(series[2].total, 350, 'daily series upload plus download');
equal(store.getDailySeries(new Date(2026, 11, 2), 9999).length, 366,
    'daily series clamps to one year');

store.addAppUsage('2026-12-01', 'app:brave-origin.desktop', 900, 100);
store.addAppUsage('2026-12-01', 'app:brave-origin.desktop', 100, 100);
store.addAppUsage('2026-12-01', 'proc:curl', 10, 20);
store.addAppUsage('2026-12-01', '__proto__', 5000, 5000);
store.addAppUsage('2026-12-01', 'app:empty.desktop', 0, 0);

const appBreakdown = store.getBreakdown('2026-12-01', '2026-12-01');
equal(appBreakdown.apps.get('app:brave-origin.desktop').total, 1200,
    'app usage accumulates per app');
equal(appBreakdown.apps.get('proc:curl').rx, 10, 'app usage tracks download');
equal(appBreakdown.apps.has('__proto__'), false, 'app usage rejects __proto__');
equal(appBreakdown.apps.has('app:empty.desktop'), false,
    'app usage ignores zero deltas');
equal(appBreakdown.rx, 1500, 'app usage does not change range totals');

equal(store.getLifetime().total, 2150, 'lifetime total');
equal(store.getRecordedDays(), 2, 'recorded days');

store.setCounter('wlan0', 12345, 6789);
store.setBootId('test-boot');
assert(store.saveNow(), 'store saves to disk');

const loaded = new UsageStore({path: store.path, saveDelay: 3600});
equal(await loaded.load(), true, 'store loads saved file');
equal(loaded.getLifetime().total, 2150, 'lifetime survives reload');
equal(loaded.data.counters.wlan0.rx, 12345, 'counters survive reload');

loaded.reset();
equal(loaded.getLifetime().total, 0, 'reset clears totals');
equal(loaded.getRecordedDays(), 0, 'reset clears days');
equal(loaded.data.counters.wlan0.rx, 12345, 'reset keeps counters');

loaded.addUsage(dateKey(addDays(new Date(), -60)), 'wlan0', 'wifi:Old', 10, 10);
loaded.prune(30);
equal(loaded.getRecordedDays(), 0, 'prune removes old days');

// ---------------------------------------------------------------------------
// Sampler attribution and deltas

const samplerStore = tempStore('sampler');
samplerStore.data.bootId = 'test-boot';
samplerStore.data.counters = {eth0: {rx: 100, tx: 50}};

let counters = new Map([
    ['eth0', {rx: 600, tx: 150}],
    ['lo', {rx: 999, tx: 999}],
]);
const samplerSettings = new MockSettings({
    'sample-interval': 1,
    'exclude-interfaces': ['lo'],
});
const networks = new Map([
    ['eth0', {key: 'ethernet:Test'}],
]);
const samples = [];

const sampler = new NetworkSampler({
    store: samplerStore,
    settings: samplerSettings,
    getNetworks: () => networks,
    readCounters: () => new Map(counters),
    onTick: (down, up) => samples.push({down, up}),
});
sampler._bootId = 'test-boot';
await sampler._seedBaseline();
sampler._lastTime = GLib.get_monotonic_time() - 1_000_000;
sampler._day = dateKey(new Date());
await sampler._tick();

let today = samplerStore.getToday();
equal(today.rx, 500, 'sampler counts download delta');
equal(today.tx, 100, 'sampler counts upload delta');
equal(samplerStore.getBreakdown(dateKey(new Date()), dateKey(new Date()))
    .networks.get('ethernet:Test').total, 600, 'sampler attributes network');
assert(samples.at(-1).down > 0, 'sampler reports positive download speed');

counters = new Map([
    ['eth0', {rx: 900, tx: 200}],
    ['lo', {rx: 1999, tx: 1999}],
]);
sampler._lastTime = GLib.get_monotonic_time() - 1_000_000;
await sampler._tick();
today = samplerStore.getToday();
equal(today.rx, 800, 'sampler accumulates deltas');
equal(today.tx, 150, 'sampler accumulates upload deltas');

// Interface disappearing and reappearing must not add the old cumulative value.
counters = new Map([['lo', {rx: 1, tx: 1}]]);
await sampler._tick();
counters = new Map([['eth0', {rx: 1000, tx: 300}]]);
await sampler._tick();
equal(samplerStore.getToday().rx, 800, 'reappearing interface resets baseline');

// ---------------------------------------------------------------------------
// Reminders

function reminderStoreWithUsage(bytes, day) {
    const s = tempStore(`reminders-${bytes}`);
    s.addUsage(day, 'wlan0', 'wifi:Hotspot', bytes, 0);
    return s;
}

const reminderSettings = new MockSettings({
    'billing-day': 1,
    'cap-enabled': true,
    'cap-direction': 'both',
    'data-cap-bytes': 1000,
    'notify-thresholds': true,
    'warn-threshold': 80,
    'critical-threshold': 95,
    'notify-daily-summary': false,
    'daily-summary-hour': 0,
    'notify-weekly-summary': false,
    'notify-metered': false,
    'metered-warn-mb': 250,
});

const reminderDay = '2026-12-10';
const reminderStore = reminderStoreWithUsage(850, reminderDay);
const notifications = [];
const manager = new ReminderManager({
    settings: reminderSettings,
    store: reminderStore,
    notify: (title, body) => notifications.push({title, body}),
});
const reminderNow = new Date(2026, 11, 10, 12);

manager.check(reminderNow);
equal(notifications.length, 1, 'warn threshold notification');
assert(notifications[0].body.includes('85%'), 'warning includes percentage');

manager.check(reminderNow);
equal(notifications.length, 1, 'threshold notification is not repeated');

reminderStore.addUsage(reminderDay, 'wlan0', 'wifi:Hotspot', 110, 0);
manager.check(reminderNow);
equal(notifications.length, 2, 'critical threshold notification');

reminderStore.addUsage(reminderDay, 'wlan0', 'wifi:Hotspot', 100, 0);
manager.check(reminderNow);
equal(notifications.length, 3, 'cap reached notification');

// A new billing cycle clears the threshold state.
manager.check(new Date(2027, 0, 2, 12));
reminderStore.addUsage('2027-01-02', 'wlan0', 'wifi:Hotspot', 850, 0);
manager.check(new Date(2027, 0, 2, 12));
equal(notifications.length, 4, 'thresholds reset for a new cycle');

// Daily summary.
reminderSettings.values['notify-daily-summary'] = true;
reminderSettings.values['daily-summary-hour'] = 0;
const dailyStore = reminderStoreWithUsage(100, dateKey(new Date()));
const dailyNotifications = [];
const dailyManager = new ReminderManager({
    settings: reminderSettings,
    store: dailyStore,
    notify: (title, body) => dailyNotifications.push({title, body}),
});
dailyManager.check(new Date());
equal(dailyNotifications.length, 1, 'daily summary notification');
dailyManager.check(new Date());
equal(dailyNotifications.length, 1, 'daily summary only once per day');

// Metered warning.
reminderSettings.values['notify-daily-summary'] = false;
reminderSettings.values['notify-metered'] = true;
reminderSettings.values['metered-warn-mb'] = 1;
reminderSettings.values['cap-enabled'] = false;
const meteredStore = tempStore('metered');
const todayKey = dateKey(new Date());
meteredStore.addUsage(todayKey, 'wlan0', 'wifi:Hotspot', 2_000_000, 0);
const meteredNotifications = [];
const meteredManager = new ReminderManager({
    settings: reminderSettings,
    store: meteredStore,
    notify: (title, body) => meteredNotifications.push({title, body}),
});
const meteredNetwork = {key: 'wifi:Hotspot', name: 'Hotspot', metered: true};
meteredManager.check(new Date(), meteredNetwork);
equal(meteredNotifications.length, 1, 'metered network warning');
meteredManager.check(new Date(), meteredNetwork);
equal(meteredNotifications.length, 1, 'metered warning only once per day');

// ---------------------------------------------------------------------------
// Network helpers

equal(describeNetworkKey('wifi:Home'), 'Home', 'describe wifi key');
equal(describeNetworkKey('ethernet:Wired connection 1'), 'Wired connection 1', 'describe ethernet key');
equal(networkKeyType('mobile:Carrier'), 'mobile', 'network key type');

let monitor = null;
try {
    monitor = new NetworkMonitor({
        settings: new MockSettings({'consider-guess-metered': true}),
    });
    assert(monitor.primary === null || typeof monitor.primary.name === 'string',
        'network monitor produces a usable primary network');
} finally {
    monitor?.destroy();
}

// ---------------------------------------------------------------------------
// Per-app traffic parsing

const ssSample = [
    'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'ESTAB 0 0 10.0.0.5:54321 93.184.216.34:443 users:(("brave",pid=4242,fd=7))',
    '\t cubic bytes_sent:1000 bytes_received:5000',
    'ESTAB 0 0 127.0.0.1:5037 127.0.0.1:50770 users:(("adb",pid=26075,fd=4))',
    '\t cubic bytes_sent:8 bytes_received:22',
    'ESTAB 0 0 10.0.0.5:54322 93.184.216.35:443 users:(("curl",pid=99,fd=3))',
    '\t cubic bytes_sent:400 bytes_received:600',
].join('\n');

const sockets = parseSsOutput(ssSample);
equal(sockets.length, 2, 'ss parser ignores loopback sockets');
equal(sockets[0].pid, 4242, 'ss parser reads pid');
equal(sockets[0].process, 'brave', 'ss parser reads process name');
equal(sockets[0].rx, 5000, 'ss parser reads received bytes');
equal(sockets[0].tx, 1000, 'ss parser reads sent bytes');
equal(sockets[1].process, 'curl', 'ss parser handles multiple sockets');
equal(parseSsOutput('').length, 0, 'ss parser handles empty output');

equal(describeAppKey('app:brave-origin.desktop').key,
    'app:brave-origin.desktop', 'app key round-trips');
equal(describeAppKey('proc:some-process').name, 'Some Process',
    'process key is prettified');

// ---------------------------------------------------------------------------

store.destroy();
loaded.destroy();
samplerStore.destroy();
reminderStore.destroy();
dailyStore.destroy();
meteredStore.destroy();

print('');
print(`${tests - failures}/${tests} assertions passed`);

if (failures > 0)
    throw new Error(`${failures} test(s) failed`);
