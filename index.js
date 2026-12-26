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
const BASELINE_MIN_SAMPLES = 30;
const BASELINE_MAX_NIGHTS = 14;
const BASELINE_WINDOW_NIGHTS = 7;
const BASELINE_LOW_QUARTER = 0.25;
const BASELINE_SAMPLE_GAP_MS = 30 * 1000;
const BASELINE_MAX_SAMPLES = 2000;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "estimated_power_w", label: "Estimated power", unit: "W" },
        { type: "value", key: "meters_count", label: "Estimated devices" },
        { type: "value", key: "details", label: "Details", format: "long_text" },
      ],
    },
    {
      title: "Night baseline",
      rows: [
        { type: "value", key: "baseline_w", label: "Night baseline", unit: "W" },
        { type: "value", key: "baseline_window", label: "Quiet window" },
        { type: "value", key: "baseline_meter", label: "Meter" },
        { type: "value", key: "baseline_appliances", label: "Always on at night" },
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
    const nights = Array.isArray(saved.nights)
      ? saved.nights
          .filter((n) => n && typeof n.date === "string" && Number.isFinite(Number(n.baselineW)))
          .map((n) => ({
            date: n.date,
            baselineW: Number(n.baselineW),
            avgW: Number.isFinite(Number(n.avgW)) ? Number(n.avgW) : Number(n.baselineW),
            minW: Number.isFinite(Number(n.minW)) ? Number(n.minW) : Number(n.baselineW),
            samples: Number.isFinite(Number(n.samples)) ? Number(n.samples) : 0,
          }))
      : [];
    const night =
      saved.night && typeof saved.night.key === "string" && Array.isArray(saved.night.samples)
        ? {
            key: saved.night.key,
            samples: saved.night.samples.map(Number).filter(Number.isFinite),
          }
        : null;
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : true,
      meters: saved.meters && typeof saved.meters === "object" ? saved.meters : {},
      nights,
      night,
    };
  } catch {
    return { enabled: true, meters: {}, nights: [], night: null };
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

function defaultTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const list = Array.isArray(cfg.excludedDevices) ? cfg.excludedDevices : [];
  const applianceList = Array.isArray(cfg.always_on_appliances) ? cfg.always_on_appliances : [];
  const appliances = [...new Set(applianceList.map((v) => String(v).trim()).filter(Boolean))];
  return {
    lights: cfg.estimate_lights !== false,
    lightMaxWatts: clamp(num(cfg.light_max_watts, 10), 1, 200),
    fans: cfg.estimate_fans !== false,
    fanMaxWatts: clamp(num(cfg.fan_full_speed_watts, 30), 1, 500),
    speakers: cfg.estimate_speakers !== false,
    speakerWatts: clamp(num(cfg.speaker_watts, 10), 1, 200),
    intervalMs: clamp(num(cfg.interval_seconds, 60), 10, 600) * 1000,
    excluded: new Set(list.map((v) => String(v).trim()).filter(Boolean)),
    houseMeter: String(cfg.house_meter || "").trim(),
    nightStartHour: clamp(Math.round(num(cfg.night_start_hour, 1)), 0, 23),
    nightEndHour: clamp(Math.round(num(cfg.night_end_hour, 6)), 0, 23),
    timezone: String(cfg.timezone || "").trim() || defaultTimezone(),
    appliances,
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false, kind: "", role: "" };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (device.metadata && device.metadata.kind !== undefined) {
    entry.kind = String(device.metadata.kind);
  }
  if (device.metadata) {
    const role =
      device.metadata.energy_role !== undefined ? device.metadata.energy_role : device.metadata.role;
    if (role !== undefined) entry.role = String(role);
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

function labelFor(entry) {
  return entry.name || entry.id;
}

// ── night baseline ───────────────────────────────────────────────────────────
// The whole-home meter (e.g. a plug on the main line) is sampled through the
// quiet night window. Each night's floor — the average of the lowest quarter of
// its readings, so fridge cycles and spikes don't lift it — is stored, and the
// published baseline is the median of the last seven nights. Once a baseline
// exists the card asks what stays connected overnight; the answer named here is
// the config list always_on_appliances.

function numericFrom(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function powerOf(entry) {
  return entry && entry.state ? numericFrom(entry.state.power) : null;
}

function energyOf(entry) {
  return entry && entry.state ? numericFrom(entry.state.energy) : null;
}

function isHouseMeterCandidate(entry) {
  if (!entry || entry.virtual || entry.kind === "intelligence") return false;
  if (entry.role === "production") return false;
  return powerOf(entry) !== null;
}

function houseMeterCandidates(mirror) {
  const list = [];
  for (const entry of mirror.values()) {
    if (!isHouseMeterCandidate(entry)) continue;
    list.push({ entry, watts: powerOf(entry), energy: energyOf(entry) });
  }
  list.sort(
    (a, b) =>
      (b.energy ?? -1) - (a.energy ?? -1) ||
      labelFor(a.entry).localeCompare(labelFor(b.entry))
  );
  return list;
}

function pickHouseMeter(current) {
  if (current.cfg.houseMeter) {
    const entry = current.mirror.get(current.cfg.houseMeter);
    return entry && isHouseMeterCandidate(entry) ? { entry, auto: false } : null;
  }
  const list = houseMeterCandidates(current.mirror);
  return list.length ? { entry: list[0].entry, auto: true } : null;
}

function localParts(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const pick = (type) => parts.find((p) => p.type === type).value;
    const hour = Number(pick("hour")) % 24;
    return {
      date: `${pick("year")}-${pick("month")}-${pick("day")}`,
      minutes: hour * 60 + Number(pick("minute")),
    };
  } catch {
    const d = new Date(now);
    return {
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      minutes: d.getHours() * 60 + d.getMinutes(),
    };
  }
}

function previousDate(date) {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) - 86400000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

function nightWindowAt(now, cfg) {
  const { date, minutes } = localParts(now, cfg.timezone);
  const start = cfg.nightStartHour * 60;
  const end = cfg.nightEndHour * 60;
  if (start === end) return { key: date, inWindow: false };
  const wraps = start > end;
  const inWindow = wraps ? minutes >= start || minutes < end : minutes >= start && minutes < end;
  const key = wraps && minutes < end ? previousDate(date) : date;
  return { key, inWindow };
}

function windowLabel(cfg) {
  const hour = (h) => `${String(h).padStart(2, "0")}:00`;
  return `${hour(cfg.nightStartHour)}–${hour(cfg.nightEndHour)}`;
}

function rollingBaseline(nights) {
  const recent = nights
    .slice(-BASELINE_WINDOW_NIGHTS)
    .map((n) => n && n.baselineW)
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!recent.length) return null;
  const mid = Math.floor(recent.length / 2);
  return recent.length % 2 ? recent[mid] : (recent[mid - 1] + recent[mid]) / 2;
}

function baselineView(current) {
  const nights = Array.isArray(current.data.nights) ? current.data.nights : [];
  return {
    baselineW: rollingBaseline(nights),
    last: nights.length ? nights[nights.length - 1] : null,
    nightsCount: nights.length,
    meter: pickHouseMeter(current),
  };
}

function finalizeNight(current) {
  const night = current.night;
  current.night = null;
  if (!night || !Array.isArray(night.samples) || !night.samples.length) {
    current.data.night = null;
    return;
  }
  delete current.data.night;
  if (night.samples.length < BASELINE_MIN_SAMPLES) {
    saveData(current.data);
    return;
  }
  const sorted = night.samples.slice().sort((a, b) => a - b);
  const lowCount = Math.max(1, Math.round(sorted.length * BASELINE_LOW_QUARTER));
  let lowSum = 0;
  for (let i = 0; i < lowCount; i++) lowSum += sorted[i];
  let total = 0;
  for (const value of sorted) total += value;
  const record = {
    date: night.key,
    baselineW: round(lowSum / lowCount, 1),
    avgW: round(total / sorted.length, 1),
    minW: round(sorted[0], 1),
    samples: sorted.length,
  };
  const nights = (current.data.nights || []).filter((n) => n && n.date !== record.date);
  nights.push(record);
  current.data.nights = nights.slice(-BASELINE_MAX_NIGHTS);
  saveData(current.data);
  log(
    "info",
    `Night baseline ${record.date}: ${record.baselineW} W (lowest ${lowCount} of ${record.samples} samples, avg ${record.avgW} W)`
  );
}

function sampleNight(current, at) {
  if (!current.enabled) return;
  const window = nightWindowAt(at, current.cfg);
  if (!window.inWindow) {
    if (current.night) finalizeNight(current);
    return;
  }
  const picked = pickHouseMeter(current);
  if (!picked) return;
  const entry = picked.entry;
  if (entry.state.online === false) return;
  if (
    current.night &&
    current.night.key === window.key &&
    at - current.night.lastAt < BASELINE_SAMPLE_GAP_MS
  ) {
    return;
  }
  const watts = powerOf(entry);
  if (watts === null || watts < 0) return;
  if (!current.night || current.night.key !== window.key) {
    if (current.night) finalizeNight(current);
    current.night = { key: window.key, lastAt: 0, samples: [] };
  }
  current.night.samples.push(round(watts, 1));
  if (current.night.samples.length > BASELINE_MAX_SAMPLES) current.night.samples.shift();
  current.night.lastAt = at;
  current.data.night = { key: current.night.key, samples: current.night.samples.slice() };
  saveData(current.data);
}

function ensureMeter(current, entry, profile) {
  let meter = current.meters.get(entry.id);
  if (!meter) {
    const saved = current.data.meters[entry.id];
    meter = {
      sourceId: entry.id,
      meterId: `powerestimate-${entry.id}`,
      energyKwh: num(saved && saved.energyKwh, 0),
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
    items.push({ meter, watts: meter.watts, label: labelFor(entry) });
    totalWatts += meter.watts;
    totalEnergy += meter.energyKwh;
  }
  items.sort((a, b) => b.watts - a.watts || a.label.localeCompare(b.label));
  return { items, totalWatts, totalEnergy };
}

function subtitleFor(current, view, base) {
  if (!current.enabled) return "Paused — power estimation is off";
  const resolvedBase = base || baselineView(current);
  if (resolvedBase.baselineW !== null) {
    const watts = Math.round(resolvedBase.baselineW);
    if (current.cfg.appliances.length) {
      return `Night baseline ${watts} W — ${current.cfg.appliances.slice(0, 3).join(", ")}`;
    }
    return `Night baseline ${watts} W — what's always on?`;
  }
  if (!view.items.length) return "No un-metered lights, fans or speakers found";
  const count = view.items.length;
  return `${count} device${count === 1 ? "" : "s"} estimated — ${Math.round(view.totalWatts)} W now`;
}

function statusTextFor(current, view) {
  if (!current.enabled) return "Power estimation paused";
  if (!view.items.length) return "Waiting for un-metered devices";
  return `Estimating ${Math.round(view.totalWatts)} W across ${view.items.length} device${view.items.length === 1 ? "" : "s"}`;
}

function detailsFor(current, view, base) {
  const lines = [];
  if (view.items.length) {
    for (const item of view.items) {
      lines.push(`${item.label}: ${round(item.watts, 1)} W · ${round(item.meter.energyKwh, 3)} kWh`);
    }
  } else {
    lines.push("No un-metered lights, fans or speakers found yet.");
  }
  if (base.baselineW !== null) {
    lines.push(`Night baseline: ${Math.round(base.baselineW)} W (${windowLabel(current.cfg)})`);
    if (base.last) lines.push(`Last night: ${Math.round(base.last.baselineW)} W on ${base.last.date}`);
    if (current.cfg.appliances.length) {
      lines.push(`Always on at night: ${current.cfg.appliances.join(", ")}`);
    } else {
      lines.push("Always on at night: not set — add what stays connected in Configure.");
    }
  } else if (base.meter) {
    lines.push(`Night baseline: learning — needs one full night (${windowLabel(current.cfg)}).`);
  } else {
    lines.push("Night baseline: no whole-home power meter found — pick one in Configure.");
  }
  return lines.join("\n");
}

function baselinePatch(current, base) {
  const watts = base.baselineW;
  const appliances = current.cfg.appliances;
  let meterText = "No meter found — pick one in Configure";
  if (base.meter) {
    meterText = `${labelFor(base.meter.entry)}${base.meter.auto ? " (auto)" : ""}`;
  }
  let appliancesText = "";
  if (appliances.length) appliancesText = appliances.join(", ");
  else if (watts !== null) appliancesText = "Not set — add in Configure";
  return {
    baseline_w: watts === null ? "" : round(watts, 1),
    baseline_window: windowLabel(current.cfg),
    baseline_meter: meterText,
    baseline_appliances: appliancesText,
  };
}

function discoverCandidates(current, params) {
  if (!current) return { candidates: [], message: "Plugin is not running." };
  const kind = params && params.kind !== undefined ? String(params.kind) : "";
  if (kind && kind !== "house_meter") {
    return { candidates: [], message: `Unknown discovery kind: ${kind}` };
  }
  const candidates = houseMeterCandidates(current.mirror).map(({ entry, watts }) => ({
    value: entry.id,
    label: [labelFor(entry), entry.room, `${Math.round(watts)} W`].filter(Boolean).join(" · "),
  }));
  if (!candidates.length) {
    return { candidates: [], message: "No devices reporting power found on the hub yet." };
  }
  return { candidates };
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

function statusPatch(current, view, base) {
  return {
    on: current.enabled,
    status_text: statusTextFor(current, view),
    estimated_power_w: round(view.totalWatts, 1),
    estimated_energy_kwh: round(view.totalEnergy, 3),
    meters_count: view.items.length,
    details: detailsFor(current, view, base),
    ...baselinePatch(current, base),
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

  sampleNight(current, at);

  const view = viewFor(current);
  const base = baselineView(current);
  const patch = statusPatch(current, view, base);
  current.api.updateDeviceState(STATUS_ID, patch);
  const subtitle = subtitleFor(current, view, base);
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
  const restoredNight =
    data.night && Array.isArray(data.night.samples) && data.night.samples.length
      ? { key: data.night.key, lastAt: 0, samples: data.night.samples.slice() }
      : null;
  state = {
    api,
    cfg,
    data,
    enabled: data.enabled,
    mirror: new Map(),
    meters: new Map(),
    night: restoredNight,
    subtitle: null,
    lastTickAt: nowMs(),
    disposers: [],
    stopped: false,
    timer: null,
  };

  const initialView = { items: [], totalWatts: 0, totalEnergy: 0 };
  const initialBase = baselineView(state);
  state.api.registerDevice(
    statusDevice(
      statusPatch(state, initialView, initialBase),
      subtitleFor(state, initialView, initialBase)
    ),
  );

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
    api.onAction((action, params) => {
      const current = state;
      if (action === "discover") return discoverCandidates(current, params);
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
      let message = `Estimating ${Math.round(view.totalWatts)} W across ${view.items.length} device${view.items.length === 1 ? "" : "s"}.`;
      const base = baselineView(current);
      if (base.baselineW !== null) {
        message += ` Night baseline ${Math.round(base.baselineW)} W`;
        message += current.cfg.appliances.length
          ? ` (${current.cfg.appliances.join(", ")}).`
          : " — what's always on at night?";
      }
      return { ok: true, message };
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
  return { meters: state.meters.size };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
