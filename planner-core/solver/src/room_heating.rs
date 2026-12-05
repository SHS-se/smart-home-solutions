//! Exact room Bellman search. Grid, action order and minute thermostat physics
//! match the former TypeScript search; ingestion no longer pays for its JS heap.
use serde::{Deserialize, Serialize};
use shs_planner_models::room::{
    project, project_room_control, project_room_control_untraced, project_traced, temperature,
    Interval, Projection, State, Thermostat, Transition,
};

#[derive(Clone, Deserialize)]
pub struct Quarter {
    #[serde(flatten)]
    pub(crate) physics: Interval,
    pub(crate) transition: Transition,
    pub(crate) required_c: f64,
    pub(crate) maximum_c: f64,
    pub(crate) maximum_w: f64,
    pub(crate) relay_w: Vec<f64>,
    pub(crate) thermostat_power_w: Option<Vec<f64>>,
    pub(crate) fixed_relays: Vec<Option<bool>>,
    pub(crate) fixed_targets_c: Vec<Option<f64>>,
    pub(crate) import_sek_per_kwh: f64,
    pub(crate) export_sek_per_kwh: f64,
    pub(crate) surplus_w: f64,
    pub(crate) room_target: Option<RoomTarget>,
    pub(crate) room_floor_c: Option<f64>,
    pub(crate) room_floor_maximum_w: Option<f64>,
}
#[derive(Clone, Deserialize)]
pub(crate) struct RoomTarget {
    pub(crate) preferred_c: f64,
    pub(crate) fixed_c: Option<f64>,
    pub(crate) fixed_switches: Vec<Option<bool>>,
}

pub(crate) fn room_device_target(
    room: &RoomTarget,
    q: &Quarter,
    i: usize,
    t: &Thermostat,
    target: f64,
) -> f64 {
    if let Some(on) = room.fixed_switches[i] {
        return if on { f64::MAX } else { -f64::MAX };
    }
    if let Some(fixed) = q.fixed_targets_c[i] {
        return fixed;
    }
    if t.relay {
        return target;
    }
    let index = js_round((target + t.sensor_offset_c - t.minimum_c) / t.step_c + 1e-9);
    let last = ((t.maximum_c - t.minimum_c) / t.step_c + 1e-9).floor();
    js_round((t.minimum_c + index.clamp(0., last) * t.step_c) * 1e9) / 1e9
}
#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum IntervalHeaterPower {
    Fixed { on_w: f64 },
    Inverter,
}
#[derive(Clone, Deserialize)]
pub struct Input {
    pub(crate) start_c: f64,
    pub(crate) start_stored_heat_c: f64,
    pub(crate) thermostats: Vec<Thermostat>,
    pub(crate) quarters: Vec<Quarter>,
    pub(crate) interval_heaters: Option<Vec<IntervalHeaterPower>>,
    pub(crate) interval_initial_heating: Option<Vec<bool>>,
}
#[derive(Clone, Default, Debug, Deserialize, Serialize, PartialEq)]
pub struct Plan {
    pub(crate) power_w: Vec<f64>,
    pub(crate) thermostat_w: Vec<Vec<f64>>,
    pub(crate) targets_c: Vec<Vec<f64>>,
    pub(crate) relays_on: Vec<Vec<bool>>,
    pub(crate) temperature_c: Vec<f64>,
    pub(crate) shortfall_c: Vec<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) room_targets_c: Vec<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) interval_power_w: Vec<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) interval_heating: Vec<Vec<bool>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) interval_stored_heat_c: Vec<f64>,
}
// A kernel contains exact physical outcomes, not choices or scores. Only
// adjacent, bit-identical quarter physics share it. The 32 MiB payload budget
// limits memo storage; every uncached cell still evaluates all native actions.
#[derive(Default)]
struct ProjectionMemo {
    physics: Vec<u64>,
    actions: Vec<CachedAction>,
    rows: Vec<Option<CachedRow>>,
    cursor: usize,
    enabled: bool,
    replay: bool,
    payload_limit: usize,
}
#[derive(Clone, Copy)]
struct CachedRow {
    start: usize,
    end: usize,
    bounds: RoomBounds,
}
#[derive(Clone, Copy)]
struct RoomBounds {
    passive: f64,
    committed_peak: f64,
    committed_next: f64,
}
#[derive(Clone, Copy)]
struct CachedAction {
    next: f64,
    peak: f64,
    watts: f64,
    future: FutureRead,
}
#[derive(Clone, Copy)]
struct FutureRead {
    indices: [usize; 4],
    tf: f64,
    df: f64,
}
impl FutureRead {
    fn read(&self, table: Option<&[f64]>) -> f64 {
        let Some(table) = table else {
            return 0.;
        };
        let [a, b, c, d] = self.indices;
        let bottom = table[a] * (1. - self.df) + table[b] * self.df;
        let top = table[c] * (1. - self.df) + table[d] * self.df;
        bottom * (1. - self.tf) + top * self.tf
    }
}
fn physics_key(q: &Quarter) -> Vec<u64> {
    let mut key = vec![
        q.physics.hours.to_bits(),
        q.physics.steps as u64,
        q.physics.memory_scale.unwrap_or(1.).to_bits(),
        q.physics.step.decay.to_bits(),
        q.physics.step.offset_c.to_bits(),
        q.physics.step.stored_heat_release.to_bits(),
        q.physics.step.gain_c_per_w.to_bits(),
        q.physics.step.carry.to_bits(),
        q.physics.step.stored_heat_gain_c_per_w.to_bits(),
        q.transition.decay.to_bits(),
        q.transition.offset_c.to_bits(),
        q.transition.stored_heat_release.to_bits(),
        q.transition.gain_c_per_w.to_bits(),
        q.transition.carry.to_bits(),
        q.transition.stored_heat_gain_c_per_w.to_bits(),
    ];
    key.push(q.room_floor_c.map_or(u64::MAX, f64::to_bits));
    if q.room_floor_c.is_some() {
        key.push(q.maximum_w.to_bits());
        key.push(q.room_floor_maximum_w.map_or(u64::MAX, f64::to_bits));
    }
    key.extend(q.relay_w.iter().map(|w| w.to_bits()));
    if let Some(power) = &q.thermostat_power_w {
        key.push(power.len() as u64);
        key.extend(power.iter().map(|w| w.to_bits()));
    }
    key.extend(q.fixed_relays.iter().map(|v| match v {
        None => 0,
        Some(false) => 1,
        Some(true) => 2,
    }));
    key.extend(
        q.fixed_targets_c
            .iter()
            .map(|v| v.map_or(u64::MAX, f64::to_bits)),
    );
    if let Some(room) = &q.room_target {
        key.push(q.physics.relay_budget_w.map_or(u64::MAX, f64::to_bits));
        key.extend([
            room.preferred_c.to_bits(),
            room.fixed_c.map_or(u64::MAX, f64::to_bits),
        ]);
        key.extend(room.fixed_switches.iter().map(|on| match on {
            None => 0,
            Some(false) => 1,
            Some(true) => 2,
        }));
    }
    key
}
impl ProjectionMemo {
    fn quarter(&mut self, q: &Quarter, previous: Option<&Quarter>) {
        let key = physics_key(q);
        self.replay = self.enabled && self.physics == key;
        if !self.replay {
            self.actions.clear();
            self.rows.clear();
        }
        self.enabled = self.replay || previous.is_some_and(|p| physics_key(p) == key);
        self.physics = key;
        self.cursor = 0;
    }
}
fn committed_projection(
    q: &Quarter,
    thermostats: &[Thermostat],
    initial: State,
    targets: &mut [f64],
    committed: &mut Projection,
) {
    let passive = temperature(q.transition, initial, 0.);
    let committed_relay: f64 = q
        .relay_w
        .iter()
        .enumerate()
        .map(|(j, w)| {
            if q.fixed_relays[j] == Some(true) {
                *w
            } else {
                0.
            }
        })
        .sum();
    if let Some(room) = q.room_target.as_ref() {
        for (j, t) in thermostats.iter().enumerate() {
            targets[j] = if room.fixed_c.is_some()
                || room.fixed_switches[j].is_some()
                || q.fixed_targets_c[j].is_some()
            {
                room_device_target(room, q, j, t, room.fixed_c.unwrap_or(room.preferred_c))
            } else if t.relay {
                -f64::MAX
            } else {
                t.minimum_c
            };
        }
    }
    let has_commitment = q.room_target.as_ref().is_some_and(|room| {
        room.fixed_c.is_some() || room.fixed_switches.iter().any(Option::is_some)
    }) || q.fixed_targets_c.iter().any(Option::is_some)
        || q.fixed_relays.iter().any(Option::is_some);
    let minimum_can_heat = thermostats
        .iter()
        .any(|t| initial.temperature.min(passive) + t.sensor_offset_c < t.minimum_c);
    if has_commitment || minimum_can_heat {
        project(
            &q.physics,
            thermostats,
            initial,
            targets,
            committed_relay,
            committed,
        );
    } else {
        committed.peak = 0.;
        committed.state.temperature = passive;
    }
}

