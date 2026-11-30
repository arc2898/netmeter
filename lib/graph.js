// SPDX-License-Identifier: MIT

import GObject from 'gi://GObject';
import St from 'gi://St';

const DOWN_COLOR = [0.18, 0.761, 0.494, 1.0];
const UP_COLOR = [0.208, 0.518, 0.894, 1.0];
const MONO_DOWN_COLOR = [0.92, 0.92, 0.92, 1.0];
const MONO_UP_COLOR = [0.6, 0.6, 0.6, 1.0];
const GRID_COLOR = [0.5, 0.5, 0.5, 0.22];
const TRACK_COLOR = [0.5, 0.5, 0.5, 0.1];

/**
 * Small grouped bar chart of recent daily download/upload totals. Drawn with
 * Cairo so it follows the menu width without depending on extra libraries.
 */
export const UsageGraph = GObject.registerClass(
class UsageGraph extends St.DrawingArea {
    _init(params = {}) {
        super._init({
            style_class: 'netmeter-graph',
            height: 64,
            x_expand: true,
            ...params,
        });

        this._series = [];
        this._monochrome = false;
        this.connect('repaint', () => this._draw());
    }

    setSeries(series, monochrome = this._monochrome) {
        this._series = Array.isArray(series) ? series : [];
        this._monochrome = Boolean(monochrome);
        this.queue_repaint();
    }

    setMonochrome(monochrome) {
        this._monochrome = Boolean(monochrome);
        this.queue_repaint();
    }

    _draw() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        if (width <= 0 || height <= 0) {
            cr.$dispose();
            return;
        }

        const series = this._series;
        if (!series.length) {
            cr.$dispose();
            return;
        }

        const left = 2;
        const right = 2;
        const top = 4;
        const bottom = 2;
        const plotWidth = Math.max(1, width - left - right);
        const plotHeight = Math.max(1, height - top - bottom);
        const baseline = top + plotHeight;

        // Shared scale so download and upload bars remain comparable.
        let peak = 0;
        for (const day of series)
            peak = Math.max(peak, day.rx, day.tx);

        cr.setLineWidth(1);
        for (const fraction of [0.5, 1]) {
            const y = baseline - plotHeight * fraction;
            cr.setSourceRGBA(...GRID_COLOR);
            cr.moveTo(left, y);
            cr.lineTo(left + plotWidth, y);
            cr.stroke();
        }

        cr.setSourceRGBA(...TRACK_COLOR);
        cr.rectangle(left, baseline, plotWidth, 1);
        cr.fill();

        if (peak <= 0) {
            cr.$dispose();
            return;
        }

        const downColor = this._monochrome ? MONO_DOWN_COLOR : DOWN_COLOR;
        const upColor = this._monochrome ? MONO_UP_COLOR : UP_COLOR;
        const slot = plotWidth / series.length;
        const barWidth = Math.max(1, Math.min(7, slot * 0.3));
        const gap = Math.max(1, Math.min(2, slot * 0.08));

        for (let i = 0; i < series.length; i++) {
            const day = series[i];
            const center = left + slot * (i + 0.5);
            const downHeight = (day.rx / peak) * plotHeight;
            const upHeight = (day.tx / peak) * plotHeight;

            if (day.rx > 0) {
                cr.setSourceRGBA(...downColor);
                cr.rectangle(
                    center - gap / 2 - barWidth,
                    baseline - Math.max(1, downHeight),
                    barWidth,
                    Math.max(1, downHeight));
                cr.fill();
            }

            if (day.tx > 0) {
                cr.setSourceRGBA(...upColor);
                cr.rectangle(
                    center + gap / 2,
                    baseline - Math.max(1, upHeight),
                    barWidth,
                    Math.max(1, upHeight));
                cr.fill();
            }
        }

        cr.$dispose();
    }
});
