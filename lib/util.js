// SPDX-License-Identifier: MIT

import GLib from 'gi://GLib';

export const MS_PER_DAY = 86400000;

export function pad2(value) {
    return String(value).padStart(2, '0');
}

/** Local calendar date as YYYY-MM-DD. */
export function dateKey(date = new Date()) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Parse a YYYY-MM-DD key into a local Date at noon (DST-safe for day math). */
export function dateFromKey(key) {
    const [year, month, day] = key.split('-').map(Number);
    return new Date(year, month - 1, day, 12);
}

export function addDays(date, days) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
}

export function startOfWeek(date = new Date()) {
    const noon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
    const mondayOffset = (noon.getDay() + 6) % 7;
    return addDays(noon, -mondayOffset);
}

export function startOfMonth(date = new Date()) {
    return new Date(date.getFullYear(), date.getMonth(), 1, 12);
}

export function weekKey(date = new Date()) {
    return dateKey(startOfWeek(date));
}

/**
 * Compute the billing cycle containing `date`.
 * The day is clamped to 28 so every month has it.
 */
export function billingCycle(date = new Date(), billingDay = 1) {
    const day = Math.min(28, Math.max(1, Math.trunc(billingDay) || 1));
    const today = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);

    let start = new Date(today.getFullYear(), today.getMonth(), day, 12);
    if (today.getDate() < day)
        start = new Date(today.getFullYear(), today.getMonth() - 1, day, 12);

    const next = new Date(start.getFullYear(), start.getMonth() + 1, day, 12);
    const end = addDays(next, -1);
    const daysLeft = Math.max(0, Math.round((next - today) / MS_PER_DAY));

    return {
        key: dateKey(start),
        startKey: dateKey(start),
        endKey: dateKey(end),
        nextStartKey: dateKey(next),
        start,
        end,
        next,
        daysLeft,
    };
}

/** Short local date such as "Dec 12". */
export function formatDate(value) {
    const date = typeof value === 'string' ? dateFromKey(value) : value;
    try {
        return new Intl.DateTimeFormat(undefined, {
            month: 'short',
            day: 'numeric',
        }).format(date);
    } catch {
        return dateKey(date);
    }
}

export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function percent(part, whole) {
    if (!whole || whole <= 0)
        return 0;
    return (part / whole) * 100;
}

const globCache = new Map();

export function globToRegExp(pattern) {
    let regex = globCache.get(pattern);
    if (regex)
        return regex;

    const escaped = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');

    regex = new RegExp(`^${escaped}$`);
    globCache.set(pattern, regex);
    return regex;
}

export function matchGlob(text, pattern) {
    try {
        return globToRegExp(pattern).test(text);
    } catch {
        return text === pattern;
    }
}

/** Human readable day count, e.g. "1 day" / "12 days". */
export function formatDays(days) {
    const value = Math.max(0, Math.round(Number(days) || 0));
    return GLib.dngettext('netmeter', '%d day', '%d days', value)
        .replace('%d', String(value));
}
