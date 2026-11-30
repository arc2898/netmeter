# NetMeter — GNOME Shell network usage monitor

NetMeter lives in the top bar and shows live download/upload speeds. Click it
for usage totals for **today**, **this week** and **this month**, a monthly
**data-cap progress bar**, the current **Wi-Fi / provider**, per-network usage,
and a detailed breakdown by interface and network.

It also sends reminders: data-cap warnings, an optional daily summary, a
weekly summary, and warnings when a metered network (for example a phone
hotspot) is used heavily.

<p align="center">
  <img src="screenshots/preview.png" alt="NetMeter in the GNOME Shell top bar" width="500">
</p>

![GNOME Shell 45–51](https://img.shields.io/badge/GNOME%20Shell-45--51-4a86cf)
![License MIT](https://img.shields.io/badge/license-MIT-green)

## Features

- Live download and upload speed in the panel, with compact units.
- Custom coloured download/upload icons in fixed-width slots, so the top bar
  does not jump or resize as speeds change.
- Optional **monochrome mode**: neutral symbolic panel icons and grey graph,
  progress and menu accents instead of the coloured ones.
- **Usage graph** in the menu: grouped daily download/upload bars for the last
  7–60 days.
- Daily, weekly and monthly download/upload totals.
- Monthly data plan with configurable cap, billing day and metered direction.
- Progress bar that changes colour as you approach the cap.
- Per-network usage by Wi-Fi SSID, Ethernet connection or mobile connection.
- Current network name, Wi-Fi signal strength and a **Metered** badge.
- Breakdown submenu: lifetime, per-interface and per-network totals.
- Reminders:
  - warning, critical and 100% data-cap notifications (once per cycle),
  - optional daily summary at a chosen hour,
  - optional weekly summary on Monday,
  - metered-network daily usage warning.
- History is stored locally and pruned automatically (400 days by default).
- NetworkManager integration, with a `/proc/net/route` fallback if needed.

## Requirements

- GNOME Shell 45 or newer (tested against GNOME Shell 51).
- NetworkManager for SSID, signal and metered detection. Usage counting still
  works without it.
- `glib-compile-schemas` (provided by GLib) for installing from source.

## Install from source

```bash
git clone https://github.com/arc2898/netmeter.git
cd netmeter
make install
```

`make install` builds the extension, copies it into
`~/.local/share/gnome-shell/extensions/`, and tries to enable it.

Then:

- **Wayland:** log out and back in.
- **X11:** press `Alt+F2`, type `r`, press Enter.
- Open the Extensions app and make sure **NetMeter** is enabled.

You can also build only:

```bash
make pack
# dist/netmeter@gnome-extensions.local.shell-extension.zip
```

and install the zip from the Extensions app, or with:

```bash
gnome-extensions install --force dist/netmeter@gnome-extensions.local.shell-extension.zip
```

## Settings

Open the menu and choose **Preferences**, or run:

```bash
gnome-extensions prefs netmeter@gnome-extensions.local
```

### General

| Setting | Meaning |
| --- | --- |
| Show NetMeter in the top bar | Hide the panel entry without stopping tracking. |
| Show download / upload speed | Choose which directions appear in the panel. |
| Monochrome icons | Use neutral symbolic icons instead of the coloured ones. |
| Show usage graph | Show recent daily download/upload bars in the menu. |
| Graph history | Number of days (7–60) plotted in the graph. |
| Sample interval | 1–10 seconds. One second is responsive; larger values use less CPU. |
| Ignored interfaces | Shell wildcards. Defaults skip loopback, VPN and container interfaces to avoid double counting. |
| Keep history | Days of daily records to retain. |
| Treat guessed metered networks as metered | NetworkManager marks many hotspots as “probably metered”. |
| Warn about heavy metered use | Enables the metered warning; set the MB/day threshold below it. |

### Data plan and reminders

- **Enable data cap** and set the cap in decimal GB (1 GB = 1,000,000,000
  bytes, the way most plans are sold).
- **Count against the cap:** both directions, download only, or upload only.
- **Billing day:** 1–28, so the reset date exists in every month.
- **Warning / critical thresholds:** percentages of the cap. Notifications
  are sent once per threshold per cycle.
- **Daily / weekly summaries:** choose the hour for the daily summary; the
  weekly summary is sent on Monday.

### History

Shows recorded days, lifetime totals, this month and the current plan cycle.
The **Reset all statistics** button clears all totals after confirmation.

## How counting works

NetMeter reads the cumulative byte counters from `/proc/net/dev` every sample
interval and stores only the deltas. Data is kept per local calendar day in:

```
~/.local/share/netmeter/stats.json
```

Each day record contains totals plus per-interface and per-network subtotals,
so weekly, monthly and per-provider views are derived without a separate
database.

Network attribution uses NetworkManager’s active device for each interface:

- Wi-Fi → `wifi:<SSID>`
- Ethernet → `ethernet:<connection name>`
- Mobile broadband → `mobile:<connection name>`
- Unknown → `iface:<interface>`

Loopback and the default list of virtual interfaces are ignored. VPN and
container traffic is therefore counted on the underlying physical interface,
which is what your provider meters.

Kernel counters reset on reboot. NetMeter remembers the boot ID and counter
values so a restart of the extension does not double count. If the extension
is disabled for a while, traffic during that period is counted when it is
re-enabled (still within the same boot).

## Development

```bash
make pack     # build the extension zip
make install  # build + install + try to enable
make test     # run the GLib/GJS logic tests
make clean
```

The test suite exercises date/billing-cycle math, formatting, the usage store
and reminder decisions without needing a running GNOME session.

## Uninstall

```bash
gnome-extensions disable netmeter@gnome-extensions.local
gnome-extensions uninstall netmeter@gnome-extensions.local
rm -rf ~/.local/share/netmeter
```

## Known limitations

- Traffic used before installing NetMeter cannot be recovered.
- Per-network totals attribute an interface’s traffic to the network that was
  active when the sample was taken. Switching networks between samples can
  move a small amount of traffic to the next network.
- Speeds are sampled, so very short bursts may be smoothed out.
- The data-cap feature is a local estimate, not a reading from your ISP.
- Counting multiple active interfaces adds them together for the panel speed.

## Credits

The panel download/upload icons come from
[Google Material Symbols](https://github.com/google/material-design-icons)
and are used under the Apache License 2.0 (see `icons/LICENSE`).

## License

MIT. See [LICENSE](LICENSE).
