import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  deviceContractBreach,
  type IncomingDevice,
  roomMapping,
  staleDeviceIds,
} from "./device-contract.ts";

// Matches mapping_report(pool_control=True) in the HA integration: the website
// retains setpoint as its planning type, but the local actuator is one switch.
const pool: IncomingDevice = {
  key: "sensor.pool_heater_energy",
  statistic_id: "sensor.pool_heater_energy",
  name: "Pool heater",
  category: "pool_heating",
  suggested_load_type: "duty_cycle",
  suggested_planning_role: "controllable",
  suggested_control_type: "setpoint",
  active_power_w: 2000,
  profile_sample_count: 96,
  inference: {},
  mapping_status: "ready",
  mapped_control_type: "setpoint",
  mapping_error: null,
  mapping_summary: {
    control_type: "setpoint",
    entity_count: 2,
    configured_fields: ["actuator_entity_ids", "power", "temperature_entity_id"],
    power_entity_name: "sensor.pool_heater_power",
    planning_service: "pool",
  },
};

Deno.test("pool switch summary passes ingest without inventing a room or temperature controls", () => {
  assertEquals(deviceContractBreach(pool, new Set()), null);
  assertEquals(roomMapping(pool), null);
  const onOff = { ...pool, mapped_control_type: "switch_schedule" as const };
  assertEquals(deviceContractBreach(onOff, new Set()), null);
});

Deno.test("room setpoint still requires complete room metadata", () => {
  const room = { ...pool, category: "heating", mapping_summary: {} };
  assertEquals(
    deviceContractBreach(room, new Set()),
    "mapping_summary.room_key/room_name/controlled_devices",
  );
  room.mapping_summary = {
    room_key: "living",
    room_name: "Living room",
    controlled_devices: ["Heater"],
  };
  assertEquals(deviceContractBreach(room, new Set()), null);
  assertEquals(roomMapping(room), {
    key: "living",
    name: "Living room",
    controlled_devices: ["Heater"],
  });
});

Deno.test("pool classification does not excuse incomplete room metadata or duplicate devices", () => {
  const partial = {
    ...pool,
    mapping_summary: { ...pool.mapping_summary, room_name: "Pool room" },
  };
  assertEquals(
    deviceContractBreach(partial, new Set()),
    "mapping_summary.room_key/room_name/controlled_devices",
  );
  assertEquals(
    deviceContractBreach(pool, new Set([pool.key])),
    "key (duplicate)",
  );
});

// Owner's decision, 15 December 2026: the website does not need a meter's
// entity ID nor care when it changes, and a device is named as the Home
// Assistant Energy Dashboard names it. Synthetic devices.
Deno.test("a device's key is opaque and the label of its meter need not be an entity", () => {
  const base = { ...pool, category: "household", suggested_planning_role: "base_load" as const,
    suggested_control_type: null, mapping_status: "not_configured" as const, mapped_control_type: null,
    mapping_summary: {} };
  for (const [key, statistic_id] of [
    // A device known before keeps the name its meter had as both.
    ["sensor.synthetic_heater_energy", "sensor.synthetic_heater_energy"],
    // A device first seen later is keyed by the app from a permanent ID.
    ["sensor.shs_meter_0123456789abcdef", "sensor.shs_meter_0123456789abcdef"],
    // Neither has to look like an entity, and the two may differ.
    ["synthetic-device-7", "a label, not an entity"],
  ]) {
    assertEquals(deviceContractBreach({ ...base, key, statistic_id }, new Set()), null);
  }
  // An app from before the decision sends the meter's own name; it is taken as it comes.
  assertEquals(deviceContractBreach({ ...base, name: "Synthetic heater" }, new Set()), null);
  assertEquals(deviceContractBreach({ ...base, name: "" }, new Set()), "name");
});

Deno.test("a device is retired only when its key leaves the inventory", () => {
  const active = [
    { id: "row-1", device_key: "sensor.synthetic_heater_energy" },
    { id: "row-2", device_key: "sensor.shs_meter_0123456789abcdef" },
    { id: "row-3", device_key: "sensor.synthetic_removed_energy" },
  ];
  // The inventory names devices by key alone. Whatever the meters are called
  // now, and whatever the devices were renamed to, rows 1 and 2 stay.
  const inventory = new Set(["sensor.synthetic_heater_energy", "sensor.shs_meter_0123456789abcdef"]);
  assertEquals(staleDeviceIds(active, inventory), ["row-3"]);
  assertEquals(staleDeviceIds(active, new Set(active.map((row) => row.device_key))), []);
});

Deno.test("the inventory writes the name it was sent and identifies the row by key", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  const row = source.slice(source.indexOf("deviceRows.push({"), source.indexOf(".upsert(deviceRows"));
  // The Energy Dashboard's name replaces the stored one on every inventory.
  assertEquals(/\bname: device\.name,/.test(row), true);
  assertEquals(/\bstatistic_id: device\.statistic_id,/.test(row), true);
  assertEquals(source.includes('.upsert(deviceRows, { onConflict: "home_id,device_key" })'), true);
  // Retirement goes by key and nothing else.
  assertEquals(source.includes("staleDeviceIds("), true);
});
