// SPDX-License-Identifier: MIT

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {formatBytes} from './lib/format.js';
import {UsageStore, getDataPath} from './lib/store.js';
import {formatDate} from './lib/util.js';

function spinRow({title, subtitle = null, lower, upper, step = 1, digits = 0}) {
    return new Adw.SpinRow({
        title,
        subtitle,
        digits,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 10,
        }),
    });
}

function bindUint(settings, key, row) {
    row.value = settings.get_uint(key);
    let writing = false;

    row.connect('notify::value', () => {
        if (writing)
            return;
        const value = Math.round(row.value);
        if (settings.get_uint(key) === value)
            return;
        writing = true;
        settings.set_uint(key, value);
        writing = false;
    });

    settings.connect(`changed::${key}`, () => {
        const value = settings.get_uint(key);
        if (Math.round(row.value) !== value) {
            writing = true;
            row.value = value;
            writing = false;
        }
    });
}

function commaListEntry(settings, key) {
    const row = new Adw.EntryRow({title: _('Ignored interfaces')});
    row.text = settings.get_strv(key).join(', ');
    row.connect('notify::text', () => {
        const list = row.text
            .split(',')
            .map(item => item.trim())
            .filter(Boolean);
        settings.set_strv(key, list);
    });
    return row;
}

function directionRow(settings) {
    const row = new Adw.ComboRow({
        title: _('Count against the cap'),
        subtitle: _('Most plans meter both directions; some only meter downloads.'),
    });

    const values = ['both', 'download', 'upload'];
    const labels = [_('Download + upload'), _('Download only'), _('Upload only')];
    const model = new Gtk.StringList();
    for (const label of labels)
        model.append(label);
    row.model = model;

    const sync = () => {
        const index = values.indexOf(settings.get_string('cap-direction'));
        row.selected = index >= 0 ? index : 0;
    };

    sync();
    row.connect('notify::selected', () => {
        const value = values[row.selected];
        if (value && settings.get_string('cap-direction') !== value)
            settings.set_string('cap-direction', value);
    });
    settings.connect('changed::cap-direction', sync);
    return row;
}

function infoRow(title, value) {
    const row = new Adw.ActionRow({title});
    const label = new Gtk.Label({
        label: value,
        xalign: 1,
        valign: Gtk.Align.CENTER,
    });
    label.add_css_class('dim-label');
    row.add_suffix(label);
    return {row, label};
}

