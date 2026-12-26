"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-power-estimate";
const T0 = Date.UTC(2026, 11, 20, 9, 0, 0);

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "powerestimate-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    writes: [],
    disposed: 0,
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (...args) => h.writes.push(args),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  h.device = (id) => h.registered.filter((d) => d.id === id).pop();
  h.lastState = (id) => h.updates.filter((u) => u.id === id).pop()?.state;
  return h;
}

function device(id, type, state, capabilities) {
  return {
    id,
    name: id,
    type,
    room: "Living room",
    plugin_id: "test",
    capabilities: capabilities || ["on", ...(state.brightness !== undefined ? ["brightness"] : []),
      ...(state.rotation_speed !== undefined ? ["rotation_speed"] : [])],
    state,
  };
}

function outlet(id, power, energy, name = "Contatore", room = "Laundry") {
  return {
    id,
    name,
    type: "outlet",
    room,
    plugin_id: "test",
    capabilities: ["on", "power", "energy"],
    state: { on: true, power, energy },
  };
}

function boot(config = {}, devices = []) {
  freshDataDir();
  const h = harness(config, devices);
  plugin.start(config, h.api);
  plugin.__setNow(() => T0);
  return h;
}

describe("virtual card and meters", () => {
  test("registers one intelligence card, hidden meters, and never writes devices", () => {
    const h = boot({}, [
      device("lamp-1", "light", { on: true, brightness: 50 }),
      device("fan-1", "fan", { on: false, rotation_speed: 80 }),
    ]);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    const rows = card.metadata.ui.sections[0].rows;
    assert.deepStrictEqual(rows.map((r) => [r.type, r.key]), [
      ["value", "status_text"],
      ["value", "estimated_power_w"],
      ["value", "meters_count"],
      ["value", "details"],
    ]);
    assert.strictEqual(rows[3].format, "long_text");

    const meter = h.device("powerestimate-lamp-1");
    assert.strictEqual(meter.type, "meter");
    assert.deepStrictEqual(meter.capabilities, ["power", "energy"]);
    assert.strictEqual(meter.metadata.virtual, true);
    assert.strictEqual(meter.metadata.hidden, true);
    assert.strictEqual(meter.metadata.estimated, true);
    assert.strictEqual(meter.state.power, 5);
    assert.strictEqual(meter.state.energy, 0);
    assert.strictEqual(h.device("powerestimate-fan-1").state.power, 0);
    assert.deepStrictEqual(h.writes, []);
    assert.strictEqual(h.subscribed, 1);
  });

  test("status card sums the estimated power and lists devices", () => {
    const h = boot({}, [
      device("lamp-1", "light", { on: true, brightness: 50 }),
      device("speaker-1", "speaker", { on: true }),
    ]);
    const status = h.status();
    assert.strictEqual(status.estimated_power_w, 15);
    assert.strictEqual(status.meters_count, 2);
    assert.strictEqual(status.status_text, "Estimating 15 W across 2 devices");
    assert.strictEqual(h.subtitle(), "2 devices estimated — 15 W now");
    assert.match(status.details, /lamp-1: 5 W · 0 kWh/);
    assert.match(status.details, /speaker-1: 10 W · 0 kWh/);
  });
});

