// SYNTHETIC rooms; the same work the CPU check times (scripts/check-planner-handler-cpu.ts), run once for its results.
import { checkRoomRestAdmissionCpu, checkRoomRestFitCpu, roomRestAdmissionCpuInput, roomRestFitCpuInput, runRoomRestAdmissionCpu, runRoomRestFitCpu,
  type RoomRestAdmissionCpuFixture, type RoomRestFitCpuFixture } from "./room-rest-cpu.fixture.ts";
import { checkHouseRestFitCpu, type HouseRestCpuFixture, houseRestFitCpuInput, runHouseRestFitCpu } from "./house-rest-cpu.fixture.ts";

Deno.test("one room's refit reads its stored hours, fits and makes its connected rooms' tables in one piece of work", () => {
  const fixture = JSON.parse(new TextDecoder().decode(roomRestFitCpuInput())) as RoomRestFitCpuFixture;
  const started = performance.now(), result = runRoomRestFitCpu(fixture);
  console.log(`room rest refit: ${Math.round(performance.now() - started)} ms, ${JSON.stringify(checkRoomRestFitCpu(result))}`);
});

Deno.test("thirteen stored room fits are admitted to a 72-hour plan without fitting, with every room modelled", async () => {
  const fixture = JSON.parse(new TextDecoder().decode(roomRestAdmissionCpuInput())) as RoomRestAdmissionCpuFixture;
  const started = performance.now(), result = await runRoomRestAdmissionCpu(fixture);
  console.log(`room rest admission: ${Math.round(performance.now() - started)} ms, ${JSON.stringify(checkRoomRestAdmissionCpu(result))}`);
});

Deno.test("a home's own fit reads 120 stored days of fifteen rooms and is fitted, with each room's pace, in one small piece of work", () => {
  const input = houseRestFitCpuInput(), fixture = JSON.parse(new TextDecoder().decode(input)) as HouseRestCpuFixture;
  const started = performance.now(), result = runHouseRestFitCpu(fixture);
  console.log(`house rest fit: ${Math.round(performance.now() - started)} ms, ${JSON.stringify(checkHouseRestFitCpu(result, input.byteLength))}`);
});
