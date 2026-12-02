// SPDX-License-Identifier: MIT

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {formatBytes, formatPercent, formatRate, formatRateShort} from './lib/format.js';
import {AppMonitor, describeAppKey} from './lib/apps.js';
import {UsageGraph} from './lib/graph.js';
import {NetworkMonitor, describeNetworkKey} from './lib/network.js';
import {BAR_COLORS, UsageBar} from './lib/progressBar.js';
import {ReminderManager} from './lib/reminders.js';
import {NetworkSampler} from './lib/sampler.js';
import {UsageStore} from './lib/store.js';
import {dateKey, formatDate, formatDays, percent} from './lib/util.js';

const PANEL_ICON_SIZE = 14;
const PANEL_RATE_WIDTH = 60;

const TYPE_LABELS = {
    wifi: 'Wi-Fi',
    ethernet: 'Ethernet',
    mobile: 'Mobile data',
    bluetooth: 'Bluetooth',
    other: 'Network',
};

function networkTypeLabel(type) {
    const label = TYPE_LABELS[type] ?? TYPE_LABELS.other;
    return _(label);
}

/**
 * GNOME Shell 51's St.BoxLayout only exposes `orientation`; spacing lives on
 * the Clutter.BoxLayout layout manager. This helper accepts the convenient
 * `vertical` and `spacing` options used throughout the extension.
 */
function createBox({vertical = false, spacing = 0, ...params} = {}) {
    const orientation = vertical
        ? Clutter.Orientation.VERTICAL
        : Clutter.Orientation.HORIZONTAL;
    return new St.BoxLayout({
        orientation,
        layout_manager: new Clutter.BoxLayout({orientation, spacing}),
        ...params,
    });
}

function createWrappedLabel(params = {}) {
    const label = new St.Label(params);
    label.clutter_text.line_wrap = true;
    label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    return label;
}