fn score(
    q: &Quarter,
    bounds: RoomBounds,
    next: f64,
    peak: f64,
    watts: f64,
    future: f64,
) -> Option<f64> {
    let RoomBounds {
        passive,
        committed_peak,
        committed_next,
    } = bounds;
    if peak
        > q.room_floor_maximum_w
            .unwrap_or(q.maximum_w)
            .max(committed_peak)
            + 1e-6
        || q.transition.carry == 0. && next > q.maximum_c.max(passive).max(committed_next) + 1e-9
    {
        return None;
    }
    Some(
        crate::room_policy::RoomObjective {
            hours: q.physics.hours,
            surplus_w: q.surplus_w,
            export_price: q.export_sek_per_kwh,
            import_price: q.import_sek_per_kwh,
            required: q.required_c,
            maximum: q.maximum_c.max(passive),
        }
        .cost(next, watts, future),
    )
}
struct Grid {
    low: f64,
    step: f64,
    temperatures: usize,
    stored_heat_step: f64,
    points: usize,
    masks: usize,
}
impl Grid {
    fn lookup(&self, state: State) -> FutureRead {
        let tp = ((state.temperature - self.low) / self.step)
            .max(0.)
            .min((self.temperatures - 1) as f64);
        let ti = (tp.floor() as usize).min(self.temperatures - 2);
        let dp = if self.points > 1 {
            (state.stored_heat / self.stored_heat_step)
                .max(0.)
                .min((self.points - 1) as f64)
        } else {
            0.
        };
        let di = (dp.floor() as usize).min(self.points.saturating_sub(2));
        let at = |t, d: usize| (t * self.points + d.min(self.points - 1)) * self.masks + state.mask;
        FutureRead {
            indices: [
                at(ti, di),
                at(ti, di + 1),
                at(ti + 1, di),
                at(ti + 1, di + 1),
            ],
            tf: tp - ti as f64,
            df: dp - di as f64,
        }
    }
}
struct RelayChoice {
    on: Vec<bool>,
    watts: f64,
}
struct Choice {
    room_target_c: f64,
    score: f64,
    watts: f64,
    targets: Vec<f64>,
    relays: Vec<bool>,
    state: State,
    thermostat_w: Vec<f64>,
    interval_power_w: Vec<f64>,
}
struct Continuation<'a> {
    table: Option<&'a [f64]>,
    grid: &'a Grid,
    memo: &'a mut ProjectionMemo,
    unreached: &'a mut bool,
}
fn inverter_mask(heaters: Option<&[IntervalHeaterPower]>) -> usize {
    heaters
        .unwrap_or(&[])
        .iter()
        .enumerate()
        .fold(0, |mask, (j, heater)| {
            mask | (usize::from(matches!(heater, IntervalHeaterPower::Inverter)) << j)
        })
}
struct IntervalSearch {
    inverter_mask: usize,
    controls: Vec<Thermostat>,
    targets: Vec<f64>,
    projection: Projection,
    replay: Projection,
}
impl IntervalSearch {
    fn new(count: usize, inverter_mask: usize) -> Self {
        Self {
            inverter_mask,
            controls: (0..count)
                .map(|_| Thermostat {
                    minimum_c: 0.,
                    maximum_c: 0.,
                    step_c: 0.1,
                    power_w: 0.,
                    reservation_w: None,
                    sensor_offset_c: 0.,
                    hvac_action: "idle".into(),
                    relay: true,
                })
                .collect(),
            targets: vec![0.; count],
            projection: Projection::new(count),
            replay: Projection::new(count),
        }
    }
    fn choose(
        &mut self,
        initial: State,
        q: &Quarter,
        opportunities: &[RelayChoice],
        continuation: Continuation<'_>,
        mut output: Option<&mut Choice>,
    ) -> Result<f64, String> {
        let Continuation {
            table,
            grid,
            memo,
            unreached,
        } = continuation;
        let row_index = memo.cursor;
        if memo.replay && output.is_none() {
            if let Some(row) = memo.rows.get(row_index).copied().flatten() {
                let mut best = f64::INFINITY;
                for action in &memo.actions[row.start..row.end] {
                    if let Some(value) = score(
                        q,
                        row.bounds,
                        action.next,
                        action.peak,
                        action.watts,
                        action.future.read(table),
                    ) {
                        *unreached |= value.is_nan();
                        if best == f64::INFINITY || value < best {
                            best = value;
                        }
                    }
                }
                return if best == f64::INFINITY {
                    Err("No room heating opportunity fits the configured headroom".into())
                } else {
                    Ok(best)
                };
            }
        }
        let capture = memo.enabled && !memo.replay && output.is_none();
        let memo_start = memo.actions.len();
        let memo_limit = memo.payload_limit / std::mem::size_of::<CachedAction>();
        let mut memo_complete = capture;
        let floor = q.room_floor_c.expect("room control floor");
        let physics = Interval {
            relay_budget_w: Some(q.room_floor_maximum_w.unwrap_or(q.maximum_w)),
            ..q.physics
        };
        self.targets.fill(floor);
        for (control, power) in self.controls.iter_mut().zip(&q.relay_w) {
            control.power_w = *power;
        }
        let passive = temperature(q.transition, initial, 0.);
        // Floor hysteresis and retained opportunities are mandatory demand.
        // Their minute-step overshoot is not optional economic preheating, so
        // use their actual trace as the committed bound, as native targets do.
        let committed_mask = q.fixed_relays.iter().enumerate().fold(0, |mask, (j, on)| {
            mask | (usize::from(*on == Some(true)) << j)
        });
        let committed_goal = q
            .room_target
            .as_ref()
            .and_then(|room| room.fixed_c)
            .filter(|_| committed_mask & !self.inverter_mask != 0)
            .map(|goal| goal.max(floor));
        for (j, target) in self.targets.iter_mut().enumerate() {
            *target = if committed_mask & (1 << j) != 0 {
                committed_goal.unwrap_or(floor)
            } else {
                floor
            };
        }
        project_room_control_untraced(
            &physics,
            &self.controls,
            initial,
            &self.targets,
            if committed_goal.is_some() {
                committed_mask & self.inverter_mask
            } else {
                committed_mask
            },
            &mut self.replay,
        );
        let bounds = RoomBounds {
            passive,
            committed_peak: self.replay.peak,
            committed_next: self.replay.state.temperature,
        };
        let mut best = f64::INFINITY;
        let mut best_watts = f64::INFINITY;
        for opportunity in opportunities {
            if opportunity.watts > q.maximum_w + 1e-6
                && opportunity
                    .on
                    .iter()
                    .enumerate()
                    .any(|(j, on)| *on && q.fixed_relays[j] != Some(true))
            {
                continue;
            }
            let mask = opportunity
                .on
                .iter()
                .enumerate()
                .fold(0, |mask, (j, on)| mask | (usize::from(*on) << j));
            let retained = q
                .room_target
                .as_ref()
                .and_then(|room| room.fixed_c)
                .filter(|_| mask & !self.inverter_mask != 0)
                .map(|goal| goal.max(floor));
            for (j, target) in self.targets.iter_mut().enumerate() {
                *target = if opportunity.on[j] {
                    retained.unwrap_or(floor)
                } else {
                    floor
                };
            }
            let project = if output.is_some() {
                project_room_control
            } else {
                project_room_control_untraced
            };
            project(
                &physics,
                &self.controls,
                initial,
                &self.targets,
                if retained.is_some() {
                    mask & self.inverter_mask
                } else {
                    mask
                },
                &mut self.projection,
            );
            let watts = self.projection.power.iter().sum();
            let action = CachedAction {
                next: self.projection.state.temperature,
                peak: self.projection.peak,
                watts,
                future: grid.lookup(self.projection.state),
            };
            if capture {
                if memo.actions.len() < memo_limit {
                    memo.actions.push(action);
                } else {
                    memo_complete = false;
                }
            }
            if let Some(value) = score(
                q,
                bounds,
                action.next,
                action.peak,
                watts,
                action.future.read(table),
            ) {
                *unreached |= value.is_nan();
                if best == f64::INFINITY
                    || value < best - 1e-9
                    || (value - best).abs() <= 1e-9 && watts < best_watts
                {
                    best = value;
                    best_watts = watts;
                    if let Some(out) = output.as_deref_mut() {
                        // Inverters keep their run; only resistive members need a
                        // finite goal to reproduce the selected opportunity trace.
                        let goal = retained
                            .or_else(|| {
                                self.projection.room_goal(mask & !self.inverter_mask, floor)
                            })
                            .ok_or("Room control trace has no finite goal")?;
                        let targets: Vec<_> = opportunity
                            .on
                            .iter()
                            .map(|on| if *on { goal } else { floor })
                            .collect();
                        project_room_control(
                            &physics,
                            &self.controls,
                            initial,
                            &targets,
                            mask & self.inverter_mask,
                            &mut self.replay,
                        );
                        if self.replay.state.temperature != self.projection.state.temperature
                            || self.replay.state.stored_heat != self.projection.state.stored_heat
                            || self.replay.state.mask != self.projection.state.mask
                            || self.replay.power != self.projection.power
                        {
                            return Err(
                                "Room control goal does not reproduce its heating trace".into()
                            );
                        }
                        out.room_target_c = goal;
                        out.score = value;
                        out.watts = watts;
                        out.state = self.projection.state;
                        out.relays.clone_from(&opportunity.on);
                        out.interval_power_w.clone_from(&self.projection.power);
                    }
                }
            }
        }
        if capture {
            if memo.rows.len() <= row_index {
                memo.rows.resize(row_index + 1, None);
            }
            if memo_complete {
                memo.rows[row_index] = Some(CachedRow {
                    start: memo_start,
                    end: memo.actions.len(),
                    bounds,
                });
            } else {
                memo.actions.truncate(memo_start);
            }
        }
        if best == f64::INFINITY {
            Err("No room heating opportunity fits the configured headroom".into())
        } else {
            Ok(best)
        }
    }
}

