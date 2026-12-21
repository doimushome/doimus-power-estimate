"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-power-estimate — read-only power estimation for un-metered devices. It
// mirrors lights, fans and speakers, derives instantaneous watts from their
// state, integrates a cumulative energy counter per device, and publishes a
// hidden virtual meter for each one. The hub's existing energy tables and cost
// calculation then treat those meters like any real meter.

const STATUS_ID = "doimus-power-estimate";
const DATA_FILE = "doimus-power-estimate.json";
const MAX_GAP_MS = 5 * 60 * 1000;
const ENERGY_PRECISION = 6;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "estimated_power_w", label: "Estimated power", unit: "W" },
        { type: "value", key: "meters_count", label: "Estimated devices" },
        { type: "value", key: "details", label: "Device estimates", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Power Estimate] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function loadData() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : true,
      meters: saved.meters && typeof saved.meters === "object" ? saved.meters : {},
    };
  } catch {
    return { enabled: true, meters: {} };
  }
}

function saveData(data) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist energy estimates: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n, places) {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const list = Array.isArray(cfg.excludedDevices) ? cfg.excludedDevices : [];
  return {
    lights: cfg.estimate_lights !== false,
    lightMaxWatts: clamp(num(cfg.light_max_watts, 10), 1, 200),
    fans: cfg.estimate_fans !== false,
    fanMaxWatts: clamp(num(cfg.fan_full_speed_watts, 30), 1, 500),
    speakers: cfg.estimate_speakers !== false,
    speakerWatts: clamp(num(cfg.speaker_watts, 10), 1, 200),
    intervalMs: clamp(num(cfg.interval_seconds, 60), 10, 600) * 1000,
    excluded: new Set(list.map((v) => String(v).trim()).filter(Boolean)),
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", capabilities: [], state: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function hasOwnMetering(entry) {
  if (entry.capabilities.includes("power") || entry.capabilities.includes("energy")) return true;
  return entry.state.power !== undefined || entry.state.energy !== undefined;
}

// Device class -> estimator. Only classes with a well-understood draw are
// estimated by default; a device that reports its own power is never guessed.
function profileFor(entry, cfg) {
  if (!entry || entry.virtual || cfg.excluded.has(entry.id)) return null;
  if (hasOwnMetering(entry)) return null;
  if (!entry.capabilities.includes("on")) return null;
  if (entry.type === "light" && cfg.lights) {
    return { kind: "light", maxWatts: cfg.lightMaxWatts, scaleKey: "brightness" };
  }
  if (entry.type === "fan" && cfg.fans) {
    return { kind: "fan", maxWatts: cfg.fanMaxWatts, scaleKey: "rotation_speed" };
  }
  if (entry.type === "speaker" && cfg.speakers) {
    return { kind: "speaker", maxWatts: cfg.speakerWatts, scaleKey: null };
  }
  return null;
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function wattsFor(entry, profile) {
  if (!truthyOn(entry.state.on)) return 0;
  if (!profile.scaleKey) return profile.maxWatts;
  const scale = num(entry.state[profile.scaleKey], null);
  if (scale === null) return profile.maxWatts;
  return profile.maxWatts * (clamp(scale, 0, 100) / 100);
}

function meterIdFor(sourceId) {
  return `powerestimate-${sourceId}`;
}

function labelFor(entry) {
  return entry.name || entry.id;
}

function ensureMeter(current, entry, profile) {
  let meter = current.meters.get(entry.id);
  if (!meter) {
    const saved = current.data.meters[entry.id];
    meter = {
      sourceId: entry.id,
      meterId: meterIdFor(entry.id),
      energyKwh: saved && Number.isFinite(Number(saved.energyKwh)) ? Number(saved.energyKwh) : 0,
      watts: 0,
      lastPower: null,
      lastEnergy: null,
      profile,
      registered: false,
    };
    current.meters.set(entry.id, meter);
  }
  meter.profile = profile;
  return meter;
}

function registerMeter(current, entry, meter, watts) {
  const statePatch = { power: round(watts, 1), energy: round(meter.energyKwh, ENERGY_PRECISION) };
  current.api.registerDevice({
    id: meter.meterId,
    name: `${labelFor(entry)} power`,
    type: "meter",
    capabilities: ["power", "energy"],
    state: statePatch,
    metadata: {
      virtual: true,
      hidden: true,
      icon: "electric",
      estimated: true,
      source_device_id: entry.id,
    },
  });
  meter.registered = true;
  meter.lastPower = statePatch.power;
  meter.lastEnergy = statePatch.energy;
}

function publishMeter(current, meter, watts) {
  const power = round(watts, 1);
  const energy = round(meter.energyKwh, ENERGY_PRECISION);
  if (meter.lastPower === power && meter.lastEnergy === energy) return;
  current.api.updateDeviceState(meter.meterId, { power, energy });
  meter.lastPower = power;
  meter.lastEnergy = energy;
}

function viewFor(current) {
  const items = [];
  let totalWatts = 0;
  let totalEnergy = 0;
  for (const meter of current.meters.values()) {
    const entry = current.mirror.get(meter.sourceId);
    if (!entry || !meter.profile) continue;
    items.push({
      meter,
      entry,
      watts: meter.watts,
      label: labelFor(entry),
    });
    totalWatts += meter.watts;
    totalEnergy += meter.energyKwh;
  }
  items.sort((a, b) => b.watts - a.watts || a.label.localeCompare(b.label));
  return { items, totalWatts, totalEnergy };
}

function subtitleFor(current, view) {
  if (!current.enabled) return "Paused — power estimation is off";
  if (!view.items.length) return "No un-metered lights, fans or speakers found";
  const count = view.items.length;
  return `${count} device${count === 1 ? "" : "s"} estimated — ${Math.round(view.totalWatts)} W now`;
}

function statusTextFor(current, view) {
  if (!current.enabled) return "Power estimation paused";
  if (!view.items.length) return "Waiting for un-metered devices";
  return `Estimating ${Math.round(view.totalWatts)} W across ${view.items.length} device${view.items.length === 1 ? "" : "s"}`;
}

function detailsFor(view) {
  if (!view.items.length) return "No un-metered lights, fans or speakers found yet.";
  return view.items
    .map((item) =>
      `${item.label}: ${round(item.watts, 1)} W · ${round(item.meter.energyKwh, 3)} kWh`)
    .join("\n");
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Power Estimate",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "bolt",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function statusPatch(current, view) {
  return {
    on: current.enabled,
    status_text: statusTextFor(current, view),
    estimated_power_w: round(view.totalWatts, 1),
    estimated_energy_kwh: round(view.totalEnergy, 3),
    meters_count: view.items.length,
    details: detailsFor(view),
  };
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const at = nowMs();
  const deltaMs = clamp(at - current.lastTickAt, 0, MAX_GAP_MS);
  current.lastTickAt = at;

  const active = new Set();
  let energyChanged = false;
  for (const entry of current.mirror.values()) {
    const profile = profileFor(entry, current.cfg);
    if (!profile) continue;
    active.add(entry.id);
    const meter = ensureMeter(current, entry, profile);
    let watts = current.enabled ? wattsFor(entry, profile) : 0;
    meter.watts = watts;
    if (current.enabled && watts > 0 && deltaMs > 0) {
      meter.energyKwh += (watts * deltaMs) / 3_600_000_000;
      current.data.meters[entry.id] = { energyKwh: meter.energyKwh };
      energyChanged = true;
    }
    if (!meter.registered) {
      registerMeter(current, entry, meter, watts);
    } else {
      publishMeter(current, meter, watts);
    }
  }

  for (const meter of current.meters.values()) {
    if (active.has(meter.sourceId) || meter.watts === 0) continue;
    meter.watts = 0;
    if (!meter.registered) continue;
    publishMeter(current, meter, 0);
  }

  if (energyChanged) saveData(current.data);

  const view = viewFor(current);
  const patch = statusPatch(current, view);
  current.api.updateDeviceState(STATUS_ID, patch);
  const subtitle = subtitleFor(current, view);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  const data = loadData();
  state = {
    api,
    cfg,
    data,
    enabled: data.enabled,
    mirror: new Map(),
    meters: new Map(),
    subtitle: null,
    lastTickAt: nowMs(),
    disposers: [],
    stopped: false,
    timer: null,
  };

  const initialView = { items: [], totalWatts: 0, totalEnergy: 0 };
  const initialPatch = statusPatch(state, initialView);
  state.api.registerDevice(statusDevice(
    initialPatch,
    state.enabled ? "No un-metered lights, fans or speakers found" : "Paused — power estimation is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      current.data.enabled = current.enabled;
      saveData(current.data);
      current.lastTickAt = nowMs();
      evaluate(current);
      log("info", current.enabled ? "Power estimation enabled from the app" : "Power estimation paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) {
        return { ok: false, message: "Power estimation is paused — switch it on first." };
      }
      const view = viewFor(current);
      if (!view.items.length) {
        return {
          ok: false,
          message: "No un-metered lights, fans or speakers found yet. Check the hub's device list.",
        };
      }
      return {
        ok: true,
        message: `Estimating ${Math.round(view.totalWatts)} W across ${view.items.length} device${view.items.length === 1 ? "" : "s"}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped) return;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (profileFor(entry, current.cfg) || current.meters.has(entry.id)) evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
  if (state) state.lastTickAt = nowMs();
}
function __status() {
  if (!state) return null;
  return { mirrored: state.mirror.size, meters: state.meters.size, enabled: state.enabled };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
