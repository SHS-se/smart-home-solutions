/**
 * Room resting-temperature model: which rooms of a home have a heater, and of what kind.
 *
 * One small read of the home's heating devices. A room is heated by a heat pump when every
 * heater set up in it is an inverter load, the same definition the start-up model uses; a room
 * that also has another kind of heater on its meter is not, since its electricity is a mix.
 */
// deno-lint-ignore no-explicit-any
type Database = any;

/** Each room with a heater set up in it, and whether that heater is a heat pump. Throws when the devices cannot be read. */
export async function readRoomHeaters(service: Database, homeId: string): Promise<Map<string, { heat_pump: boolean }>> {
  const { data, error } = await service.from("energy_optimisation_devices")
    .select("load_type_override,suggested_load_type,mapping_summary,retired_at")
    .eq("home_id", homeId).eq("category", "heating").order("device_key").range(0, 499);
  if (error) throw new Error(error.message);
  const rooms = new Map<string, { heat_pump: boolean }>();
  for (const row of Array.isArray(data) ? data : []) {
    const room = row && !row.retired_at ? row.mapping_summary?.room_key : null;
    if (typeof room !== "string" || !room) continue;
    const inverter = (row.load_type_override ?? row.suggested_load_type) === "inverter";
    rooms.set(room, { heat_pump: (rooms.get(room)?.heat_pump ?? true) && inverter });
  }
  return rooms;
}