describe("estimation", () => {
  test("lights scale with brightness, fans with speed, speakers use their fixed watts", () => {
    const h = boot(
      { light_max_watts: 20, fan_full_speed_watts: 40, speaker_watts: 8 },
      [
        device("lamp-1", "light", { on: true, brightness: 25 }),
        device("lamp-2", "light", { on: true }),
        device("fan-1", "fan", { on: true, rotation_speed: 50 }),
        device("speaker-1", "speaker", { on: true }),
        device("lamp-off", "light", { on: false, brightness: 100 }),
      ],
    );
    assert.strictEqual(h.device("powerestimate-lamp-1").state.power, 5);
    assert.strictEqual(h.device("powerestimate-lamp-2").state.power, 20);
    assert.strictEqual(h.device("powerestimate-fan-1").state.power, 20);
    assert.strictEqual(h.device("powerestimate-speaker-1").state.power, 8);
    assert.strictEqual(h.device("powerestimate-lamp-off").state.power, 0);
  });

  test("integrates energy over time and caps a long gap at five minutes", () => {
    let now = T0;
    const h = boot({ light_max_watts: 100 }, [
      device("lamp-1", "light", { on: true, brightness: 100 }),
    ]);
    plugin.__setNow(() => now);

    now += 5 * 60 * 1000; // 100 W for 5 min = 0.008333 kWh
    plugin.__tick();
    assert.strictEqual(h.lastState("powerestimate-lamp-1").power, 100);
    assert.strictEqual(h.lastState("powerestimate-lamp-1").energy, 0.008333);

    now += 60 * 60 * 1000; // a long gap only credits 5 minutes
    plugin.__tick();
    assert.strictEqual(h.lastState("powerestimate-lamp-1").energy, 0.016667);
  });

  test("a live state event changes estimated power immediately", () => {
    const h = boot({}, [device("lamp-1", "light", { on: true, brightness: 100 })]);
    assert.strictEqual(h.status().estimated_power_w, 10);

    h.emit({ deviceId: "lamp-1", state: { on: true, brightness: 40 } });
    assert.strictEqual(h.lastState("powerestimate-lamp-1").power, 4);
    assert.strictEqual(h.status().estimated_power_w, 4);
  });

  test("skips devices that already meter power, excluded devices and disabled classes", () => {
    const h = boot({ estimate_fans: false, excludedDevices: ["lamp-2"] }, [
      device("lamp-1", "light", { on: true, brightness: 100 }),
      device("lamp-2", "light", { on: true, brightness: 100 }),
      device("lamp-metered", "light", { on: true, brightness: 100, power: 12 }, ["on", "brightness", "power", "energy"]),
      device("fan-1", "fan", { on: true, rotation_speed: 100 }),
      { ...device("lamp-virtual", "light", { on: true, brightness: 100 }), metadata: { virtual: true } },
    ]);
    assert.strictEqual(plugin.__status().meters, 1);
    assert.ok(h.device("powerestimate-lamp-1"));
    assert.strictEqual(h.device("powerestimate-lamp-2"), undefined);
    assert.strictEqual(h.device("powerestimate-lamp-metered"), undefined);
    assert.strictEqual(h.device("powerestimate-fan-1"), undefined);
    assert.strictEqual(h.device("powerestimate-lamp-virtual"), undefined);
  });
});

describe("persistence and lifecycle", () => {
  test("cumulative energy and the master switch survive a restart", () => {
    let now = T0;
    const h = boot({ light_max_watts: 100 }, [
      device("lamp-1", "light", { on: true, brightness: 100 }),
    ]);
    plugin.__setNow(() => now);
    now += 5 * 60 * 1000;
    plugin.__tick();
    assert.strictEqual(h.lastState("powerestimate-lamp-1").energy, 0.008333);

    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.subtitle(), "Paused — power estimation is off");
    plugin.stop();

    const restarted = harness({ light_max_watts: 100 }, [
      device("lamp-1", "light", { on: true, brightness: 100 }),
    ]);
    plugin.start({ light_max_watts: 100 }, restarted.api);
    plugin.__setNow(() => now);
    const meter = restarted.device("powerestimate-lamp-1");
    assert.strictEqual(meter.state.energy, 0.008333);
    assert.strictEqual(meter.state.power, 0);
    assert.strictEqual(restarted.status().on, false);
  });

  test("a removed source device drops its estimate to zero", () => {
    const h = boot({}, [device("lamp-1", "light", { on: true, brightness: 100 })]);
    assert.strictEqual(h.device("powerestimate-lamp-1").state.power, 10);

    h.handlers.snapshot([]);
    assert.strictEqual(h.lastState("powerestimate-lamp-1").power, 0);
    assert.strictEqual(h.status().meters_count, 0);
    assert.strictEqual(h.subtitle(), "No un-metered lights, fans or speakers found");
  });
});