const NetMeterIndicator = GObject.registerClass(
class NetMeterIndicator extends PanelMenu.Button {
    _init(extension, {settings, store, network}) {
        super._init(0.0, _('NetMeter'), false);

        this._extension = extension;
        this._settings = settings;
        this._store = store;
        this._network = network;
        this._monochrome = false;
        this._activeApps = [];
        this._appDescriptions = new Map();

        this._buildPanel();
        this._buildMenu();

        this._menuStateId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                const now = new Date();
                this._network.refresh();
                this._extension._appMonitor?.refresh();
                this.updateStats(now);
                this._updateDetails(now);
            }
        });

        this.applySettings();
    }

    _menuItem(styleClass, reactive = false) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive,
            can_focus: reactive,
            style_class: styleClass,
        });
        item.setOrnament(PopupMenu.Ornament.NONE);
        return item;
    }

    _buildPanel() {
        this._panelBox = createBox({
            style_class: 'netmeter-panel',
            y_align: Clutter.ActorAlign.CENTER,
            spacing: 10,
        });
        this.add_child(this._panelBox);

        this._downGroup = this._createPanelGroup(
            'cloud-download.svg', 'go-down-symbolic');
        this._upGroup = this._createPanelGroup(
            'cloud-upload.svg', 'go-up-symbolic');
        this._fallbackIcon = new St.Icon({
            icon_name: 'network-transmit-receive-symbolic',
            icon_size: 16,
            style_class: 'netmeter-panel-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._panelBox.add_child(this._downGroup.box);
        this._panelBox.add_child(this._upGroup.box);
        this._panelBox.add_child(this._fallbackIcon);
    }

    _icon(fileName, fallbackName, size, styleClass) {
        const icon = new St.Icon({
            icon_size: size,
            style_class: styleClass,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._setIconMode(icon, fileName, fallbackName);
        return icon;
    }

    _setIconMode(icon, fileName, fallbackName) {
        if (this._monochrome) {
            icon.set_gicon(null);
            icon.set_icon_name(fallbackName);
            return;
        }

        const file = this._extension.dir.get_child('icons').get_child(fileName);
        icon.set_icon_name(null);
        icon.set_gicon(Gio.icon_new_for_string(file.get_path()));
        icon.set_fallback_icon_name(fallbackName);
    }

    _applyIconMode() {
        for (const group of [this._downGroup, this._upGroup,
            this._headerDown, this._headerUp]) {
            if (group)
                this._setIconMode(group.icon, group.file, group.fallback);
        }

        const monoClass = 'netmeter-monochrome';
        for (const actor of [this._panelBox, this.menu.box]) {
            if (!actor)
                continue;
            if (this._monochrome)
                actor.add_style_class_name(monoClass);
            else
                actor.remove_style_class_name(monoClass);
        }

        this._planBar?.setMonochrome(this._monochrome);
        this._graph?.setMonochrome(this._monochrome);
    }

    _createPanelGroup(iconFile, fallbackName) {
        const box = createBox({
            style_class: 'netmeter-panel-group',
            y_align: Clutter.ActorAlign.CENTER,
            spacing: 3,
        });
        const icon = this._icon(iconFile, fallbackName, PANEL_ICON_SIZE,
            'netmeter-panel-icon');
        const label = new St.Label({
            text: '0B',
            style_class: 'netmeter-panel-label',
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Reserve the same slot for every speed string so the panel does not
        // reflow when the displayed value changes width.
        label.set_width(PANEL_RATE_WIDTH);
        label.clutter_text.x_align = 1.0;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        box.add_child(icon);
        box.add_child(label);
        return {box, icon, label, file: iconFile, fallback: fallbackName};
    }

    _buildMenu() {
        this.menu.box.add_style_class_name('netmeter-menu-content');

        this._buildSpeedHeader();
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._todayRow = this._createUsageRow(_('Today'));
        this._weekRow = this._createUsageRow(_('This week'));
        this._monthRow = this._createUsageRow(_('This month'));
        this.menu.addMenuItem(this._todayRow.item);
        this.menu.addMenuItem(this._weekRow.item);
        this.menu.addMenuItem(this._monthRow.item);

        this._graphTopSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._graphTopSeparator);
        this._graphItem = this._buildGraphSection();
        this.menu.addMenuItem(this._graphItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._createPlanSection());

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._createNetworkSection());

        this._appsUsing = new PopupMenu.PopupSubMenuMenuItem(_('Using now'));
        this._appsUsage = new PopupMenu.PopupSubMenuMenuItem(_('Data usage by app'));
        this.menu.addMenuItem(this._appsUsing);
        this.menu.addMenuItem(this._appsUsage);

        this._details = new PopupMenu.PopupSubMenuMenuItem(_('Breakdown'));
        this.menu.addMenuItem(this._details);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const preferences = new PopupMenu.PopupMenuItem(_('Preferences'));
        preferences.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(preferences);
    }

    _buildSpeedHeader() {
        const item = this._menuItem('netmeter-header-item');
        this._headerBox = createBox({
            style_class: 'netmeter-header',
            x_expand: true,
            spacing: 14,
        });

        this._headerDown = this._createSpeedColumn(
            'cloud-download.svg', 'go-down-symbolic', _('Download'), 'netmeter-down');
        this._headerUp = this._createSpeedColumn(
            'cloud-upload.svg', 'go-up-symbolic', _('Upload'), 'netmeter-up');

        this._headerBox.add_child(this._headerDown.box);
        this._headerBox.add_child(this._headerUp.box);
        item.add_child(this._headerBox);
        this.menu.addMenuItem(item);
    }

    _createSpeedColumn(iconFile, fallbackName, title, colorClass) {
        const box = createBox({
            style_class: 'netmeter-speed-column',
            vertical: true,
            x_expand: true,
        });

        const titleBox = createBox({
            style_class: 'netmeter-speed-title',
            spacing: 4,
        });
        const icon = this._icon(iconFile, fallbackName, 16,
            `netmeter-speed-icon ${colorClass}`);
        const label = new St.Label({
            text: title,
            style_class: 'dim-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleBox.add_child(icon);
        titleBox.add_child(label);

        const value = new St.Label({
            text: '0 B/s',
            style_class: 'netmeter-speed-value',
        });

        box.add_child(titleBox);
        box.add_child(value);
        return {box, value, icon, file: iconFile, fallback: fallbackName};
    }

    _buildGraphSection() {
        const item = this._menuItem('netmeter-graph-item');
        const box = createBox({
            style_class: 'netmeter-graph-box',
            vertical: true,
            x_expand: true,
            spacing: 4,
        });

        const header = createBox({x_expand: true, spacing: 8});
        this._graphTitle = new St.Label({
            text: '',
            style_class: 'netmeter-graph-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._graphTotal = new St.Label({
            text: '',
            style_class: 'netmeter-caption netmeter-graph-total',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._graphTitle);
        header.add_child(this._graphTotal);

        this._graph = new UsageGraph({height: 64, x_expand: true});

        const footer = createBox({x_expand: true, spacing: 10});
        const legend = createBox({x_expand: true, spacing: 10});
        legend.add_child(this._legendItem('netmeter-down', _('Download')));
        legend.add_child(this._legendItem('netmeter-up', _('Upload')));
        this._graphRange = new St.Label({
            text: '',
            style_class: 'netmeter-caption netmeter-graph-range',
            x_align: Clutter.ActorAlign.END,
        });
        footer.add_child(legend);
        footer.add_child(this._graphRange);

        box.add_child(header);
        box.add_child(this._graph);
        box.add_child(footer);
        item.add_child(box);
        return item;
    }

    _legendItem(colorClass, text) {
        const box = createBox({spacing: 4, y_align: Clutter.ActorAlign.CENTER});
        const dot = new St.Label({
            text: '\u25cf',
            style_class: `netmeter-legend-dot ${colorClass}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text,
            style_class: 'netmeter-caption',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(dot);
        box.add_child(label);
        return box;
    }

    _refreshGraph(now = new Date()) {
        if (!this._graph)
            return;

        const days = Math.max(7, this._settings.get_uint('graph-days'));
        const series = this._store.getDailySeries(now, days);
        this._graph.setSeries(series, this._monochrome);

        this._graphTitle.text = GLib.dngettext(
            'netmeter', 'Last %d day', 'Last %d days', days)
            .replace('%d', String(days));

        let total = 0;
        for (const day of series)
            total += day.total;

        this._graphTotal.text = total > 0
            ? `${_('Total')} ${formatBytes(total)}`
            : '';

        if (series.length) {
            const first = formatDate(series[0].date);
            const last = formatDate(series[series.length - 1].date);
            this._graphRange.text = `${first} \u2013 ${last}`;
        } else {
            this._graphRange.text = '';
        }
    }

    _createUsageRow(title) {
        const item = this._menuItem('netmeter-row');
        const box = createBox({x_expand: true, spacing: 8});

        const label = new St.Label({
            text: title,
            style_class: 'netmeter-row-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const values = createBox({
            vertical: true,
            x_align: Clutter.ActorAlign.END,
        });
        const down = new St.Label({
            text: '\u2193 0 B',
            style_class: 'netmeter-row-value netmeter-down',
        });
        const up = new St.Label({
            text: '\u2191 0 B',
            style_class: 'netmeter-row-value netmeter-up',
        });
        values.add_child(down);
        values.add_child(up);

        box.add_child(label);
        box.add_child(values);
        item.add_child(box);

        return {
            item,
            set: (rx, tx) => {
                down.text = `\u2193 ${formatBytes(rx)}`;
                up.text = `\u2191 ${formatBytes(tx)}`;
            },
        };
    }

    _createPlanSection() {
        const item = this._menuItem('netmeter-plan');
        const box = createBox({
            vertical: true,
            x_expand: true,
            style_class: 'netmeter-plan-box',
            spacing: 3,
        });

        const titleRow = createBox({x_expand: true});
        this._planTitle = new St.Label({
            text: _('Data plan'),
            style_class: 'netmeter-row-label',
            x_expand: true,
        });
        this._planValue = new St.Label({
            text: _('Not configured'),
            style_class: 'netmeter-row-value',
            x_align: Clutter.ActorAlign.END,
        });
        titleRow.add_child(this._planTitle);
        titleRow.add_child(this._planValue);

        this._planBar = new UsageBar({visible: false});
        this._planCaption = createWrappedLabel({
            text: '',
            style_class: 'dim-label netmeter-caption',
        });

        box.add_child(titleRow);
        box.add_child(this._planBar);
        box.add_child(this._planCaption);
        item.add_child(box);
        return item;
    }

    _createNetworkSection() {
        const item = this._menuItem('netmeter-network');
        const box = createBox({
            vertical: true,
            x_expand: true,
            style_class: 'netmeter-network-box',
            spacing: 3,
        });

        const top = createBox({x_expand: true, spacing: 6});
        this._networkIcon = new St.Icon({
            icon_name: 'network-offline-symbolic',
            icon_size: 16,
            style_class: 'netmeter-network-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._networkName = new St.Label({
            text: _('No active connection'),
            style_class: 'netmeter-row-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._networkBadge = new St.Label({
            text: _('Metered'),
            style_class: 'netmeter-badge',
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        top.add_child(this._networkIcon);
        top.add_child(this._networkName);
        top.add_child(this._networkBadge);

        this._networkDetail = createWrappedLabel({
            text: '',
            style_class: 'dim-label netmeter-caption',
        });

        box.add_child(top);
        box.add_child(this._networkDetail);
        item.add_child(box);
        return item;
    }

    _addInfoRow(menu, label, value) {
        const item = this._menuItem('netmeter-row');
        const box = createBox({x_expand: true, spacing: 8});
        box.add_child(new St.Label({
            text: label,
            style_class: 'netmeter-row-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        box.add_child(new St.Label({
            text: value,
            style_class: 'netmeter-row-value',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        item.add_child(box);
        menu.addMenuItem(item);
    }

    _updateDetails(now) {
        const menu = this._details.menu;
        menu.removeAll();

        const today = this._store.getToday(now);
        const week = this._store.getWeek(now);
        const month = this._store.getMonth(now);
        const lifetime = this._store.getLifetime();

        this._addInfoRow(menu, _('Today'),
            `\u2193 ${formatBytes(today.rx)}  \u2191 ${formatBytes(today.tx)}`);
        this._addInfoRow(menu, _('This week'),
            `\u2193 ${formatBytes(week.rx)}  \u2191 ${formatBytes(week.tx)}`);
        this._addInfoRow(menu, _('This month'),
            `\u2193 ${formatBytes(month.rx)}  \u2191 ${formatBytes(month.tx)}`);
        this._addInfoRow(menu, _('Lifetime'),
            `\u2193 ${formatBytes(lifetime.rx)}  \u2191 ${formatBytes(lifetime.tx)}`);

        const monthStart = dateKey(new Date(now.getFullYear(), now.getMonth(), 1, 12));
        const breakdown = this._store.getBreakdown(monthStart, dateKey(now));

        const ifaces = [...breakdown.ifaces.entries()]
            .sort((a, b) => b[1].total - a[1].total)
            .slice(0, 4);
        const networks = [...breakdown.networks.entries()]
            .sort((a, b) => b[1].total - a[1].total)
            .slice(0, 5);

        if (ifaces.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._addInfoRow(menu, _('By interface'), '');
            for (const [iface, totals] of ifaces) {
                this._addInfoRow(menu, iface,
                    `${formatBytes(totals.rx)} \u2193  ${formatBytes(totals.tx)} \u2191`);
            }
        }

        if (networks.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._addInfoRow(menu, _('By network'), '');
            for (const [key, totals] of networks) {
                const name = this._network.lookup(key)?.name ?? describeNetworkKey(key);
                this._addInfoRow(menu, name,
                    `${formatBytes(totals.rx)} \u2193  ${formatBytes(totals.tx)} \u2191`);
            }
        }

        if (ifaces.length === 0 && networks.length === 0)
            this._addInfoRow(menu, _('No data recorded yet'), '');
    }

    _updatePlan(now) {
        const enabled = this._settings.get_boolean('cap-enabled');
        const cap = this._settings.get_int64('data-cap-bytes');

        if (!enabled || cap <= 0) {
            this._planValue.text = _('Not configured');
            this._planBar.visible = false;
            this._planCaption.text =
                _('Set a monthly data cap in Preferences to track your plan.');
            return;
        }

        const billingDay = this._settings.get_uint('billing-day');
        const cycleData = this._store.getCycle(now, billingDay);
        const direction = this._settings.get_string('cap-direction');
        const used = direction === 'download'
            ? cycleData.rx
            : direction === 'upload'
                ? cycleData.tx
                : cycleData.total;
        const percentage = percent(used, cap);

        const warning = this._settings.get_uint('warn-threshold');
        const critical = Math.max(warning, this._settings.get_uint('critical-threshold'));

        let color = BAR_COLORS.accent;
        if (percentage >= critical)
            color = BAR_COLORS.danger;
        else if (percentage >= warning)
            color = BAR_COLORS.warning;

        this._planValue.text = `${formatBytes(used)} / ${formatBytes(cap)}`;
        this._planBar.visible = true;
        this._planBar.setFraction(percentage / 100, color);

        const left = cap - used;
        const leftText = left >= 0
            ? `${formatBytes(left)} ${_('left')}`
            : `${formatBytes(-left)} ${_('over')}`;
        const resetText = cycleData.cycle.daysLeft <= 0
            ? _('Resets today')
            : `${_('Resets')} ${formatDate(cycleData.cycle.nextStartKey)} ` +
              `(${formatDays(cycleData.cycle.daysLeft)})`;

        this._planCaption.text =
            `${formatPercent(percentage)} \u00b7 ${leftText}\n${resetText}`;
    }

    updateNetwork(now = new Date()) {
        const primary = this._network.primary;
        if (!primary) {
            this._networkIcon.icon_name = 'network-offline-symbolic';
            this._networkName.text = _('No active connection');
            this._networkBadge.visible = false;
            this._networkDetail.text = '';
            this._fallbackIcon.icon_name = 'network-offline-symbolic';
            return;
        }

        this._networkIcon.icon_name = primary.icon;
        this._networkName.text = primary.name;
        this._networkBadge.visible = primary.metered;
        this._fallbackIcon.icon_name = primary.icon;

        const monthStart = dateKey(new Date(now.getFullYear(), now.getMonth(), 1, 12));
        const breakdown = this._store.getBreakdown(monthStart, dateKey(now));
        const usage = breakdown.networks.get(primary.key)?.total ?? 0;

        const parts = [];
        const type = networkTypeLabel(primary.type);
        if (primary.type === 'wifi')
            parts.push(primary.signal !== null ? `${type} \u00b7 ${primary.signal}%` : type);
        else
            parts.push(type);
        parts.push(`${_('This month')}: ${formatBytes(usage)}`);
        this._networkDetail.text = parts.join(' \u00b7 ');
    }

    updateSpeeds(down, up) {
        this._downGroup.label.text = formatRateShort(down);
        this._upGroup.label.text = formatRateShort(up);
        this._headerDown.value.text = formatRate(down);
        this._headerUp.value.text = formatRate(up);
    }

    updateStats(now = new Date()) {
        const today = this._store.getToday(now);
        this._todayRow.set(today.rx, today.tx);

        const week = this._store.getWeek(now);
        this._weekRow.set(week.rx, week.tx);

        const month = this._store.getMonth(now);
        this._monthRow.set(month.rx, month.tx);

        this._updatePlan(now);
        this.updateNetwork(now);
        this._refreshGraph(now);
        if (this.menu.isOpen)
            this._refreshAppMenus(now);
    }

    destroy() {
        if (this._menuStateId) {
            this.menu.disconnect(this._menuStateId);
            this._menuStateId = 0;
        }
        this._appDescriptions?.clear();
        this._activeApps = [];
        super.destroy();
    }

    updateApps(active) {
        this._activeApps = Array.isArray(active) ? active : [];
        if (this.menu.isOpen)
            this._refreshAppMenus(new Date());
    }

    _describeApp(key) {
        let info = this._appDescriptions.get(key);
        if (!info) {
            info = describeAppKey(key);
            this._appDescriptions.set(key, info);
        }
        return info;
    }

    _setAppIcon(icon, info) {
        if (info.gicon) {
            icon.set_icon_name(null);
            icon.set_gicon(info.gicon);
        } else {
            icon.set_gicon(null);
            icon.set_icon_name(info.iconName ?? 'application-x-executable');
        }
    }

    _addAppHeader(menu, text) {
        const item = new PopupMenu.PopupMenuItem(text, {reactive: false});
        item.add_style_class_name('netmeter-app-header');
        menu.addMenuItem(item);
    }

    _addAppEmptyRow(menu, text) {
        const item = new PopupMenu.PopupMenuItem(text, {reactive: false});
        item.add_style_class_name('netmeter-app-empty');
        menu.addMenuItem(item);
    }

    _createAppRow() {
        const item = this._menuItem('netmeter-app-row');
        const box = createBox({x_expand: true, spacing: 8});

        const icon = new St.Icon({
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            style_class: 'netmeter-app-name',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const values = createBox({
            vertical: true,
            x_align: Clutter.ActorAlign.END,
        });
        const primary = new St.Label({
            style_class: 'netmeter-app-value',
            x_align: Clutter.ActorAlign.END,
        });
        const secondary = new St.Label({
            style_class: 'netmeter-caption',
            x_align: Clutter.ActorAlign.END,
        });
        values.add_child(primary);
        values.add_child(secondary);

        box.add_child(icon);
        box.add_child(label);
        box.add_child(values);
        item.add_child(box);

        return {item, icon, label, primary, secondary};
    }

    _refreshAppMenus(now = new Date()) {
        if (!this._appsUsing || !this._appsUsage)
            return;

        const trackApps = this._settings.get_boolean('track-apps');
        this._appsUsing.visible = trackApps;
        this._appsUsage.visible = trackApps;
        if (!trackApps)
            return;

        const usingMenu = this._appsUsing.menu;
        usingMenu.removeAll();
        const active = this._activeApps ?? [];
        if (!active.length) {
            this._addAppEmptyRow(usingMenu,
                _('No app traffic in the last few seconds'));
        } else {
            for (const app of active.slice(0, 8)) {
                const row = this._createAppRow();
                row.label.text = app.name;
                row.primary.text = `\u2193 ${formatRateShort(app.rxSpeed)}`;
                row.secondary.text = `\u2191 ${formatRateShort(app.txSpeed)}`;
                row.primary.add_style_class_name('netmeter-down');
                row.secondary.add_style_class_name('netmeter-up');
                this._setAppIcon(row.icon, app);
                usingMenu.addMenuItem(row.item);
            }
        }

        const usageMenu = this._appsUsage.menu;
        usageMenu.removeAll();
        const day = dateKey(now);
        const breakdown = this._store.getBreakdown(day, day);
        const entries = [];
        for (const [key, item] of breakdown.apps) {
            const info = this._describeApp(key);
            entries.push({...info, key, rx: item.rx, tx: item.tx, total: item.total});
        }
        entries.sort((a, b) => b.total - a.total);

        if (!entries.length) {
            this._addAppEmptyRow(usageMenu, _('No app usage recorded yet'));
            return;
        }

        this._addAppHeader(usageMenu, _('Today'));
        for (const app of entries.slice(0, 10)) {
            const row = this._createAppRow();
            row.label.text = app.name;
            row.primary.text = formatBytes(app.total);
            row.secondary.text =
                `\u2193 ${formatBytes(app.rx, {short: true})}` +
                ` \u00b7 \u2191 ${formatBytes(app.tx, {short: true})}`;
            this._setAppIcon(row.icon, app);
            usageMenu.addMenuItem(row.item);
        }
    }

    applySettings() {
        const showPanel = this._settings.get_boolean('show-panel');
        const showDownload = this._settings.get_boolean('panel-show-download');
        const showUpload = this._settings.get_boolean('panel-show-upload');
        const showGraph = this._settings.get_boolean('show-graph');
        const trackApps = this._settings.get_boolean('track-apps');

        this._monochrome = this._settings.get_boolean('monochrome-mode');

        this.visible = showPanel;
        this._downGroup.box.visible = showDownload;
        this._upGroup.box.visible = showUpload;
        this._fallbackIcon.visible = !showDownload && !showUpload;

        if (!showDownload && !showUpload)
            this._fallbackIcon.icon_name = this._network.primary?.icon ?? 'network-transmit-receive-symbolic';

        this._graphItem.visible = showGraph;
        this._graphTopSeparator.visible = showGraph;
        this._appsUsing.visible = trackApps;
        this._appsUsage.visible = trackApps;
        this._applyIconMode();

        if (showGraph)
            this._refreshGraph(new Date());
    }
});

export default class NetMeterExtension extends Extension {
    async enable() {
        this._settings = this.getSettings();
        this._tickCount = 0;

        this._store = new UsageStore({
            retentionDays: this._settings.get_uint('retention-days'),
        });
        await this._store.load();
        if (!this._settings)
            return;

        this._network = new NetworkMonitor({
            settings: this._settings,
            onChange: () => this._onNetworkChanged(),
        });

        this._sampler = new NetworkSampler({
            store: this._store,
            settings: this._settings,
            getNetworks: () => this._network.networks,
            onTick: (down, up) => this._onTick(down, up),
            onDayChange: () => this._onDayChanged(),
        });

        this._reminders = new ReminderManager({
            settings: this._settings,
            store: this._store,
            notify: (title, body) => Main.notify(title, body),
        });

        this._indicator = new NetMeterIndicator(this, {
            settings: this._settings,
            store: this._store,
            network: this._network,
        });
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');

        this._appMonitor = null;
        this._applyAppTracking();

        this._settingsId = this._settings.connect('changed', (_settings, key) => {
            this._onSettingChanged(key);
        });

        this._sampler.start();
        this._indicator.updateSpeeds(0, 0);
        this._indicator.updateStats(new Date());
    }

    disable() {
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }

        this._appMonitor?.destroy();
        this._appMonitor = null;

        this._sampler?.destroy();
        this._sampler = null;

        this._indicator?.destroy();
        this._indicator = null;

        this._network?.destroy();
        this._network = null;

        this._store?.flush();
        this._store?.destroy();
        this._store = null;

        this._reminders = null;
        this._settings = null;
    }

    _applyAppTracking() {
        if (!this._settings)
            return;

        const enabled = this._settings.get_boolean('track-apps');
        if (enabled && !this._appMonitor) {
            this._appMonitor = new AppMonitor({
                store: this._store,
                onUpdate: active => this._indicator?.updateApps(active),
            });
            this._appMonitor.start();
        } else if (!enabled && this._appMonitor) {
            this._appMonitor.destroy();
            this._appMonitor = null;
            this._indicator?.updateApps([]);
        }
    }

    _onTick(down, up) {
        if (!this._indicator)
            return;

        this._indicator.updateSpeeds(down, up);
        this._tickCount++;

        if (this._tickCount % 5 === 0) {
            this._network.refresh();
            this._indicator.updateStats(new Date());
        }

        if (this._tickCount % 15 === 0)
            this._reminders.check(new Date(), this._network.primary);
    }

    _onDayChanged() {
        this._store.prune(this._settings.get_uint('retention-days'));
        this._indicator?.updateStats(new Date());
    }

    _onNetworkChanged() {
        this._indicator?.applySettings();
        this._indicator?.updateNetwork(new Date());
        this._indicator?.updateStats(new Date());
    }

    _onSettingChanged(key) {
        if (!this._indicator)
            return;

        switch (key) {
        case 'sample-interval':
            this._sampler.restart();
            break;
        case 'show-panel':
        case 'panel-show-download':
        case 'panel-show-upload':
        case 'monochrome-mode':
        case 'show-graph':
        case 'graph-days':
            this._indicator.applySettings();
            break;
        case 'consider-guess-metered':
            this._network.refresh();
            break;
        case 'track-apps':
            this._applyAppTracking();
            this._indicator.applySettings();
            break;
        case 'retention-days':
            this._store.retentionDays = this._settings.get_uint('retention-days');
            this._store.prune();
            break;
        case 'reset-counter':
            this._store.reset();
            this._indicator.updateStats(new Date());
            Main.notify(_('NetMeter'), _('Statistics have been reset.'));
            break;
        default:
            this._indicator.updateStats(new Date());
            break;
        }
    }
}