export default class NetMeterPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        window.set_default_size(640, 760);
        window.search_enabled = true;

        window.add(this._generalPage(settings));
        window.add(this._planPage(settings));
        window.add(this._historyPage(settings, window));
    }

    _generalPage(settings) {
        const page = new Adw.PreferencesPage({
            name: 'general',
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });

        const panelGroup = new Adw.PreferencesGroup({
            title: _('Panel'),
            description: _('Choose what is shown next to the clock.'),
        });

        const showPanel = new Adw.SwitchRow({
            title: _('Show NetMeter in the top bar'),
        });
        settings.bind('show-panel', showPanel, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showPanel);

        const showDownload = new Adw.SwitchRow({
            title: _('Show download speed'),
        });
        settings.bind('panel-show-download', showDownload, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('show-panel', showDownload, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showDownload);

        const showUpload = new Adw.SwitchRow({
            title: _('Show upload speed'),
        });
        settings.bind('panel-show-upload', showUpload, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('show-panel', showUpload, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showUpload);

        const monochrome = new Adw.SwitchRow({
            title: _('Monochrome icons'),
            subtitle: _('Use neutral symbolic icons instead of the coloured download and upload icons.'),
        });
        settings.bind('monochrome-mode', monochrome, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(monochrome);
        page.add(panelGroup);

        const menuGroup = new Adw.PreferencesGroup({
            title: _('Popup menu'),
            description: _('Choose what the menu shows when you click the panel item.'),
        });

        const showGraph = new Adw.SwitchRow({
            title: _('Show usage graph'),
            subtitle: _('Recent daily download and upload totals.'),
        });
        settings.bind('show-graph', showGraph, 'active', Gio.SettingsBindFlags.DEFAULT);
        menuGroup.add(showGraph);

        const graphDays = spinRow({
            title: _('Graph history (days)'),
            subtitle: _('Number of days shown in the graph.'),
            lower: 7,
            upper: 60,
        });
        bindUint(settings, 'graph-days', graphDays);
        settings.bind('show-graph', graphDays, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        menuGroup.add(graphDays);
        page.add(menuGroup);

        const monitorGroup = new Adw.PreferencesGroup({
            title: _('Monitoring'),
            description: _('Usage is read from the kernel network counters and stored only on this computer.'),
        });

        const interval = spinRow({
            title: _('Sample interval (seconds)'),
            subtitle: _('Lower values update the speed display more often.'),
            lower: 1,
            upper: 10,
        });
        bindUint(settings, 'sample-interval', interval);
        monitorGroup.add(interval);

        monitorGroup.add(commaListEntry(settings, 'exclude-interfaces'));

        const retention = spinRow({
            title: _('Keep history for (days)'),
            subtitle: _('Older daily records are removed automatically.'),
            lower: 30,
            upper: 3650,
            step: 10,
        });
        bindUint(settings, 'retention-days', retention);
        monitorGroup.add(retention);

        const trackApps = new Adw.SwitchRow({
            title: _('Track data usage by app'),
            subtitle: _('Attributes TCP traffic to applications using ss. App icons follow your icon theme; UDP/QUIC traffic is not counted.'),
        });
        settings.bind('track-apps', trackApps, 'active', Gio.SettingsBindFlags.DEFAULT);
        monitorGroup.add(trackApps);
        page.add(monitorGroup);

        const meteredGroup = new Adw.PreferencesGroup({
            title: _('Wi-Fi and metered networks'),
            description: _('Networks are tracked separately by SSID or connection name.'),
        });

        const guessMetered = new Adw.SwitchRow({
            title: _('Treat guessed metered networks as metered'),
            subtitle: _('Many phone hotspots are marked as "probably metered" by NetworkManager.'),
        });
        settings.bind('consider-guess-metered', guessMetered, 'active', Gio.SettingsBindFlags.DEFAULT);
        meteredGroup.add(guessMetered);

        const meteredNotify = new Adw.SwitchRow({
            title: _('Warn about heavy metered use'),
        });
        settings.bind('notify-metered', meteredNotify, 'active', Gio.SettingsBindFlags.DEFAULT);
        meteredGroup.add(meteredNotify);

        const meteredLimit = spinRow({
            title: _('Metered warning threshold (MB per day)'),
            lower: 1,
            upper: 1000000,
            step: 50,
        });
        bindUint(settings, 'metered-warn-mb', meteredLimit);
        settings.bind('notify-metered', meteredLimit, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        meteredGroup.add(meteredLimit);
        page.add(meteredGroup);

        return page;
    }

    _planPage(settings) {
        const page = new Adw.PreferencesPage({
            name: 'data-plan',
            title: _('Data plan'),
            icon_name: 'network-wireless-symbolic',
        });

        const planGroup = new Adw.PreferencesGroup({
            title: _('Monthly data cap'),
            description: _('Used for the progress bar and usage warnings. The cap resets on your billing day.'),
        });

        const enabled = new Adw.SwitchRow({
            title: _('Enable data cap'),
        });
        settings.bind('cap-enabled', enabled, 'active', Gio.SettingsBindFlags.DEFAULT);
        planGroup.add(enabled);

        const cap = spinRow({
            title: _('Data cap (GB)'),
            subtitle: _('Decimal gigabytes, the way most plans are sold.'),
            lower: 0,
            upper: 100000,
            step: 1,
            digits: 2,
        });
        cap.value = settings.get_int64('data-cap-bytes') / 1e9;
        cap.connect('notify::value', () => {
            const bytes = Math.max(0, Math.round(cap.value * 1e9));
            if (settings.get_int64('data-cap-bytes') !== bytes)
                settings.set_int64('data-cap-bytes', bytes);
        });
        settings.connect('changed::data-cap-bytes', () => {
            const value = settings.get_int64('data-cap-bytes') / 1e9;
            if (Math.abs(cap.value - value) > 1e-9)
                cap.value = value;
        });
        settings.bind('cap-enabled', cap, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        planGroup.add(cap);

        enabled.connect('notify::active', () => {
            if (enabled.active && settings.get_int64('data-cap-bytes') <= 0)
                settings.set_int64('data-cap-bytes', 10 * 1000 * 1000 * 1000);
        });

        const direction = directionRow(settings);
        settings.bind('cap-enabled', direction, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        planGroup.add(direction);

        const billingDay = spinRow({
            title: _('Billing day'),
            subtitle: _('Day of the month when the plan resets (1–28).'),
            lower: 1,
            upper: 28,
        });
        bindUint(settings, 'billing-day', billingDay);
        settings.bind('cap-enabled', billingDay, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        planGroup.add(billingDay);
        page.add(planGroup);

        const notifyGroup = new Adw.PreferencesGroup({
            title: _('Reminders'),
            description: _('Notifications appear in the GNOME message tray.'),
        });

        const thresholds = new Adw.SwitchRow({
            title: _('Warn when the data cap is nearly reached'),
            subtitle: _('Notifies once at the warning, critical and 100% levels each cycle.'),
        });
        settings.bind('notify-thresholds', thresholds, 'active', Gio.SettingsBindFlags.DEFAULT);
        notifyGroup.add(thresholds);

        const warning = spinRow({
            title: _('Warning threshold (%)'),
            lower: 1,
            upper: 100,
        });
        bindUint(settings, 'warn-threshold', warning);
        settings.bind('notify-thresholds', warning, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        notifyGroup.add(warning);

        const critical = spinRow({
            title: _('Critical threshold (%)'),
            lower: 1,
            upper: 100,
        });
        bindUint(settings, 'critical-threshold', critical);
        settings.bind('notify-thresholds', critical, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        notifyGroup.add(critical);

        const daily = new Adw.SwitchRow({
            title: _('Send a daily usage summary'),
        });
        settings.bind('notify-daily-summary', daily, 'active', Gio.SettingsBindFlags.DEFAULT);
        notifyGroup.add(daily);

        const dailyHour = spinRow({
            title: _('Daily summary hour'),
            subtitle: _('Local time, 0–23.'),
            lower: 0,
            upper: 23,
        });
        bindUint(settings, 'daily-summary-hour', dailyHour);
        settings.bind('notify-daily-summary', dailyHour, 'sensitive', Gio.SettingsBindFlags.DEFAULT);
        notifyGroup.add(dailyHour);

        const weekly = new Adw.SwitchRow({
            title: _('Send a weekly summary on Monday'),
        });
        settings.bind('notify-weekly-summary', weekly, 'active', Gio.SettingsBindFlags.DEFAULT);
        notifyGroup.add(weekly);
        page.add(notifyGroup);

        return page;
    }

    _historyPage(settings, window) {
        const page = new Adw.PreferencesPage({
            name: 'history',
            title: _('History'),
            icon_name: 'document-open-recent-symbolic',
        });

        const store = new UsageStore();

        const historyGroup = new Adw.PreferencesGroup({
            title: _('Stored usage'),
            description: _('Totals from the local statistics file.'),
        });

        const daysRow = infoRow(_('Recorded days'), '…');
        const lifetimeRow = infoRow(_('Lifetime download'), '…');
        const uploadRow = infoRow(_('Lifetime upload'), '…');
        const monthRow = infoRow(_('This month'), '…');
        const cycleRow = infoRow(_('Current plan cycle'), '…');
        historyGroup.add(daysRow.row);
        historyGroup.add(lifetimeRow.row);
        historyGroup.add(uploadRow.row);
        historyGroup.add(monthRow.row);
        historyGroup.add(cycleRow.row);
        page.add(historyGroup);

        store.load().then(() => {
            const lifetime = store.getLifetime();
            const month = store.getMonth();
            const cycleData = store.getCycle(new Date(),
                settings.get_uint('billing-day'));

            daysRow.label.text = String(store.getRecordedDays());
            lifetimeRow.label.text = formatBytes(lifetime.rx);
            uploadRow.label.text = formatBytes(lifetime.tx);
            monthRow.label.text = formatBytes(month.total);
            cycleRow.label.text =
                `${formatBytes(cycleData.total)} \u00b7 ${_('resets')} ` +
                `${formatDate(cycleData.cycle.nextStartKey)}`;
        }).catch(error => {
            console.warn(`NetMeter: could not load history: ${error.message}`);
        }).finally(() => {
            // Flush any pruning done while loading.
            store.destroy();
        });

        const resetGroup = new Adw.PreferencesGroup({
            title: _('Reset'),
            description: _('Deletes all recorded daily, weekly and monthly totals.'),
        });

        const resetRow = new Adw.ActionRow({
            title: _('Reset all statistics'),
            subtitle: _('This cannot be undone.'),
        });
        const resetButton = new Gtk.Button({
            label: _('Reset…'),
            valign: Gtk.Align.CENTER,
        });
        resetButton.add_css_class('destructive-action');
        resetButton.connect('clicked', () => this._confirmReset(window, settings));
        resetRow.add_suffix(resetButton);
        resetRow.activatable_widget = resetButton;
        resetGroup.add(resetRow);
        page.add(resetGroup);

        const aboutGroup = new Adw.PreferencesGroup({title: _('About')});
        const version = this.metadata?.['version-name'] ?? '1.0.0';
        aboutGroup.add(infoRow(_('Version'), version).row);
        aboutGroup.add(infoRow(_('Data file'), getDataPath()).row);
        page.add(aboutGroup);

        return page;
    }

    _confirmReset(window, settings) {
        const applyReset = async () => {
            try {
                const store = new UsageStore();
                await store.load();
                store.reset();
                store.destroy();
            } catch (error) {
                console.warn(`NetMeter: could not reset statistics: ${error.message}`);
            }

            const counter = settings.get_uint('reset-counter');
            settings.set_uint('reset-counter', (counter + 1) % 4294967295);

            if (Adw.Toast && window.add_toast) {
                window.add_toast(new Adw.Toast({
                    title: _('Statistics have been reset'),
                }));
            }
        };

        if (Adw.AlertDialog) {
            const dialog = new Adw.AlertDialog({
                heading: _('Reset all statistics?'),
                body: _('Daily, weekly, monthly and per-network totals will be deleted permanently.'),
                close_response: 'cancel',
                default_response: 'cancel',
            });
            dialog.add_response('cancel', _('Cancel'));
            dialog.add_response('reset', _('Reset'));
            dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
            dialog.connect('response', (_dialog, response) => {
                if (response === 'reset')
                    applyReset();
            });
            dialog.present(window);
            return;
        }

        const dialog = new Adw.MessageDialog({
            transient_for: window,
            modal: true,
            heading: _('Reset all statistics?'),
            body: _('Daily, weekly, monthly and per-network totals will be deleted permanently.'),
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('reset', _('Reset'));
        dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.connect('response', (_dialog, response) => {
            if (response === 'reset')
                applyReset();
        });
        dialog.present();
    }
}