struct Search<'a> {
    inverter_mask: usize,
    interval: Option<IntervalSearch>,
    memo: ProjectionMemo,
    thermostats: &'a [Thermostat],
    projection: Projection,
    committed: Projection,
    targets: Vec<f64>,
    native_targets: Vec<Vec<f64>>,
    first: Vec<i64>,
    last: Vec<i64>,
    indices: Vec<i64>,
    /// An action was scored against a table cell that was never computed.
    unreached: bool,
}
fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    let rounded = if value - floor < 0.5 {
        floor
    } else {
        floor + 1.
    };
    if rounded == 0. && value < 0. {
        -0.
    } else {
        rounded
    }
}
impl<'a> Search<'a> {
    fn new(thermostats: &'a [Thermostat], inverter_mask: usize, payload_limit: usize) -> Self {
        let n = thermostats.len();
        // Cache native command conversion, never quantize a new command.
        // Oversized ranges use identical arithmetic only when visited.
        let native_targets: Vec<Vec<f64>> = thermostats
            .iter()
            .map(|t| {
                let count = (((t.maximum_c - t.minimum_c) / t.step_c + 1e-9).floor() as usize)
                    .saturating_add(1);
                if count > payload_limit / std::mem::size_of::<f64>() / n.max(1) {
                    Vec::new()
                } else {
                    (0..count)
                        .map(|i| js_round((t.minimum_c + i as f64 * t.step_c) * 1e9) / 1e9)
                        .collect()
                }
            })
            .collect();
        let target_bytes = native_targets
            .iter()
            .map(|v| v.len() * std::mem::size_of::<f64>())
            .sum::<usize>();
        Self {
            inverter_mask,
            interval: None,
            memo: ProjectionMemo {
                payload_limit: payload_limit.saturating_sub(target_bytes),
                ..ProjectionMemo::default()
            },
            thermostats,
            projection: Projection::new(n),
            committed: Projection::new(n),
            targets: vec![0.; n],
            native_targets,
            first: vec![0; n],
            last: vec![0; n],
            indices: vec![0; n],
            unreached: false,
        }
    }
    fn choose<const SHARED: bool>(
        &mut self,
        initial: State,
        q: &Quarter,
        relays: &[RelayChoice],
        table: Option<&[f64]>,
        grid: &Grid,
        mut output: Option<&mut Choice>,
    ) -> Result<f64, String> {
        if q.room_floor_c.is_some() {
            return self
                .interval
                .get_or_insert_with(|| IntervalSearch::new(q.relay_w.len(), self.inverter_mask))
                .choose(
                    initial,
                    q,
                    relays,
                    Continuation {
                        table,
                        grid,
                        memo: &mut self.memo,
                        unreached: &mut self.unreached,
                    },
                    output,
                );
        }
        let room = if SHARED { q.room_target.as_ref() } else { None };
        let memo_row = self.memo.cursor;
        if self.memo.replay && output.is_none() {
            if let Some(row) = self.memo.rows.get(memo_row).copied().flatten() {
                let mut best = f64::INFINITY;
                let mut best_watts = f64::INFINITY;
                for action in &self.memo.actions[row.start..row.end] {
                    if let Some(value) = score(
                        q,
                        row.bounds,
                        action.next,
                        action.peak,
                        action.watts,
                        action.future.read(table),
                    ) {
                        self.unreached |= value.is_nan();
                        if best == f64::INFINITY
                            || value < best - 1e-9
                            || (value - best).abs() <= 1e-9 && action.watts < best_watts
                        {
                            best = value;
                            best_watts = action.watts;
                        }
                    }
                }
                return if best.is_finite() {
                    Ok(best)
                } else {
                    Err("No native room command fits the configured electrical headroom".into())
                };
            }
        }
        let capture = self.memo.enabled && !self.memo.replay && output.is_none();
        let memo_start = self.memo.actions.len();
        let memo_limit = self.memo.payload_limit / std::mem::size_of::<CachedAction>();
        let mut memo_complete = capture;
        let passive = temperature(q.transition, initial, 0.);
        let total: f64 =
            self.thermostats.iter().map(|t| t.power_w).sum::<f64>() + q.relay_w.iter().sum::<f64>();
        let full = temperature(q.transition, initial, total);
        for (j, t) in self.thermostats.iter().enumerate() {
            let last = ((t.maximum_c - t.minimum_c) / t.step_c + 1e-9).floor() as i64;
            let index = |c: f64| {
                (((c - t.minimum_c) / t.step_c).floor() as i64)
                    .max(0)
                    .min(last)
            };
            self.first[j] = index(initial.temperature.min(passive) + t.sensor_offset_c - 0.5);
            self.last[j] =
                (index(initial.temperature.max(full) + t.sensor_offset_c + 0.5) + 1).min(last);
            self.targets[j] = q.fixed_targets_c[j].unwrap_or(t.minimum_c);
        }
        committed_projection(
            q,
            self.thermostats,
            initial,
            &mut self.targets,
            &mut self.committed,
        );
        let mut best_score = f64::INFINITY;
        let mut best_watts = f64::INFINITY;
        let (first_room, last_room) = if SHARED && !self.thermostats.is_empty() {
            let native_margin = self
                .thermostats
                .iter()
                .filter(|t| !t.relay)
                .map(|t| t.step_c.max(0.5))
                .reduce(f64::max);
            // A relay's stop threshold is 0.25 °C above the target and
            // its start threshold is strict. Beyond these bounds the
            // reachable room temperatures cannot change either decision.
            let lower = initial.temperature.min(passive) - native_margin.unwrap_or(0.25);
            let upper = initial.temperature.max(full) + native_margin.unwrap_or(0.1);
            ((lower * 10.).floor() as i64, (upper * 10.).ceil() as i64)
        } else {
            (0, 0)
        };
        for relay in relays {
            // Only targets vary inside this loop. Reuse requires an exact
            // proof of every minute's latch decision, never similar outcomes.
            let mut projected = false;
            let mut evaluation: Option<(CachedAction, Option<f64>)> = None;
            self.indices.copy_from_slice(&self.first);
            let mut room_index = first_room;
            loop {
                let room_target = room.map(|room| {
                    room.fixed_c.unwrap_or(if room_index == first_room {
                        room.preferred_c
                    } else {
                        (room_index - 1) as f64 / 10.
                    })
                });
                for (j, t) in self.thermostats.iter().enumerate() {
                    // JavaScript Math.round rounds ties towards positive infinity.
                    self.targets[j] = if let (Some(room), Some(target)) = (room, room_target) {
                        room_device_target(room, q, j, t, target)
                    } else {
                        q.fixed_targets_c[j].unwrap_or_else(|| {
                            self.native_targets[j]
                                .get(self.indices[j] as usize)
                                .copied()
                                .unwrap_or_else(|| {
                                    js_round(
                                        (t.minimum_c + self.indices[j] as f64 * t.step_c) * 1e9,
                                    ) / 1e9
                                })
                        })
                    };
                }
                if !projected
                    || !self.projection.reproduces_targets(
                        &self.targets,
                        self.thermostats,
                        q.physics.relay_budget_w.is_some(),
                    )
                {
                    project_traced(
                        &q.physics,
                        self.thermostats,
                        initial,
                        &self.targets,
                        relay.watts,
                        &mut self.projection,
                    );
                    projected = true;
                    let action = CachedAction {
                        next: self.projection.state.temperature,
                        peak: self.projection.peak,
                        watts: relay.watts + self.projection.power.iter().sum::<f64>(),
                        future: grid.lookup(self.projection.state),
                    };
                    let value = score(
                        q,
                        RoomBounds {
                            passive,
                            committed_peak: self.committed.peak,
                            committed_next: self.committed.state.temperature,
                        },
                        action.next,
                        action.peak,
                        action.watts,
                        action.future.read(table),
                    );
                    evaluation = Some((action, value));
                    if capture {
                        if self.memo.actions.len() < memo_limit {
                            self.memo.actions.push(action);
                        } else {
                            memo_complete = false;
                        }
                    }
                }
                // The trace proves the complete physical outcome is identical.
                // Evaluate that outcome once while retaining every target action
                // and the original tie-breaking/order below.
                let (action, value) =
                    evaluation.expect("a room action must have a projected trajectory");
                let watts = action.watts;
                if let Some(value) = value {
                    self.unreached |= value.is_nan();
                    if best_score == f64::INFINITY
                        || value < best_score - 1e-9
                        || (value - best_score).abs() <= 1e-9 && watts < best_watts
                    {
                        best_score = value;
                        best_watts = watts;
                        if let Some(out) = output.as_deref_mut() {
                            out.room_target_c = room_target.unwrap_or(0.);
                            out.score = value;
                            out.watts = watts;
                            out.state = self.projection.state;
                            out.targets.copy_from_slice(&self.targets);
                            out.relays.copy_from_slice(&relay.on);
                            out.thermostat_w.copy_from_slice(&self.projection.power);
                        }
                    }
                }
                if let Some(room) = room {
                    if room.fixed_c.is_some() || room_index > last_room {
                        break;
                    }
                    room_index += 1;
                    continue;
                }
                // Same lexicographic Cartesian product as the original action list.
                let mut j = self.indices.len();
                while j > 0 {
                    j -= 1;
                    if q.fixed_targets_c[j].is_none() && self.indices[j] < self.last[j] {
                        self.indices[j] += 1;
                        break;
                    }
                    self.indices[j] = self.first[j];
                }
                if self.indices.is_empty()
                    || j == 0
                        && (q.fixed_targets_c[0].is_some() || self.indices[0] == self.first[0])
                {
                    break;
                }
            }
        }
        if capture {
            if self.memo.rows.len() <= memo_row {
                self.memo.rows.resize(memo_row + 1, None);
            }
            if memo_complete {
                self.memo.rows[memo_row] = Some(CachedRow {
                    start: memo_start,
                    end: self.memo.actions.len(),
                    bounds: RoomBounds {
                        passive,
                        committed_peak: self.committed.peak,
                        committed_next: self.committed.state.temperature,
                    },
                });
            } else {
                self.memo.actions.truncate(memo_start);
            }
        }
        if best_score == f64::INFINITY {
            return Err("No native room command fits the configured electrical headroom".into());
        }
        Ok(best_score)
    }
}
fn relay_choices(q: &Quarter) -> Vec<RelayChoice> {
    let mut rows = vec![RelayChoice {
        on: vec![],
        watts: 0.,
    }];
    for (j, w) in q.relay_w.iter().enumerate() {
        rows = rows
            .into_iter()
            .flat_map(|row| {
                let options = match q.fixed_relays[j] {
                    Some(on) => vec![on],
                    None => vec![false, true],
                };
                options.into_iter().map(move |on| {
                    let mut values = row.on.clone();
                    values.push(on);
                    RelayChoice {
                        on: values,
                        watts: row.watts + if on { *w } else { 0. },
                    }
                })
            })
            .collect();
    }
    rows
}
impl Input {
    pub(crate) fn validate_interval_power(&self) -> Result<(), String> {
        if let Some(heaters) = &self.interval_heaters {
            if self.quarters.iter().any(|q| q.room_floor_c.is_some())
                && (self
                    .quarters
                    .iter()
                    .any(|q| q.room_floor_c.is_none_or(|floor| !floor.is_finite()))
                    || self
                        .interval_initial_heating
                        .as_ref()
                        .is_none_or(|states| states.len() != heaters.len()))
            {
                return Err(
                    "Room control floors and latches must cover their interval heaters".into(),
                );
            }
            if !self.thermostats.is_empty() {
                return Err("Interval heating cannot contain native thermostat targets".into());
            }
            if self.quarters.iter().any(|q| {
                q.relay_w.len() != heaters.len()
                    || q.fixed_relays.len() != heaters.len()
                    || q.relay_w.iter().any(|w| !w.is_finite() || *w < 0.)
            }) {
                return Err("Interval heater commands do not match their equipment".into());
            }
            for (i, heater) in heaters.iter().enumerate() {
                if let IntervalHeaterPower::Fixed { on_w } = heater {
                    if !on_w.is_finite()
                        || *on_w <= 0.
                        || self.quarters.iter().any(|q| q.relay_w[i] != *on_w)
                    {
                        return Err(
                            "Fixed interval heater power differs from measured equipment draw"
                                .into(),
                        );
                    }
                }
            }
        }
        Ok(())
    }
}
pub fn plan(input: &Input) -> Result<Plan, String> {
    plan_with_memo_budget(input, 32 * 1024 * 1024)
}
/// The temperature rows of each quarter's table that the plan can read, as
/// inclusive row ranges; `None` for the first quarter, whose table is never
/// read. A room left alone cools no faster than its passive transition and a
/// room heated with everything it has warms no faster than its full one, so a
/// quarter's states lie between those two carried forward from the start, and
/// the rows a state's actions read are the two around each next temperature.
/// Returns `None` where the transition is not monotone, and the whole table is
/// then computed.
fn reachable_rows(input: &Input, grid: &Grid, top: f64) -> Option<Vec<Option<(usize, usize)>>> {
    // Minute steps and the quarter's own transition round differently.
    const SLACK_C: f64 = 1e-6;
    let thermostat_w: f64 = input.thermostats.iter().map(|t| t.power_w).sum();
    let mut rows = vec![None; input.quarters.len()];
    let (mut coldest, mut warmest) = (input.start_c, input.start_c);
    let row = |c: f64| {
        let position = ((c - grid.low) / grid.step)
            .max(0.)
            .min((grid.temperatures - 1) as f64);
        (position.floor() as usize).min(grid.temperatures - 2)
    };
    // A quarter's rows follow from the states of the quarter before it.
    for (rows, before) in rows.iter_mut().skip(1).zip(&input.quarters) {
        let s = before.transition;
        let heater_w = before
            .thermostat_power_w
            .as_ref()
            .map_or(thermostat_w, |w| w.iter().sum());
        let total = heater_w + before.relay_w.iter().sum::<f64>();
        // Written so that a NaN fails the test.
        if !(s.decay >= 0.
            && s.stored_heat_release >= 0.
            && s.gain_c_per_w >= 0.
            && total >= 0.
            && s.stored_heat_gain_c_per_w >= 0.
            && s.carry >= 0.
            && input.start_stored_heat_c >= 0.)
        {
            return None;
        }
        let idle = State {
            temperature: coldest,
            stored_heat: 0.,
            mask: 0,
        };
        let heated = State {
            temperature: warmest,
            stored_heat: top,
            mask: 0,
        };
        let passive = temperature(s, idle, 0.) - SLACK_C;
        let full = temperature(s, heated, total) + SLACK_C;
        if !(passive.is_finite() && full.is_finite()) {
            return None;
        }
        let (from, to) = (row(passive), row(full) + 1);
        *rows = Some((from, to));
        coldest = grid.low + from as f64 * grid.step;
        warmest = grid.low + to as f64 * grid.step;
    }
    Some(rows)
}
fn plan_with_memo_budget(input: &Input, payload_limit: usize) -> Result<Plan, String> {
    // A fully retained programme has no choices: replay its exact room kernel.
    if !input.quarters.is_empty()
        && input
            .quarters
            .iter()
            .all(|q| q.room_floor_c.is_some() && q.fixed_relays.iter().all(Option::is_some))
    {
        if let Some(plan) = interval_reference(input) {
            return Ok(plan);
        }
    }
    // Only the rows the plan can read are searched. Should a read ever fall
    // outside them, the whole table is computed instead, as it always was.
    if let Some(plan) = plan_rows(input, payload_limit, true, true)? {
        return Ok(plan);
    }
    plan_rows(input, payload_limit, false, true)?
        .ok_or_else(|| "Room search read a table cell it never computed".into())
}
/// `Ok(None)` when `restrict` left out a cell that the plan then read.
fn plan_rows(
    input: &Input,
    payload_limit: usize,
    restrict: bool,
    reuse_latches: bool,
) -> Result<Option<Plan>, String> {
    let Input {
        start_c,
        start_stored_heat_c,
        thermostats,
        quarters,
        interval_heaters: _,
        interval_initial_heating,
    } = input;
    input.validate_interval_power()?;
    if quarters.iter().any(|q| {
        q.thermostat_power_w
            .as_ref()
            .is_some_and(|power| power.len() != thermostats.len())
            || q.fixed_targets_c.len() != thermostats.len()
            || q.fixed_relays.len() != q.relay_w.len()
            || q.room_target
                .as_ref()
                .is_some_and(|room| room.fixed_switches.len() != thermostats.len())
    }) {
        return Err("Room command arrays do not match their devices".into());
    }
    let mut low = *start_c;
    let mut high = *start_c;
    for q in quarters {
        low = low.min(q.required_c).min(q.maximum_c);
        high = high.max(q.required_c).max(q.maximum_c);
    }
    low -= 2.;
    let delayed = quarters.iter().any(|q| q.transition.carry > 0.);
    let base_thermostat_w = thermostats.iter().map(|t| t.power_w).sum::<f64>();
    // The stored-heat coordinate is °C, never watts. Its monotone full-power
    // envelope bounds every reachable state even when gain/lag change by band.
    let mut stored_heat = *start_stored_heat_c;
    let mut top = stored_heat;
    for q in quarters {
        let power = q
            .thermostat_power_w
            .as_ref()
            .map_or(base_thermostat_w, |w| w.iter().sum())
            + q.relay_w.iter().sum::<f64>();
        stored_heat =
            q.transition.carry * stored_heat + q.transition.stored_heat_gain_c_per_w * power;
        top = top.max(stored_heat);
        // Include each interval's full-power equilibrium so interpolation
        // at the upper grid point cannot clip the following storage step.
        if q.transition.carry < 1. {
            top =
                top.max(q.transition.stored_heat_gain_c_per_w * power / (1. - q.transition.carry));
        }
    }
    let relay_only = !thermostats.is_empty() && thermostats.iter().all(|t| t.relay);
    let points = if !delayed || top == 0. {
        1
    } else if relay_only {
        // Binary relays use a smaller stored_heat-heat grid. The forward pass
        // still carries the actual continuous heat and projects each switch.
        4
    } else {
        7
    };
    let step = if delayed || thermostats.iter().any(|t| t.relay) {
        0.1
    } else {
        0.05
    };
    let controlled = quarters.iter().all(|q| q.room_floor_c.is_some()) && !quarters.is_empty();
    let latch_count = if controlled {
        input.interval_heaters.as_ref().map_or(0, Vec::len)
    } else {
        thermostats.len()
    };
    let grid = Grid {
        low,
        step,
        temperatures: (((high + 2. - low) / step).ceil() as usize + 1).max(2),
        stored_heat_step: if points > 1 {
            top / (points - 1) as f64
        } else {
            0.
        },
        points,
        masks: 1usize
            .checked_shl(latch_count as u32)
            .ok_or("Room latch grid size overflow")?,
    };
    let size = grid
        .temperatures
        .checked_mul(points)
        .and_then(|n| n.checked_mul(grid.masks))
        .ok_or("Room grid size overflow")?;
    let options: Vec<_> = quarters.iter().map(relay_choices).collect();
    let mut values: Vec<Vec<f64>> = vec![vec![]; quarters.len() + 1];
    // Outdoor draw is fixed per quarter and independent of the candidate target.
    // The exact target trace can continue to compare thermostat latch decisions.
    let quarter_thermostats: Vec<_> = quarters
        .iter()
        .map(|q| {
            q.thermostat_power_w.as_ref().map(|power| {
                thermostats
                    .iter()
                    .zip(power)
                    .map(|(t, &power_w)| Thermostat {
                        power_w,
                        ..t.clone()
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect();
    let mut search = Search::new(
        thermostats,
        inverter_mask(input.interval_heaters.as_deref()),
        payload_limit,
    );
    let reachable = if restrict {
        reachable_rows(input, &grid, top)
    } else {
        None
    };
    for i in (0..quarters.len()).rev() {
        search.thermostats = quarter_thermostats[i].as_deref().unwrap_or(thermostats);
        search
            .memo
            .quarter(&quarters[i], i.checked_sub(1).map(|j| &quarters[j]));
        // A cell left out stays NaN, so a read of it cannot pass for a value.
        let rows = match &reachable {
            Some(rows) => rows[i],
            None => Some((0, grid.temperatures - 1)),
        };
        let mut table = vec![if reachable.is_some() { f64::NAN } else { 0. }; size];
        let next = if i + 1 == quarters.len() {
            None
        } else {
            Some(values[i + 1].as_slice())
        };
        for t in rows.map_or(0..0, |(from, to)| from..to + 1) {
            for d in 0..points {
                let q = &quarters[i];
                let temperature = low + t as f64 * step;
                // Outside the floor deadband, the first admitted step erases
                // initial latches. Reuse only with a proof that admission cannot
                // distinguish them; retained finite goals have their own band.
                let same_latches = reuse_latches
                    && q.physics.steps > 0
                    && q.room_floor_c.is_some_and(|floor| {
                        let budget = q.room_floor_maximum_w.unwrap_or(q.maximum_w);
                        let all_fit = q.relay_w.iter().sum::<f64>() <= budget + 1e-6;
                        let retained_fit = q
                            .relay_w
                            .iter()
                            .enumerate()
                            .filter_map(|(j, w)| (q.fixed_relays[j] == Some(true)).then_some(*w))
                            .sum::<f64>()
                            <= budget + 1e-6;
                        let no_floor_memory =
                            temperature >= floor + 0.25 || temperature < floor && all_fit;
                        let goal_clear =
                            q.room_target
                                .as_ref()
                                .and_then(|r| r.fixed_c)
                                .is_none_or(|goal| {
                                    temperature >= goal.max(floor) + 0.25
                                        || temperature < goal.max(floor)
                                });
                        no_floor_memory
                            && goal_clear
                            && retained_fit
                            && q.maximum_w <= budget + 1e-6
                    });
                for mask in 0..grid.masks {
                    if mask > 0 && same_latches {
                        table[(t * points + d) * grid.masks + mask] =
                            table[(t * points + d) * grid.masks];
                        continue;
                    }
                    search.memo.cursor = (t * points + d) * grid.masks + mask;
                    let state = State {
                        temperature: low + t as f64 * step,
                        stored_heat: d as f64 * grid.stored_heat_step,
                        mask,
                    };
                    let q = &quarters[i];
                    table[(t * points + d) * grid.masks + mask] = if q.room_target.is_some() {
                        search.choose::<true>(state, q, &options[i], next, &grid, None)?
                    } else {
                        search.choose::<false>(state, q, &options[i], next, &grid, None)?
                    };
                }
            }
        }
        if reachable.is_some() && search.unreached {
            return Ok(None);
        }
        values[i] = table;
    }
    search.memo = ProjectionMemo::default();
    let mut result = Plan::default();
    let mut state = State {
        temperature: *start_c,
        stored_heat: *start_stored_heat_c,
        mask: if controlled {
            interval_initial_heating.as_ref().map_or(0, |states| {
                states
                    .iter()
                    .enumerate()
                    .fold(0, |mask, (j, on)| mask | (usize::from(*on) << j))
            })
        } else {
            thermostats
                .iter()
                .enumerate()
                .filter(|(_, t)| t.hvac_action == "heating")
                .map(|(j, _)| 1 << j)
                .sum()
        },
    };
    for (i, q) in quarters.iter().enumerate() {
        search.thermostats = quarter_thermostats[i].as_deref().unwrap_or(thermostats);
        let mut out = Choice {
            room_target_c: 0.,
            score: 0.,
            watts: 0.,
            targets: vec![0.; thermostats.len()],
            relays: vec![false; q.relay_w.len()],
            state,
            thermostat_w: vec![0.; thermostats.len()],
            interval_power_w: Vec::new(),
        };
        let next = if i + 1 == quarters.len() {
            None
        } else {
            Some(values[i + 1].as_slice())
        };
        if q.room_target.is_some() {
            search.choose::<true>(state, q, &options[i], next, &grid, Some(&mut out))?;
        } else {
            search.choose::<false>(state, q, &options[i], next, &grid, Some(&mut out))?;
        }
        result.power_w.push(out.watts);
        result.thermostat_w.push(out.thermostat_w);
        if controlled {
            result.interval_stored_heat_c.push(out.state.stored_heat);
            result.interval_power_w.push(out.interval_power_w);
            result.interval_heating.push(
                (0..latch_count)
                    .map(|j| out.state.mask & (1 << j) != 0)
                    .collect(),
            );
        }
        result.targets_c.push(out.targets);
        if q.room_target.is_some() {
            result.room_targets_c.push(out.room_target_c);
        }
        result.relays_on.push(out.relays);
        result.temperature_c.push(out.state.temperature);
        result
            .shortfall_c
            .push((q.required_c - out.state.temperature).max(0.));
        state = out.state;
    }
    if reachable.is_some() && search.unreached {
        return Ok(None);
    }
    if controlled {
        if let Some(reference) = interval_reference(input) {
            if !dominates_reference(input, &result, &reference) {
                result = reference;
            }
        }
    }
    if !controlled && quarters.iter().all(|q| q.room_target.is_some()) && !quarters.is_empty() {
        if let Some(reference) = literal_schedule(input, &quarter_thermostats) {
            if !dominates_reference(input, &result, &reference) {
                result = reference;
            }
        }
    }
    Ok(Some(result))
}

/// Current floor policy is the reference for finite interval room controls.
fn interval_reference(input: &Input) -> Option<Plan> {
    let count = input.interval_heaters.as_ref()?.len();
    let mut state = State {
        temperature: input.start_c,
        stored_heat: input.start_stored_heat_c,
        mask: input
            .interval_initial_heating
            .as_ref()?
            .iter()
            .enumerate()
            .fold(0, |mask, (j, on)| mask | (usize::from(*on) << j)),
    };
    let grid = Grid {
        low: 0.,
        step: 1.,
        temperatures: 2,
        stored_heat_step: 0.,
        points: 1,
        masks: 1 << count,
    };
    let mut work = IntervalSearch::new(count, inverter_mask(input.interval_heaters.as_deref()));
    let mut result = Plan::default();
    for q in &input.quarters {
        let on: Vec<_> = q
            .fixed_relays
            .iter()
            .map(|fixed| fixed.unwrap_or(false))
            .collect();
        let watts = on
            .iter()
            .zip(&q.relay_w)
            .filter_map(|(on, w)| on.then_some(*w))
            .sum();
        let opportunity = RelayChoice { on, watts };
        let mut out = Choice {
            room_target_c: 0.,
            score: 0.,
            watts: 0.,
            targets: vec![],
            relays: vec![false; count],
            state,
            thermostat_w: vec![],
            interval_power_w: vec![],
        };
        work.choose(
            state,
            q,
            &[opportunity],
            Continuation {
                table: None,
                grid: &grid,
                memo: &mut ProjectionMemo::default(),
                unreached: &mut false,
            },
            Some(&mut out),
        )
        .ok()?;
        state = out.state;
        result.power_w.push(out.watts);
        result.thermostat_w.push(vec![]);
        result.targets_c.push(vec![]);
        result.relays_on.push(out.relays);
        result.room_targets_c.push(out.room_target_c);
        result.interval_stored_heat_c.push(out.state.stored_heat);
        result.interval_power_w.push(out.interval_power_w);
        result
            .interval_heating
            .push((0..count).map(|j| state.mask & (1 << j) != 0).collect());
        result.temperature_c.push(state.temperature);
        result
            .shortfall_c
            .push((q.required_c - state.temperature).max(0.));
    }
    Some(result)
}

/// Replay literal comfort targets through the same actuator kernel as search.
/// Accepted native targets and fixed switches retain their exact authority.
fn literal_schedule(
    input: &Input,
    quarter_thermostats: &[Option<Vec<Thermostat>>],
) -> Option<Plan> {
    let mut result = Plan::default();
    let mut state = State {
        temperature: input.start_c,
        stored_heat: input.start_stored_heat_c,
        mask: input
            .thermostats
            .iter()
            .enumerate()
            .filter(|(_, t)| t.hvac_action == "heating")
            .map(|(j, _)| 1 << j)
            .sum(),
    };
    let mut projection = Projection::new(input.thermostats.len());
    let mut committed = Projection::new(input.thermostats.len());
    let mut committed_targets = vec![0.; input.thermostats.len()];
    for (i, q) in input.quarters.iter().enumerate() {
        let room = q.room_target.as_ref().expect("shared room");
        let target = room.fixed_c.unwrap_or(room.preferred_c);
        let thermostats = quarter_thermostats[i]
            .as_deref()
            .unwrap_or(&input.thermostats);
        let targets: Vec<_> = thermostats
            .iter()
            .enumerate()
            .map(|(j, t)| room_device_target(room, q, j, t, target))
            .collect();
        for (j, t) in thermostats.iter().enumerate() {
            committed_targets[j] = q.fixed_targets_c[j].unwrap_or(t.minimum_c);
        }
        committed_projection(
            q,
            thermostats,
            state,
            &mut committed_targets,
            &mut committed,
        );
        let mut relay_w = 0.;
        let relays: Vec<bool> = q
            .relay_w
            .iter()
            .enumerate()
            .map(|(j, watts)| {
                let on = q.fixed_relays[j]
                    .unwrap_or(state.temperature < target && relay_w + watts <= q.maximum_w + 1e-6);
                if on {
                    relay_w += watts;
                }
                on
            })
            .collect();
        project(
            &q.physics,
            thermostats,
            state,
            &targets,
            relay_w,
            &mut projection,
        );
        let bounds = RoomBounds {
            passive: temperature(q.transition, state, 0.),
            committed_peak: committed.peak,
            committed_next: committed.state.temperature,
        };
        score(
            q,
            bounds,
            projection.state.temperature,
            projection.peak,
            relay_w + projection.power.iter().sum::<f64>(),
            0.,
        )?;
        state = projection.state;
        result
            .power_w
            .push(relay_w + projection.power.iter().sum::<f64>());
        result.thermostat_w.push(projection.power.clone());
        result.targets_c.push(targets);
        result.relays_on.push(relays);
        result.temperature_c.push(state.temperature);
        result
            .shortfall_c
            .push((q.required_c - state.temperature).max(0.));
        result.room_targets_c.push(target);
    }
    Some(result)
}

/// Optional changes preserve satisfied quarters and may cost more when they
/// reduce degree-hours below comfort. Recovery remains useful even when the
/// equipment or thermal uncertainty leaves every quarter short of its target.
pub(crate) fn dominates_reference(input: &Input, proposal: &Plan, reference: &Plan) -> bool {
    let cost = |plan: &Plan| {
        input
            .quarters
            .iter()
            .enumerate()
            .map(|(i, q)| {
                let watts = plan.power_w[i];
                let solar = watts.min(q.surplus_w.max(0.));
                q.physics.hours / 1000.
                    * (q.export_sek_per_kwh * solar + q.import_sek_per_kwh * (watts - solar))
            })
            .sum::<f64>()
    };
    let shortfall = |plan: &Plan| {
        input
            .quarters
            .iter()
            .enumerate()
            .map(|(i, q)| {
                // Temperatures are interval endpoints. Use the same boundary
                // requirement as search, including the next comfort start.
                (q.required_c - plan.temperature_c[i]).max(0.) * q.physics.hours
            })
            .sum::<f64>()
    };
    let short = |plan: &Plan, i: usize| plan.temperature_c[i] < input.quarters[i].required_c - 1e-6;
    crate::room_policy::prefer_proposal(
        shortfall(proposal) - shortfall(reference),
        cost(proposal) - cost(reference),
        (0..input.quarters.len()).any(|i| short(proposal, i) && !short(reference, i)),
    )
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Outcome {
    Planned { plan: Box<Plan> },
    Failed { issue: String },
}
pub fn plan_json(bytes: &[u8]) -> Vec<u8> {
    let result = serde_json::from_slice::<Input>(bytes)
        .map_err(|e| format!("Invalid room input: {e}"))
        .and_then(|input| plan(&input));
    let outcome = match result {
        Ok(plan) => Outcome::Planned {
            plan: Box::new(plan),
        },
        Err(issue) => Outcome::Failed { issue },
    };
    serde_json::to_vec(&outcome).expect("finite room plan")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retained_inverter_runs_keep_heat_while_resistive_members_keep_their_goal() {
        // Synthetic mixed room: both opportunities are retained ON, but only
        // the inverter may run above the shared target. Floor and capacity remain.
        let step = serde_json::json!({"decay":1.,"offset_c":0.,"stored_heat_release":0.,
            "gain_c_per_w":0.00002,"stored_heat_gain_c_per_w":0.,"carry":0.});
        for (start, opportunity, budget, expected) in [
            (23., true, 1000., vec![400., 0.]),
            (23., false, 1000., vec![0., 0.]),
            (17., false, 1000., vec![400., 600.]),
            (23., true, 300., vec![0., 0.]),
        ] {
            let q = serde_json::json!({"hours":0.25,"steps":15,"step":step,"transition":step,
                "required_c":18.,"maximum_c":25.,"maximum_w":1000.,"relay_w":[400.,600.],
                "fixed_relays":[opportunity,opportunity],"fixed_targets_c":[],
                "import_sek_per_kwh":1.,"export_sek_per_kwh":0.,"surplus_w":0.,
                "room_floor_c":18.,"room_floor_maximum_w":budget,
                "room_target":{"preferred_c":18.,"fixed_c":20.,"fixed_switches":[]}});
            let input: Input = serde_json::from_value(serde_json::json!({"start_c":start,
                "start_stored_heat_c":0.,"thermostats":[],"quarters":[q.clone(),q],
                "interval_heaters":[{"kind":"inverter"},{"kind":"fixed","on_w":600.}],
                "interval_initial_heating":[true,true]}))
            .unwrap();
            let found = plan(&input).unwrap();
            assert_eq!(found.relays_on, vec![vec![opportunity, opportunity]; 2]);
            for powers in found.interval_power_w {
                for (actual, wanted) in powers.iter().zip(&expected) {
                    assert!((actual - wanted).abs() < 1e-9);
                }
            }
        }
    }

    #[test]
    fn finite_room_policy_memo_and_latch_reuse_are_exact() {
        let step = serde_json::json!({"decay":0.995,"offset_c":0.08,"stored_heat_release":0.05,
            "gain_c_per_w":0.00002,"stored_heat_gain_c_per_w":0.00001,"carry":0.9});
        for start in [17.9, 18.1, 18.4, 21.1] {
            for budget in [600., 1000.] {
                let quarters: Vec<_> = (0..6).map(|i| serde_json::json!({"hours":0.25,"steps":15,
                    "step":step,"transition":step,"required_c":18.,"maximum_c":25.,
                    "maximum_w":budget,"relay_w":[400.,600.],"fixed_relays":[null,null],"fixed_targets_c":[],
                    "import_sek_per_kwh":if i<3 {0.1} else {3.},"export_sek_per_kwh":0.,"surplus_w":0.,
                    "room_floor_c":18.,"room_floor_maximum_w":budget,
                    "room_target":{"preferred_c":18.,"fixed_c":null,"fixed_switches":[]}})).collect();
                let input: Input = serde_json::from_value(serde_json::json!({"start_c":start,"start_stored_heat_c":2.,
                    "thermostats":[],"quarters":quarters,"interval_heaters":[{"kind":"fixed","on_w":400.},{"kind":"fixed","on_w":600.}],
                    "interval_initial_heating":[true,false]})).unwrap();
                let full = plan_rows(&input, 0, false, false).unwrap().unwrap();
                for bytes in [0, 32 * 1024 * 1024] {
                    assert_eq!(
                        plan_rows(&input, bytes, false, true).unwrap().unwrap(),
                        full
                    );
                }
            }
        }
    }

    #[test]
    fn preserves_original_room_commands_and_physics() {
        let vectors: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../../tests/room-heating-native.fixture.json"
        ))
        .unwrap();
        for vector in vectors.as_array().unwrap() {
            let input: Input = serde_json::from_value(vector["input"].clone()).unwrap();
            let expected: Plan = serde_json::from_value(vector["plan"].clone()).unwrap();
            assert_eq!(plan(&input).unwrap(), expected, "{}", vector["name"]);
        }
    }

    #[test]
    fn memo_capacity_and_invalidation_preserve_all_original_results() {
        let vectors: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../../tests/room-heating-native.fixture.json"
        ))
        .unwrap();
        for vector in vectors.as_array().unwrap() {
            let input: Input = serde_json::from_value(vector["input"].clone()).unwrap();
            let expected: Plan = serde_json::from_value(vector["plan"].clone()).unwrap();
            // Zero storage, a partial-row budget, and several complete rows.
            // Changing-physics vectors invalidate kernels during these runs.
            for bytes in [0, 1, 64 * std::mem::size_of::<CachedAction>()] {
                assert_eq!(
                    plan_with_memo_budget(&input, bytes).unwrap(),
                    expected,
                    "{} with {bytes} memo bytes",
                    vector["name"]
                );
            }
        }
    }

    #[test]
    fn reachable_rows_give_the_full_table_plan_without_falling_back() {
        let vectors: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../../tests/room-heating-native.fixture.json"
        ))
        .unwrap();
        for vector in vectors.as_array().unwrap() {
            let input: Input = serde_json::from_value(vector["input"].clone()).unwrap();
            let full = plan_rows(&input, 32 * 1024 * 1024, false, true).unwrap();
            for bytes in [0, 32 * 1024 * 1024] {
                let restricted = plan_rows(&input, bytes, true, true).unwrap();
                assert!(
                    restricted.is_some(),
                    "{} read a cell outside its reachable rows",
                    vector["name"]
                );
                assert_eq!(restricted, full, "{}", vector["name"]);
            }
        }
    }

    #[test]
    fn a_transition_that_is_not_monotone_searches_the_whole_table() {
        let vectors: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../../tests/room-heating-native.fixture.json"
        ))
        .unwrap();
        let mut input: Input =
            serde_json::from_value(vectors.as_array().unwrap()[0]["input"].clone()).unwrap();
        let grid = Grid {
            low: 0.,
            step: 0.1,
            temperatures: 400,
            stored_heat_step: 0.,
            points: 1,
            masks: 1,
        };
        assert!(reachable_rows(&input, &grid, 1e6).is_some());
        input.quarters[0].transition.gain_c_per_w = -1e-6;
        assert!(reachable_rows(&input, &grid, 1e6).is_none());
        input.quarters[0].transition.gain_c_per_w = f64::NAN;
        assert!(reachable_rows(&input, &grid, 1e6).is_none());
    }

    #[test]
    fn boundary_coordinate_scale_is_in_physics_key_and_reachable_bounds() {
        let vectors: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../../tests/room-heating-native.fixture.json"
        ))
        .unwrap();
        let mut input: Input =
            serde_json::from_value(vectors.as_array().unwrap()[3]["input"].clone()).unwrap();
        input.start_stored_heat_c = 0.4;
        let key = physics_key(&input.quarters[0]);
        input.quarters[0].physics.memory_scale = Some(2.);
        input.quarters[0].transition.stored_heat_release *= 2.;
        input.quarters[0].transition.carry *= 2.;
        assert!(input.quarters[0].transition.carry > 1.);
        assert_ne!(physics_key(&input.quarters[0]), key);
        let full = plan_rows(&input, 0, false, true).unwrap();
        let restricted = plan_rows(&input, 32 * 1024 * 1024, true, true).unwrap();
        assert!(restricted.is_some());
        assert_eq!(restricted, full);
    }

    #[test]
    fn native_target_cache_is_bounded_and_retains_commands() {
        let mut thermostats = vec![Thermostat {
            minimum_c: 1.0000000005,
            maximum_c: 2.0000000005,
            step_c: 0.5,
            power_w: 800.,
            reservation_w: None,
            sensor_offset_c: 0.,
            hvac_action: "idle".into(),
            relay: false,
        }];
        let search = Search::new(&thermostats, 0, 128);
        assert_eq!(
            search.native_targets[0],
            vec![1.000000001, 1.500000001, 2.000000001]
        );
        assert_eq!(
            search.memo.payload_limit,
            128 - 3 * std::mem::size_of::<f64>()
        );
        let uncached = Search::new(&thermostats, 0, 0);
        assert!(uncached.native_targets[0].is_empty());
        thermostats[0].step_c = 1e-12;
        let oversized = Search::new(&thermostats, 0, 128);
        assert!(oversized.native_targets[0].is_empty());
        assert_eq!(oversized.memo.payload_limit, 128);
    }

    #[test]
    fn native_rounding_matches_javascript_half_boundaries() {
        assert_eq!(js_round(0.49999999999999994), 0.);
        assert_eq!(js_round(0.5), 1.);
        assert_eq!(js_round(-0.5).to_bits(), (-0.0_f64).to_bits());
        assert_eq!(js_round(-0.5000000000000001), -1.);
        assert_eq!(js_round(18_500_000_000.0), 18_500_000_000.0);
    }
}
