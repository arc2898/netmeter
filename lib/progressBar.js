// SPDX-License-Identifier: MIT

import GObject from 'gi://GObject';
import St from 'gi://St';

export const BAR_COLORS = {
    accent: [0.208, 0.518, 0.894, 1.0],
    warning: [0.898, 0.647, 0.039, 1.0],
    danger: [0.878, 0.106, 0.141, 1.0],
};

const TRACK_COLOR = [0.5, 0.5, 0.5, 0.25];
const MONO_COLOR = [0.85, 0.85, 0.85, 1.0];

/** Small rounded progress bar drawn with Cairo. */
export const UsageBar = GObject.registerClass(
class UsageBar extends St.DrawingArea {
    _init(params = {}) {
        super._init({
            style_class: 'netmeter-bar',
            height: 8,
            x_expand: true,
            ...params,
        });

        this._fraction = 0;
        this._color = BAR_COLORS.accent;
        this._monochrome = false;
        this.connect('repaint', () => this._draw());
    }

    setFraction(fraction, color = BAR_COLORS.accent) {
        this._fraction = Math.min(1, Math.max(0, Number(fraction) || 0));
        this._color = color;
        this.queue_repaint();
    }

    setMonochrome(monochrome) {
        this._monochrome = Boolean(monochrome);
        this.queue_repaint();
    }

    _roundedRect(cr, x, y, width, height, radius) {
        const r = Math.min(radius, width / 2, height / 2);
        cr.newSubPath();
        cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
        cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
        cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
        cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
        cr.closePath();
    }

    _draw() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        if (width <= 0 || height <= 0) {
            cr.$dispose();
            return;
        }

        const radius = height / 2;
        this._roundedRect(cr, 0, 0, width, height, radius);
        cr.setSourceRGBA(...TRACK_COLOR);
        cr.fill();

        const fillWidth = width * this._fraction;
        if (fillWidth > 0.5) {
            this._roundedRect(cr, 0, 0, fillWidth, height, radius);
            cr.setSourceRGBA(...(this._monochrome ? MONO_COLOR : this._color));
            cr.fill();
        }

        cr.$dispose();
    }
});
