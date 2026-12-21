# doimus-power-estimate

A local Doimus power estimator. It watches the lights, fans and speakers your
hub already exposes that do not report their own power, estimates their
instantaneous draw from state, and publishes a cumulative energy meter for
each one so the hub's existing energy and cost views treat them like any real
meter.

It owns no hardware, commands nothing and talks to no cloud.

## What it does

- Mirrors devices without their own `power`/`energy` reading:
  - **Lights** — off is 0 W; on scales with brightness (100% = configured max).
  - **Fans** — off is 0 W; on scales with speed (100% = configured max).
  - **Speakers** — fixed watts while on.
- Registers one **hidden virtual meter** per estimated device, publishing
  `power` (W) and cumulative `energy` (kWh). The hub's normal energy recording
  and cost calculation then apply.
- Integrates energy over time; a long gap (host sleep or plugin downtime) is
  capped at five minutes so it never invents hours of usage.
- Publishes a **Power Estimate** intelligence card with the current total
  estimated power, the number of estimated devices and a per-device list.
- State keys for automations: `on`, `status_text`, `estimated_power_w`,
  `estimated_energy_kwh`, `meters_count`, `details`.
- Energy counters and the master switch live in
  `$DOIMUS_DATA/doimus-power-estimate.json` (mode 0600).

## Setup

1. Install the plugin. It needs no credentials or configuration.
2. Open **Intelligence → Power Estimate** to see what is being estimated.
3. Optional: tune the watts or disable a device class in settings, or exclude
   individual devices under **Advanced**.

Estimated meters are hidden from the dashboard by default; they appear under
the dashboard's hidden accessories if you want to pin one.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Estimate lights | on | Estimate un-metered lights. |
| Light full-brightness watts | 10 | Watts at 100% brightness. |
| Estimate fans | on | Estimate un-metered fans. |
| Fan full-speed watts | 30 | Watts at full speed. |
| Estimate speakers | on | Estimate un-metered speakers. |
| Speaker watts when on | 10 | Watts while a speaker is on. |
| Integration interval (s) | 60 | How often power is integrated into energy. |
| Excluded devices | none | Device ids to leave out. |

## Limits

- Estimates use fixed device-class profiles, not measured models or learned
  curves. A 5 W LED and a 60 W bulb both use the same configured maximum.
- Only lights, fans and speakers are estimated. Switches, plugs, climate
  devices and anything already reporting power or energy are left alone.
- Integration stops while the plugin is paused or the hub is off; a gap is
  capped at five minutes.
- A meter for a device removed from the hub is set to 0 W and kept; the hub
  has no plugin-side delete-device call.
- Values are estimates for insight, not billing.

## Development

```bash
npm test
node --check index.js
```

## Credits

Power Estimate referred to [Powercalc](https://github.com/bramstroker/homeassistant-powercalc)
(MIT) as a starting reference and was extended for Doimus with hidden virtual
energy meters, class-based templates, gap-capped energy integration and a
plain-language Intelligence status card. The implementation was written
independently for the Doimus plugin SDK: no upstream source code or assets
were copied. See [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](LICENSE.md).
