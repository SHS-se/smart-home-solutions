// Synthetic readings only; no household data.
import { assert, assertEquals } from "@std/assert";
import { emptyHourlySeries, selectPeers, sliceHourly, type HourlyRoomSeries } from "./hourly.ts";
import { humidityFromDays } from "./humidity.ts";

const START_HOUR = Math.floor(Date.UTC(2026, 10, 1) / 3_600_000);

Deno.test("stored humidity days are laid onto the hours of a series, unknown hours staying unknown", () => {
  const day = (value: number | null) => new Array(24).fill(value);
  const rows = [{ day: "2026-11-01", mean_pct: day(40), max_pct: day(48) }, { day: "2026-11-03", mean_pct: [55, null, 101, -1, ...day(null).slice(4)], max_pct: [50, 99, 99, 99] },
    { day: "2026-10-31", mean_pct: day(70), max_pct: null }, { day: "not a day", mean_pct: day(70), max_pct: null }];
  // Starting six hours into the first day: earlier hours and earlier days are outside the series.
  const read = humidityFromDays(rows, START_HOUR + 6, 72)!;
  assertEquals([read.mean_pct.length, read.mean_pct[0], read.max_pct[0], read.mean_pct[17]], [72, 40, 48, 40]);
  // The second day has nothing stored; on the third one hour is known, and a highest reading below its mean is not kept.
  assert(Array.from(read.mean_pct.subarray(18, 42)).every(Number.isNaN));
  assertEquals(read.mean_pct[42], 55);
  assert([read.max_pct[42], read.mean_pct[43], read.mean_pct[44], read.mean_pct[45]].every(Number.isNaN));
  // Nothing in range is no humidity at all, not a series of unknowns.
  assertEquals(humidityFromDays(rows, START_HOUR + 24, 24), null);
  assertEquals(humidityFromDays([], START_HOUR, 24), null);
  assertEquals(humidityFromDays(rows, START_HOUR, 0), null);
});

Deno.test("humidity stays with its hours and its connected rooms when a series is cut or its connected rooms chosen", () => {
  const hours = 6, values = (from: number) => Float64Array.from({ length: hours }, (_, hour) => from + hour);
  const series: HourlyRoomSeries = { ...emptyHourlySeries(["a", "b", "c"]), start_hour: START_HOUR, room_c: values(20), outdoor_c: values(0), heater_kw: values(0),
    undirected_kw: values(0), solar_w_m2: values(0), peer_c: [values(21), values(22), values(23)],
    humidity_pct: values(40), humidity_max_pct: values(50), peer_humidity_pct: [values(60), null, values(80)] };
  const cut = sliceHourly(series, 2, 5);
  assertEquals([Array.from(cut.humidity_pct!), Array.from(cut.humidity_max_pct!), Array.from(cut.peer_humidity_pct![0]!), cut.peer_humidity_pct![1], Array.from(cut.peer_humidity_pct![2]!)],
    [[42, 43, 44], [52, 53, 54], [62, 63, 64], null, [82, 83, 84]]);
  const chosen = selectPeers(series, ["c", "b"]);
  assertEquals([chosen.peers, Array.from(chosen.peer_humidity_pct![0]!), chosen.peer_humidity_pct![1], Array.from(chosen.humidity_pct!)], [["c", "b"], Array.from(values(80)), null, Array.from(values(40))]);
  // A series without humidity gains none.
  const plain = sliceHourly({ ...series, humidity_pct: undefined, humidity_max_pct: undefined, peer_humidity_pct: undefined }, 0, 3);
  assertEquals(["humidity_pct" in plain, "humidity_max_pct" in plain, "peer_humidity_pct" in plain], [false, false, false]);
});
