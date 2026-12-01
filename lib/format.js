// SPDX-License-Identifier: MIT

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

function trimZeros(text) {
    if (!text.includes('.'))
        return text;
    return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/**
 * Format a byte count using decimal units (1 KB = 1000 bytes), matching the
 * way data plans are usually sold.
 */
export function formatBytes(bytes, {decimals = null, short = false} = {}) {
    let value = Number(bytes);
    if (!Number.isFinite(value) || value < 0)
        value = 0;

    let unit = 0;
    // 999.5 rounds up to 1000 at the next display precision, so scale it too.
    while (value >= 999.5 && unit < UNITS.length - 1) {
        value /= 1000;
        unit++;
    }

    let digits = decimals;
    if (digits === null) {
        if (unit === 0)
            digits = 0;
        else if (value < 10)
            digits = 2;
        else if (value < 100)
            digits = 1;
        else
            digits = 0;
    }

    const text = trimZeros(value.toFixed(digits));
    return short ? `${text}${UNITS[unit]}` : `${text} ${UNITS[unit]}`;
}

/** Full rate, e.g. "1.2 MB/s". */
export function formatRate(bytesPerSecond) {
    return `${formatBytes(bytesPerSecond)}/s`;
}

/** Compact rate for the panel, e.g. "1.2M". */
export function formatRateShort(bytesPerSecond) {
    return formatBytes(bytesPerSecond, {short: true});
}

export function formatPercent(value) {
    const rounded = Math.round(Number(value) || 0);
    return `${rounded}%`;
}
