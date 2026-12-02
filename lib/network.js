// SPDX-License-Identifier: MIT

import NM from 'gi://NM';

import {readTextFileAsync} from './io.js';

const TYPE_ICONS = {
    wifi: 'network-wireless-symbolic',
    ethernet: 'network-wired-symbolic',
    mobile: 'network-cellular-symbolic',
    bluetooth: 'network-wireless-symbolic',
    other: 'network-transmit-receive-symbolic',
};

const TYPE_LABELS = {
    wifi: 'Wi-Fi',
    ethernet: 'Ethernet',
    mobile: 'Mobile data',
    bluetooth: 'Bluetooth',
    other: 'Network',
};

const PRIORITY = {
    wifi: 0,
    ethernet: 1,
    mobile: 2,
    bluetooth: 3,
    other: 4,
};

function ssidToString(bytes) {
    if (!bytes)
        return '';
    try {
        return NM.utils_ssid_to_utf8(bytes.get_data());
    } catch {
        try {
            return new TextDecoder().decode(bytes.get_data());
        } catch {
            return '';
        }
    }
}

export function describeNetworkKey(key) {
    if (!key)
        return '';
    const colon = key.indexOf(':');
    if (colon < 0)
        return key;
    const type = key.slice(0, colon);
    const name = key.slice(colon + 1);
    return name || TYPE_LABELS[type] || key;
}

export function networkKeyType(key) {
    const colon = key?.indexOf(':') ?? -1;
    return colon < 0 ? 'other' : key.slice(0, colon);
}

async function defaultRouteInterface() {
    try {
        const contents = await readTextFileAsync('/proc/net/route');
        if (contents === null)
            return null;
        const lines = contents.split('\n').slice(1);
        for (const line of lines) {
            const fields = line.trim().split(/\s+/);
            if (fields.length < 8)
                continue;
            if (fields[1] === '00000000' && fields[7] === '00000000')
                return fields[0];
        }
    } catch {
        // ignore
    }
    return null;
}

/**
 * Tracks the active NetworkManager devices and describes the network each
 * interface is using. Falls back to /proc/net/route when NetworkManager is
 * unavailable.
 */
export class NetworkMonitor {
    constructor({settings, onChange} = {}) {
        this._settings = settings;
        this._onChange = onChange ?? (() => {});
        this._client = null;
        this._clientSignal = 0;
        this._networks = new Map();
        this._primary = null;
        this._signature = '';
        this._fallbackBusy = false;
        this._destroyed = false;

        try {
            this._client = NM.Client.new(null);
            this._clientSignal = this._client.connect(
                'notify::active-connections',
                () => this.refresh());
        } catch (error) {
            console.warn(`NetMeter: NetworkManager is unavailable: ${error.message}`);
            this._client = null;
        }

        this.refresh();
    }

    get networks() {
        return this._networks;
    }

    get primary() {
        return this._primary;
    }

    lookup(key) {
        for (const info of this._networks.values()) {
            if (info.key === key)
                return info;
        }
        return null;
    }

    refresh() {
        if (!this._client) {
            this._refreshFallback();
            return;
        }

        const candidates = [];
        try {
            for (const device of this._client.get_devices()) {
                const info = this._describeDevice(device);
                if (info)
                    candidates.push(info);
            }
        } catch (error) {
            console.warn(`NetMeter: could not read NetworkManager devices: ${error.message}`);
        }

        candidates.sort((a, b) =>
            (PRIORITY[a.type] ?? 9) - (PRIORITY[b.type] ?? 9) ||
            a.iface.localeCompare(b.iface));

        const networks = new Map();
        for (const info of candidates) {
            if (!networks.has(info.iface))
                networks.set(info.iface, info);
        }

        this._setNetworks(networks, candidates[0] ?? null);
    }

    async _refreshFallback() {
        if (this._fallbackBusy || this._destroyed)
            return;
        this._fallbackBusy = true;
        try {
            const networks = new Map();
            const iface = await defaultRouteInterface();
            if (this._destroyed)
                return;
            if (iface) {
                networks.set(iface, {
                    iface,
                    key: `iface:${iface}`,
                    name: iface,
                    type: 'other',
                    icon: TYPE_ICONS.other,
                    signal: null,
                    metered: false,
                });
            }
            this._setNetworks(networks, networks.values().next().value ?? null);
        } finally {
            this._fallbackBusy = false;
        }
    }

    _describeDevice(device) {
        const type = device.get_device_type();
        const activated = device.get_state?.() === NM.DeviceState.ACTIVATED;
        if (!activated)
            return null;

        const iface = device.get_iface?.();
        if (!iface)
            return null;

        let kind = null;
        if (type === NM.DeviceType.WIFI)
            kind = 'wifi';
        else if (type === NM.DeviceType.ETHERNET)
            kind = 'ethernet';
        else if (type === NM.DeviceType.MODEM)
            kind = 'mobile';
        else if (type === NM.DeviceType.BLUETOOTH)
            kind = 'bluetooth';
        else
            return null;

        const activeConnection = device.get_active_connection?.();
        let name = activeConnection?.get_id?.() ?? iface;
        let signal = null;

        if (kind === 'wifi') {
            const ap = device.get_active_access_point?.();
            const ssid = ssidToString(ap?.get_ssid?.());
            if (ssid)
                name = ssid;
            if (ap?.get_strength)
                signal = ap.get_strength();
        }

        if (kind === 'mobile')
            name = activeConnection?.get_id?.() ?? 'Mobile broadband';

        const meteredValue = device.get_metered?.();
        const treatGuess = this._settings?.get_boolean('consider-guess-metered') ?? true;
        const metered =
            meteredValue === NM.Metered.YES ||
            (treatGuess && meteredValue === NM.Metered.GUESS_YES);

        return {
            iface,
            key: `${kind}:${name}`,
            name,
            type: kind,
            icon: TYPE_ICONS[kind] ?? TYPE_ICONS.other,
            signal,
            metered,
        };
    }

    _setNetworks(networks, primary) {
        const signature = JSON.stringify([...networks.values()].map(info => [
            info.iface,
            info.key,
            info.name,
            info.type,
            info.signal,
            info.metered,
        ]));

        this._networks = networks;
        this._primary = primary;

        if (signature !== this._signature) {
            this._signature = signature;
            this._onChange(primary, networks);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._client && this._clientSignal) {
            this._client.disconnect(this._clientSignal);
            this._clientSignal = 0;
        }
        this._client = null;
        this._networks = new Map();
        this._primary = null;
    }
}