describe("testConfig", () => {
  test("reports the estimated total", async () => {
    const h = boot({}, [
      device("lamp-1", "light", { on: true, brightness: 50 }),
      device("speaker-1", "speaker", { on: true }),
    ]);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Estimating 15 W across 2 devices\./);
    assert.strictEqual(h.status().on, true);
  });

  test("explains when nothing can be estimated or the plugin is paused", async () => {
    const h = boot({}, []);
    let result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /No un-metered lights, fans or speakers found yet/);
    assert.strictEqual(h.subtitle(), "No un-metered lights, fans or speakers found");

    const paused = boot({}, [device("lamp-1", "light", { on: true, brightness: 100 })]);
    paused.command(STATUS_ID, "on", false);
    result = await paused.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /paused/);
  });
});

describe("night baseline", () => {
  const TZ = { timezone: "UTC" };

  test("learns the night floor from the whole-home meter and asks what's always on", () => {
    let now = Date.UTC(2026, 11, 21, 1, 0, 0);
    const cfg = { ...TZ };
    const h = boot(cfg, [
      outlet("meter-1", 45, 4122.6),
      device("lamp-1", "light", { on: true, brightness: 50 }),
    ]);
    plugin.__setNow(() => now);

    const baselineSection = h.card().metadata.ui.sections[1];
    assert.strictEqual(baselineSection.title, "Night baseline");
    assert.deepStrictEqual(baselineSection.rows.map((r) => r.key), [
      "baseline_w",
      "baseline_window",
      "baseline_meter",
      "baseline_appliances",
    ]);
    assert.strictEqual(h.status().baseline_meter, "Contatore (auto)");

    for (let i = 0; i < 35; i++) {
      now += 60_000;
      plugin.__tick();
    }
    h.emit({ deviceId: "meter-1", state: { power: 90 } });
    for (let i = 0; i < 5; i++) {
      now += 60_000;
      plugin.__tick();
    }
    assert.strictEqual(h.status().baseline_w, "");

    now = Date.UTC(2026, 11, 21, 6, 0, 0);
    plugin.__tick();

    assert.strictEqual(h.status().baseline_w, 45);
    assert.strictEqual(h.status().baseline_window, "01:00–06:00");
    assert.strictEqual(h.status().baseline_appliances, "Not set — add in Configure");
    assert.strictEqual(h.subtitle(), "Night baseline 45 W — what's always on?");
    assert.match(h.status().details, /Night baseline: 45 W \(01:00–06:00\)/);
    assert.match(h.status().details, /Last night: 45 W on 2026-12-21/);

    cfg.always_on_appliances = ["fridge", "modem", "robot"];
    plugin.setConfig(cfg);
    assert.strictEqual(h.subtitle(), "Night baseline 45 W — fridge, modem, robot");
    assert.strictEqual(h.status().baseline_appliances, "fridge, modem, robot");
    assert.match(h.status().details, /Always on at night: fridge, modem, robot/);
  });

  test("a window spanning midnight keys the night to its start date", () => {
    let now = Date.UTC(2026, 11, 21, 23, 30, 0);
    const h = boot({ ...TZ, night_start_hour: 23, night_end_hour: 6 }, [outlet("meter-1", 50, 10)]);
    plugin.__setNow(() => now);

    for (let i = 0; i < 20; i++) {
      now += 60_000;
      plugin.__tick();
    }
    now = Date.UTC(2026, 11, 22, 0, 5, 0);
    for (let i = 0; i < 25; i++) {
      now += 60_000;
      plugin.__tick();
    }
    now = Date.UTC(2026, 11, 22, 6, 0, 0);
    plugin.__tick();

    assert.strictEqual(h.status().baseline_w, 50);
    assert.match(h.status().details, /Last night: 50 W on 2026-12-21/);
  });

  test("respects the configured meter over the highest-energy one", () => {
    let now = Date.UTC(2026, 11, 21, 2, 0, 0);
    const h = boot({ ...TZ, house_meter: "plug-1" }, [
      outlet("meter-1", 80, 5000),
      outlet("plug-1", 20, 30, "Plug"),
    ]);
    plugin.__setNow(() => now);
    for (let i = 0; i < 35; i++) {
      now += 60_000;
      plugin.__tick();
    }
    now = Date.UTC(2026, 11, 21, 6, 0, 0);
    plugin.__tick();

    assert.strictEqual(h.status().baseline_w, 20);
    assert.strictEqual(h.status().baseline_meter, "Plug");
  });

  test("rolling baseline is the median of the recent nights", () => {
    let now = Date.UTC(2026, 11, 21, 1, 0, 0);
    const h = boot({ ...TZ }, [outlet("meter-1", 45, 100)]);
    plugin.__setNow(() => now);

    for (let i = 0; i < 35; i++) {
      now += 60_000;
      plugin.__tick();
    }
    now = Date.UTC(2026, 11, 21, 6, 0, 0);
    plugin.__tick();
    assert.strictEqual(h.status().baseline_w, 45);

    h.emit({ deviceId: "meter-1", state: { power: 55 } });
    now = Date.UTC(2026, 11, 22, 1, 0, 0);
    for (let i = 0; i < 35; i++) {
      now += 60_000;
      plugin.__tick();
    }
    now = Date.UTC(2026, 11, 22, 6, 0, 0);
    plugin.__tick();

    assert.strictEqual(h.status().baseline_w, 50);
    assert.match(h.status().details, /Last night: 55 W on 2026-12-22/);
  });

  test("ignores a night with too few samples and says it is still learning", () => {
    let now = Date.UTC(2026, 11, 21, 5, 30, 0);
    const h = boot({ ...TZ }, [outlet("meter-1", 45, 100)]);
    plugin.__setNow(() => now);
    for (let i = 0; i < 10; i++) {
      now += 60_000;
      plugin.__tick();
    }
    now = Date.UTC(2026, 11, 21, 6, 0, 0);
    plugin.__tick();

    assert.strictEqual(h.status().baseline_w, "");
    assert.match(h.status().details, /Night baseline: learning/);
    assert.strictEqual(h.subtitle(), "No un-metered lights, fans or speakers found");
  });

  test("a restart mid-night keeps the samples already collected", () => {
    let now = Date.UTC(2026, 11, 21, 1, 0, 0);
    const cfg = { ...TZ };
    const devices = [outlet("meter-1", 45, 100)];
    const h = boot(cfg, devices);
    plugin.__setNow(() => now);
    for (let i = 0; i < 35; i++) {
      now += 60_000;
      plugin.__tick();
    }
    plugin.stop();

    const restarted = harness(cfg, devices);
    plugin.start(cfg, restarted.api);
    plugin.__setNow(() => now);
    now += 60_000;
    plugin.__tick();
    now = Date.UTC(2026, 11, 21, 6, 0, 0);
    plugin.__tick();

    assert.strictEqual(restarted.status().baseline_w, 45);
    assert.match(restarted.status().details, /Last night: 45 W on 2026-12-21/);
  });

  test("discover lists power-reporting devices for the meter picker", async () => {
    const h = boot({ ...TZ }, [
      outlet("meter-1", 43, 4122.6),
      device("lamp-1", "light", { on: true, brightness: 50 }),
      { ...outlet("solar-1", 100, 900, "Solar"), metadata: { energy_role: "production" } },
      { ...outlet("virtual-1", 10, 10, "Virtual power"), metadata: { virtual: true } },
    ]);
    const result = await h.action("discover", { kind: "house_meter" });
    assert.deepStrictEqual(result.candidates.map((c) => c.value), ["meter-1"]);
    assert.strictEqual(result.candidates[0].label, "Contatore · Laundry · 43 W");
  });

  test("no power meter on the hub explains what to do", () => {
    const h = boot({ ...TZ }, [device("lamp-1", "light", { on: true, brightness: 50 })]);
    assert.strictEqual(h.status().baseline_meter, "No meter found — pick one in Configure");
    assert.match(h.status().details, /no whole-home power meter found/);
  });
});

test("stop clears the timer, disposes handlers and silences events", () => {
  const h = boot({}, [device("lamp-1", "light", { on: true, brightness: 100 })]);
  plugin.stop();
  assert.strictEqual(h.disposed, 4);
  const before = h.updates.length;
  h.emit({ deviceId: "lamp-1", state: { on: false } });
  plugin.__tick();
  assert.strictEqual(h.updates.length, before);
});
