import test from "node:test";
import assert from "node:assert/strict";
import { linuxDevice, macDevice, machineOs, windowsDevice } from "../src/core/device.ts";
import { HubAggregator } from "../src/core/aggregator.ts";
import { HubStore } from "../src/core/store.ts";
import { PeerManager } from "../src/lan/peers.ts";

test("device type follows PCSystemType, hw.model and Linux power supply or chassis data", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(windowsDevice), ["desktop", "desktop", "portable", "desktop", "server", "server", "desktop", "server", "desktop"]);
  assert.equal(macDevice("MacBookPro18,3"), "portable");
  assert.equal(macDevice("Mac14,13"), "desktop");
  assert.equal(linuxDevice(true), "portable");
  assert.equal(linuxDevice(false, 10), "portable");
  assert.equal(linuxDevice(false, 3), "desktop");
  assert.equal(linuxDevice(false, 17), "server");
  assert.equal(linuxDevice(false), "server");
  assert.deepEqual((["win32", "darwin", "linux", "freebsd"] as const).map(machineOs), ["windows", "macos", "linux", "other"]);
});

test("the local machine reports the detected device and uses it as the default icon", () => {
  const hub = new HubAggregator(new HubStore(":memory:", []), new PeerManager([]), "desktop");
  assert.equal(hub.localMachine().icon, "desktop");
  hub.setDevice({ os: "windows", device: "portable" });
  assert.deepEqual({ os: hub.localMachine().os, device: hub.localMachine().device, icon: hub.localMachine().icon }, { os: "windows", device: "portable", icon: "portable" });
  hub.setMachineAppearance(undefined, "server");
  assert.equal(hub.localMachine().icon, "server");
});
