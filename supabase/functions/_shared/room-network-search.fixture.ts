import { syntheticJointRoomForecast } from "./room-network-forecast.fixture.ts";
/** Independent synthetic Boolean rooms, never copied from household captures. */
export function syntheticBooleanRoomForecast(slots = 16) {
  const input = syntheticJointRoomForecast(2, 0.05, slots / 4, 0.001);
  for (const room of input.network.rooms) {
    room.input.thermostats = [];
    room.input.interval_heaters = [{ kind: "fixed", on_w: 1500 }];
    for (const q of room.input.quarters) {
      q.relay_w = [1500]; q.fixed_relays = [null]; q.fixed_targets_c = [];
    }
  }
  const program = (on: boolean) => input.network.rooms.map(room => ({
    targets_c: Array.from({length: slots}, () => []),
    relays_on: Array.from({length: slots}, () => [on]),
    room_targets_c: room.input.quarters.map(q => q.room_target!.preferred_c),
    power_w: [], thermostat_w: [], temperature_c: [], shortfall_c: [],
  }));
  input.network.literal = program(false);
  input.network.accepted = program(true);
  return input;
}
