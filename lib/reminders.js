// SPDX-License-Identifier: MIT

import GLib from 'gi://GLib';

import {formatBytes, formatPercent} from './format.js';
import {
    dateKey,
    formatDate,
    formatDays,
    percent,
    weekKey,
} from './util.js';

const _ = text => GLib.dgettext('netmeter', text);

/**
 * Decides when to show notifications: data-cap thresholds, a daily summary,
 * a weekly summary and heavy use on a metered network. State is kept in the
 * UsageStore so notifications are not repeated after a restart.
 */
export class ReminderManager {
    constructor({settings, store, notify}) {
        this._settings = settings;
        this._store = store;
        this._notify = notify;
    }

    check(now = new Date(), primary = null) {
        try {
            this._check(now, primary);
        } catch (error) {
            console.warn(`NetMeter: reminder check failed: ${error.message}`);
        }
    }

    _check(now, primary) {
        const state = this._store.reminders;
        const billingDay = this._settings.get_uint('billing-day');
        const cycleData = this._store.getCycle(now, billingDay);
        const cycle = cycleData.cycle;
        let dirty = false;

        if (state.cycleKey !== cycle.key) {
            state.cycleKey = cycle.key;
            state.thresholds = [];
            state.metered = {};
            dirty = true;
        }

        if (this._settings.get_boolean('cap-enabled') &&
            this._settings.get_boolean('notify-thresholds')) {
            const cap = this._settings.get_int64('data-cap-bytes');
            if (cap > 0) {
                const direction = this._settings.get_string('cap-direction');
                const used = direction === 'download'
                    ? cycleData.rx
                    : direction === 'upload'
                        ? cycleData.tx
                        : cycleData.total;
                const percentage = percent(used, cap);

                const warning = this._settings.get_uint('warn-threshold');
                const critical = Math.max(
                    warning,
                    this._settings.get_uint('critical-threshold'));
                const signature = `${cap}|${direction}|${warning}|${critical}`;

                if (state.capSignature !== signature) {
                    state.capSignature = signature;
                    state.thresholds = [];
                    dirty = true;
                }

                const levels = [...new Set([warning, critical, 100])]
                    .sort((a, b) => a - b);

                for (const level of levels) {
                    if (percentage < level || state.thresholds.includes(level))
                        continue;

                    state.thresholds.push(level);
                    dirty = true;

                    const title = level >= 100
                        ? _('Data cap reached')
                        : level >= critical
                            ? _('Data cap almost reached')
                            : _('Data usage warning');

                    this._notify(
                        title,
                        `${formatBytes(used)} ${_('of')} ${formatBytes(cap)} ` +
                        `${_('used')} (${formatPercent(percentage)}). ` +
                        this._resetText(cycle));
                }
            }
        }

        const summaryHour = this._settings.get_uint('daily-summary-hour');

        if (this._settings.get_boolean('notify-daily-summary') &&
            now.getHours() >= summaryHour) {
            const todayKey = dateKey(now);
            if (state.lastDaily !== todayKey) {
                const today = this._store.getToday(now);
                if (today.total > 0) {
                    state.lastDaily = todayKey;
                    dirty = true;

                    const week = this._store.getWeek(now);
                    const month = this._store.getMonth(now);
                    this._notify(
                        _('Daily data usage'),
                        `${_('Today')}: \u2193 ${formatBytes(today.rx)}  ` +
                        `\u2191 ${formatBytes(today.tx)}\n` +
                        `${_('This week')}: ${formatBytes(week.total)}\n` +
                        `${_('This month')}: ${formatBytes(month.total)}`);
                }
            }
        }

        if (this._settings.get_boolean('notify-weekly-summary') &&
            now.getDay() === 1 && now.getHours() >= summaryHour) {
            const key = weekKey(now);
            if (state.lastWeekly !== key) {
                const week = this._store.getWeek(now);
                if (week.total > 0) {
                    state.lastWeekly = key;
                    dirty = true;
                    this._notify(
                        _('Weekly data usage'),
                        `${_('Download')}: ${formatBytes(week.rx)}\n` +
                        `${_('Upload')}: ${formatBytes(week.tx)}\n` +
                        `${_('Total')}: ${formatBytes(week.total)}`);
                }
            }
        }

        if (primary?.metered &&
            this._settings.get_boolean('notify-metered')) {
            const limit = this._settings.get_uint('metered-warn-mb') * 1000 * 1000;
            const todayKey = dateKey(now);
            const breakdown = this._store.getBreakdown(todayKey, todayKey);
            const usage = breakdown.networks.get(primary.key)?.total ?? 0;
            const key = `${todayKey}|${primary.key}`;

            if (limit > 0 && usage >= limit && !state.metered[key]) {
                state.metered[key] = true;
                dirty = true;
                this._notify(
                    _('Metered network warning'),
                    `${primary.name}: ${formatBytes(usage)} ` +
                    `${_('used today on a metered connection.')}`);
            }
        }

        if (dirty)
            this._store.queueSave();
    }

    _resetText(cycle) {
        if (cycle.daysLeft <= 0)
            return _('Resets today.');
        return `${_('Resets in')} ${formatDays(cycle.daysLeft)} ` +
            `(${formatDate(cycle.nextStartKey)}).`;
    }
}
