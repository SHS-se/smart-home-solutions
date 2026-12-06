// Synthetic records and quarters; no household's vacation.
import { assertEquals } from "@std/assert";
import { awayDays, readAway, readVacation, vacationChanged, vacationQuarters } from "./vacation.ts";

const QUARTERS = ["2026-12-20T08:45:00Z", "2026-12-20T09:00:00Z", "2026-12-20T09:15:00Z", "2026-12-20T09:30:00Z"];
const at = (iso: string) => Date.parse(iso);

Deno.test("a home with no record, or with vacation mode off, has no vacation and nothing wrong", () => {
  for (const value of [undefined, null, { revision: 0, enabled: false, start: null, end: null },
    { revision: 7, enabled: false, start: "2026-12-20T09:00:00+00:00", end: "2026-12-10T09:00:00+00:00" }]) {
    assertEquals(readVacation(value), { vacation: null, problem: null });
  }
});

Deno.test("the switch alone is a vacation from now until it is switched off", () => {
  const { vacation, problem } = readVacation({ revision: 1, enabled: true, start: null, end: null });
  assertEquals([vacation, problem], [{ start_ms: null, end_ms: null }, null]);
  assertEquals(vacationQuarters(QUARTERS, vacation), [true, true, true, true]);
});

Deno.test("a quarter is inside by its start, and the quarter the end falls in is still vacation", () => {
  const { vacation } = readVacation({ revision: 2, enabled: true, start: "2026-12-20T10:00:00+01:00", end: "2026-12-20T09:20:00Z" });
  assertEquals(vacation, { start_ms: at("2026-12-20T09:00:00Z"), end_ms: at("2026-12-20T09:20:00Z") });
  assertEquals(vacationQuarters(QUARTERS, vacation), [false, true, true, false]);
  // An end on a quarter boundary: that quarter is the first of ordinary comfort.
  assertEquals(vacationQuarters(QUARTERS, { start_ms: null, end_ms: at("2026-12-20T09:15:00Z") }), [true, true, false, false]);
});

Deno.test("a vacation that covers none of the plan changes nothing in it", () => {
  assertEquals(vacationQuarters(QUARTERS, { start_ms: at("2026-12-24T00:00:00Z"), end_ms: null }), null);
  assertEquals(vacationQuarters(QUARTERS, { start_ms: null, end_ms: at("2026-12-01T00:00:00Z") }), null);
  assertEquals(vacationQuarters(QUARTERS, null), null);
});

Deno.test("a record that cannot be read is no vacation and says what was wrong", () => {
  const cases: [unknown, string][] = [
    ["on", "the vacation record is not a record"],
    [[true], "the vacation record is not a record"],
    [{ start: null, end: null }, "the vacation switch is neither on nor off"],
    [{ enabled: "yes" }, "the vacation switch is neither on nor off"],
    [{ enabled: true, start: 5, end: null }, "the vacation start is not a moment"],
    [{ enabled: true, start: null, end: "next week" }, "the vacation end is not a moment"],
    [{ enabled: true, start: "2026-12-20T09:00:00Z", end: "2026-12-20T09:00:00Z" }, "the vacation ends before it starts"],
    [{ enabled: true, start: "2026-12-21T09:00:00Z", end: "2026-12-20T09:00:00Z" }, "the vacation ends before it starts"],
  ];
  for (const [value, problem] of cases) assertEquals(readVacation(value), { vacation: null, problem });
});

Deno.test("the stretches the home was empty are read, and one that cannot be read is left out", () => {
  const away = [["2026-11-02T08:00:00+00:00", "2026-11-23T08:00:00+00:00"], ["2026-11-30T00:00:00Z", "2026-11-29T00:00:00Z"],
    ["never", "2026-12-01T00:00:00Z"], [1, 2], "2026-12-01"];
  assertEquals(readAway({ revision: 4, enabled: false, start: null, end: null, away }),
    [[at("2026-11-02T08:00:00Z"), at("2026-11-23T08:00:00Z")]]);
  // A record from an app that does not say, and no record at all.
  for (const value of [undefined, null, "on", [], { enabled: false }, { enabled: true, away: "always" }]) assertEquals(readAway(value), []);
});

Deno.test("a day any part of which the home was empty is not a day at home, in the home's own days", () => {
  // Left at 23:30 local on the 2nd, home at 00:00 local on the 5th.
  const away: Array<[number, number]> = [[at("2026-11-02T22:30:00Z"), at("2026-11-04T23:00:00Z")]];
  assertEquals([...awayDays(away, "Europe/Stockholm", 0)].sort(), ["2026-11-02", "2026-11-03", "2026-11-04"]);
  // The same moments in another home's days.
  assertEquals([...awayDays(away, "UTC", 0)].sort(), ["2026-11-02", "2026-11-03", "2026-11-04"]);
  assertEquals([...awayDays([[at("2026-11-02T22:30:00Z"), at("2026-11-05T00:30:00Z")]], "UTC", 0)].sort(),
    ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"]);
  // Only as far back as the evidence reaches, and nothing at all for a zone that cannot be read.
  assertEquals([...awayDays(away, "UTC", at("2026-11-04T06:00:00Z"))], ["2026-11-04"]);
  assertEquals(awayDays(away, "UTC", at("2026-11-06T00:00:00Z")).size, 0);
  assertEquals(awayDays(away, "Not/AZone", 0).size, 0);
  assertEquals(awayDays([], "UTC", 0).size, 0);
});

Deno.test("only a record the app marks as changed since the last plan is a change", () => {
  assertEquals(vacationChanged({ revision: 4, enabled: true, start: null, end: null, changed: true }), true);
  for (const value of [{ revision: 4, enabled: true, changed: false }, { revision: 4, enabled: true, changed: "yes" },
    { revision: 4, enabled: true }, null, undefined, [], "changed"]) assertEquals(vacationChanged(value), false);
});
