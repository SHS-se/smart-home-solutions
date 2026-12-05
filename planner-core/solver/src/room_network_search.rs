//! Coupled Boolean command refinement over immutable operator/trajectory pages.
//!
//! The mutable checkpoint holds programs, active physical states and gradients.
//! Operators are fetched once per quarter window and shared by a batch of edits;
//! they are never serialized back as part of the continuation. Final independent
//! stochastic qualification remains the publishing owner's responsibility.
use crate::room_network_forecast::deadline_flags;
use crate::{room_heating::Plan, room_network_forecast::UPPER_TEMPERATURE_EPS};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use shs_planner_models::room_network_operator::AffineRoomEndpoint;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::{any::Any, cell::RefCell, collections::VecDeque, rc::Rc};

pub const SEARCH_REVISION: &str = "coupled-probe-agenda-v13";
const EDIT_ALLOWANCE: usize = 768;
const VARIANT_ALLOWANCE: usize = 64;
const REFINEMENT_ALLOWANCE: usize = EDIT_ALLOWANCE - VARIANT_ALLOWANCE;
const VARIANT_TARGETS: usize = 8;
const SINGLE_SHORTLIST: usize = 32;
const PAIR_SIDE: usize = 8;
const LADDER_SIZE: usize = 3;
const TRIAL_BATCH_SIZE: usize = 32;
const WINDOW_QUARTERS: usize = 64;
const COLD_WINDOW_BYTES: usize = 1024 * 1024;
const EPS: f64 = 1e-8;

struct ImmutableCache<T> {
    entries: HashMap<String, (Rc<T>, usize)>,
    order: VecDeque<String>,
    used: usize,
    limit: usize,
}
impl<T> ImmutableCache<T> {
    fn new(limit: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            used: 0,
            limit,
        }
    }
    fn get(&mut self, key: &str) -> Option<Rc<T>> {
        self.entries.get(key).map(|entry| entry.0.clone())
    }
    fn has(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }
    fn put(&mut self, key: String, value: Rc<T>, bytes: usize) {
        if self.entries.contains_key(&key) {
            return;
        }
        let bytes = bytes + 2 * key.len() + 128;
        if bytes > self.limit {
            return;
        }
        while self.used + bytes > self.limit {
            let old = self.order.pop_front().unwrap();
            if let Some((_, size)) = self.entries.remove(&old) {
                self.used -= size;
            }
        }
        self.used += bytes;
        self.order.push_back(key.clone());
        self.entries.insert(key, (value, bytes));
    }
}
thread_local! {
    // Cache reuse is an optional performance property of a warm Wasm instance.
    // SQL pages remain authoritative; every cold/evicted entry requests exactly
    // the same immutable source, with no change to physics or search decisions.
    static OPERATORS:RefCell<ImmutableCache<AffineRoomEndpoint>>=RefCell::new(ImmutableCache::new(16*1024*1024));
    static AUXILIARY:RefCell<ImmutableCache<serde_json::Value>>=RefCell::new(ImmutableCache::new(1024*1024));
}
fn cache_key(identity: &str, key: &str) -> String {
    format!("{}:{identity}/{SEARCH_REVISION}/{key}", identity.len())
}
fn value_bytes(value: &serde_json::Value) -> usize {
    std::mem::size_of_val(value)
        + match value {
            serde_json::Value::String(s) => s.len(),
            serde_json::Value::Array(a) => a.iter().map(value_bytes).sum(),
            serde_json::Value::Object(o) => {
                o.iter().map(|(k, v)| k.len() + 48 + value_bytes(v)).sum()
            }
            _ => 0,
        }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchIntent {
    pub node_count: usize,
    pub rooms: Vec<SearchRoom>,
    pub fixed_heaters: Vec<SearchFixedHeater>,
    pub hours: Vec<f64>,
    pub headroom_w: Vec<f64>,
    pub import_sek_per_kwh: Vec<f64>,
    pub export_sek_per_kwh: Vec<f64>,
    pub surplus_w: Vec<f64>,
    pub literal: Vec<SearchProgram>,
    pub accepted: Option<Vec<SearchProgram>>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchRoom {
    pub node: usize,
    pub quarters: Vec<SearchQuarter>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchQuarter {
    pub required_c: f64,
    pub maximum_c: f64,
    pub maximum_w: f64,
    pub relay_w: Vec<f64>,
    pub fixed_relays: Vec<Option<bool>>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchFixedHeater {
    pub node: usize,
    pub watts: Vec<f64>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchProgram {
    pub relays_on: Vec<Vec<bool>>,
    pub room_targets_c: Vec<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ScenarioHeader {
    pub initial_state: Vec<f64>,
    pub weight: f64,
    pub operator_prefix: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchCatalog {
    pub identity: String,
    pub scenarios: Vec<ScenarioHeader>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchPage {
    pub key: String,
    pub value: serde_json::Value,
}
pub fn operator_key(prefix: &str, slot: usize) -> String {
    format!("{prefix}/{slot}")
}

/// Complete programs, ordered best first and frozen before certification.
/// Native certification supplies their final expected endpoint/mean forecasts.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchCandidate {
    pub plans: Vec<Plan>,
    pub objective: f64,
    pub trajectory_prefix: String,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct SearchWitness {
    pub attempted: usize,
    pub rejected_electrical: usize,
    pub rejected_nominal_upper: usize,
    pub accepted_improvements: usize,
    pub remaining_cold_degree_hours: f64,
    pub allowance_exhausted: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(from = "[usize;3]", into = "[usize;3]")]
struct Bit {
    room: usize,
    slot: usize,
    relay: usize,
}
impl From<[usize; 3]> for Bit {
    fn from([room, slot, relay]: [usize; 3]) -> Self {
        Self { room, slot, relay }
    }
}
impl From<Bit> for [usize; 3] {
    fn from(bit: Bit) -> Self {
        [bit.room, bit.slot, bit.relay]
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Edit {
    bits: Vec<Bit>,
    prediction: f64,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Program {
    id: usize,
    relays_on: Vec<Vec<Vec<bool>>>,
    objective: f64,
    cold_degree_hours: f64,
    policy: PolicySummary,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct RoundBest {
    bits: Vec<Bit>,
    proposal: Option<usize>,
    objective: f64,
    cold_degree_hours: f64,
    policy: PolicySummary,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct PolicySummary {
    #[serde(with = "crate::packed_f64")]
    room_cold_degree_hours: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    prefix_cost: Vec<f64>,
    new_miss: bool,
}
impl PolicySummary {
    fn new(rooms: usize) -> Self {
        Self {
            room_cold_degree_hours: vec![0.; rooms],
            prefix_cost: vec![0.; rooms],
            new_miss: false,
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RepairTarget {
    Temperature {
        slot: usize,
        node: usize,
        excess: f64,
    },
    RoomPower {
        slot: usize,
        room: usize,
        excess: f64,
    },
    HousePower {
        slot: usize,
        excess: f64,
    },
}
impl RepairTarget {
    fn slot(&self) -> usize {
        match *self {
            Self::Temperature { slot, .. }
            | Self::RoomPower { slot, .. }
            | Self::HousePower { slot, .. } => slot,
        }
    }
    fn excess(&self) -> f64 {
        match *self {
            Self::Temperature { excess, .. }
            | Self::RoomPower { excess, .. }
            | Self::HousePower { excess, .. } => excess,
        }
    }
}
/// Final one/two-pulse upper diversification lane over the retained programme.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct RepairLane {
    program: Program,
    target: Option<RepairTarget>,
    edit_key: String,
    #[serde(with = "crate::packed_f64")]
    gradient: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    adjoint: Vec<f64>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum IntentOrigin {
    Seed,
    Insertion { room: usize },
}
/// Search intent, separate from any provisional programme and from the
/// retained programme. Protected ON/OFF bits survive every rebase and
/// compensation; held relays are never listed.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct ProbeIntent {
    id: usize,
    origin: IntentOrigin,
    on: Vec<Bit>,
    off: Vec<Bit>,
    protected: bool,
    /// Monotone compensating removals carried into every later proposal.
    removed: Vec<Bit>,
    witness: Option<RepairTarget>,
    base_program: Option<usize>,
    visit: bool,
    outstanding: usize,
    succeeded: bool,
    failure: Option<ProbeFailure>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct ProbeFailure {
    removed: Vec<Bit>,
    target: RepairTarget,
    base_program: usize,
}
/// A queued compensation, rebased onto the latest retained programme each
/// time it is composed into a regular lane batch.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Proposal {
    id: usize,
    intent: usize,
    on: Vec<Bit>,
    off: Vec<Bit>,
    prediction: f64,
}
/// Operator-only reverse pass for one blocked target, carried beside the
/// retained programme's ordinary backward sweep.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct ProbeSweep {
    intent: usize,
    target: Option<RepairTarget>,
    #[serde(with = "crate::packed_f64")]
    gradient: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    adjoint: Vec<f64>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Blocked {
    on: Vec<Bit>,
    off: Vec<Bit>,
    priority: f64,
    target: RepairTarget,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct LanePage {
    edits: Vec<Edit>,
    proposals: Vec<Option<usize>>,
    fresh: Vec<bool>,
}
enum LaneResult {
    Retired,
    Admissible,
    Failed(Option<RepairTarget>),
}
/// Exact memo entry: maximal inclusive runs of flat command indices that
/// differ from literal, and the admissible objective when full replay passed.
/// Runs avoid repeatedly transporting each quarter of the same heating run.
type MemoEntry = (Vec<[u32; 2]>, Option<f64>);
#[derive(Clone, Debug, Deserialize, Serialize)]
struct UpperTarget {
    slot: usize,
    node: usize,
    temperature: f64,
    slack: f64,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct VariantWork {
    targets: Vec<UpperTarget>,
    target_index: usize,
    one: Option<Program>,
    two: Option<Program>,
    one_effect: f64,
    two_effect: f64,
    pending: Vec<Program>,
    pulse_count: usize,
    single_bits: Vec<Bit>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    References,
    VariantScan,
    VariantBackward,
    VariantRank,
    VariantTrials,
    VariantReplay,
    Backward,
    Rank,
    Trial,
    Choose,
    Replay,
    Complete,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchWork {
    pub revision: String,
    pub identity: String,
    pub cursor: usize,
    phase: Phase,
    slot: usize,
    round: usize,
    incumbent: Program,
    ladder: Vec<Program>,
    #[serde(with = "crate::packed_f64")]
    states: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    adjoint: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    gradient: Vec<f64>,
    batch: usize,
    batches: usize,
    batch_active: Vec<bool>,
    #[serde(with = "crate::packed_f64")]
    batch_objective: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    batch_cold: Vec<f64>,
    batch_policy: Vec<PolicySummary>,
    batch_failure: Vec<Option<RepairTarget>>,
    literal_policy: PolicySummary,
    literal_feasible: bool,
    mandatory: Program,
    batch_started: bool,
    round_best: Option<RoundBest>,
    ordinary_round: bool,
    repair: Option<RepairLane>,
    variants: Option<VariantWork>,
    reference_objective: f64,
    agenda: Vec<ProbeIntent>,
    proposals: Vec<Proposal>,
    probe: Option<ProbeSweep>,
    blocked: Vec<Option<Blocked>>,
    memo: Vec<MemoEntry>,
    next_id: usize,
    #[serde(with = "crate::packed_f64")]
    batch_effect: Vec<f64>,
    witness: SearchWitness,
}
#[derive(Deserialize)]
pub struct SearchWindowInput {
    pub intent: SearchIntent,
    pub catalog: SearchCatalog,
    pub work: Option<SearchWork>,
    pub pages: Vec<SearchPage>,
    pub max_work: usize,
    pub max_elapsed_ms: Option<u32>,
}
#[derive(Serialize)]
pub struct SearchAdvanced {
    pub work: SearchWork,
    pub complete: bool,
    pub put_pages: Vec<SearchPage>,
    pub requests: Vec<String>,
    pub candidates: Vec<SearchCandidate>,
    pub witness: SearchWitness,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct ReferencePage {
    #[serde(with = "crate::packed_f64")]
    literal: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    mandatory: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    literal_shortfall: Vec<f64>,
    literal_feasible: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct TracePage {
    #[serde(with = "crate::packed_f64")]
    scenario_temperature_c: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    temperature_c: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    shortfall: Vec<f64>,
}
struct Pages<'a> {
    identity: &'a str,
    input: HashMap<&'a str, &'a serde_json::Value>,
    writes: Vec<SearchPage>,
    // Request-local decoded immutable pages. Replaying many quarters against
    // one lane page must not deserialize its complete command edits each time.
    decoded: RefCell<HashMap<String, Rc<dyn Any>>>,
}
impl<'a> Pages<'a> {
    fn new(input: &'a [SearchPage], identity: &'a str) -> Self {
        Self {
            identity,
            input: input.iter().map(|p| (p.key.as_str(), &p.value)).collect(),
            writes: vec![],
            decoded: RefCell::new(HashMap::new()),
        }
    }
    fn value(&self, key: &str) -> Option<&serde_json::Value> {
        self.writes
            .iter()
            .rev()
            .find(|p| p.key == key)
            .map(|p| &p.value)
            .or_else(|| self.input.get(key).copied())
    }
    fn get<T: DeserializeOwned + 'static>(&self, key: &str) -> Result<Option<Rc<T>>, String> {
        if let Some(value) = self.decoded.borrow().get(key) {
            return value
                .clone()
                .downcast::<T>()
                .map(Some)
                .map_err(|_| format!("Search page type changed: {key}"));
        }
        let cache_key = cache_key(self.identity, key);
        let value = if let Some(value) = self.value(key) {
            let value = Rc::new(value.clone());
            AUXILIARY.with(|c| {
                c.borrow_mut()
                    .put(cache_key.clone(), value.clone(), value_bytes(&value))
            });
            Some(value)
        } else {
            AUXILIARY.with(|c| c.borrow_mut().get(&cache_key))
        };
        let decoded: Option<T> = value
            .map(|v| {
                serde_json::from_value((*v).clone())
                    .map_err(|e| format!("Invalid search page {key}: {e}"))
            })
            .transpose()?;
        Ok(decoded.map(|value| {
            let value = Rc::new(value);
            self.decoded
                .borrow_mut()
                .insert(key.to_owned(), value.clone());
            value
        }))
    }
    fn put<T: Serialize>(&mut self, key: String, value: &T) -> Result<(), String> {
        let value = serde_json::to_value(value).map_err(|e| e.to_string())?;
        if let Some(prior) = self.value(&key) {
            if prior != &value {
                return Err(format!("Immutable search page changed: {key}"));
            }
            return Ok(());
        }
        let id = cache_key(self.identity, &key);
        self.decoded.borrow_mut().remove(&key);
        let cached = Rc::new(value.clone());
        AUXILIARY.with(|c| c.borrow_mut().put(id, cached.clone(), value_bytes(&cached)));
        self.writes.push(SearchPage { key, value });
        Ok(())
    }
}
fn reference_key(identity: &str, slot: usize) -> String {
    format!("search/{identity}/reference/{slot}")
}
fn trace_prefix(identity: &str, id: usize) -> String {
    format!("search/{identity}/trajectory/{id}")
}
fn trace_key(identity: &str, id: usize, slot: usize) -> String {
    operator_key(&trace_prefix(identity, id), slot)
}
fn edit_key(identity: &str, round: usize, batch: usize) -> String {
    format!("search/{identity}/edits/{round}/{batch}")
}
fn normalize_catalog(
    network: &SearchIntent,
    catalog: &SearchCatalog,
) -> Result<Vec<ScenarioHeader>, String> {
    if catalog.identity.is_empty() {
        return Err("Room search requires a frozen artifact identity".into());
    }
    let mut scenarios: Vec<_> = catalog
        .scenarios
        .iter()
        .filter(|s| s.weight != 0.)
        .cloned()
        .collect();
    let total: f64 = scenarios.iter().map(|s| s.weight).sum();
    if scenarios.is_empty()
        || !total.is_finite()
        || total <= 0.
        || scenarios.iter().enumerate().any(|(i, s)| {
            !s.weight.is_finite()
                || s.weight < 0.
                || s.initial_state.len() != 2 * network.node_count
                || s.initial_state.iter().any(|v| !v.is_finite())
                || s.operator_prefix.is_empty()
                || scenarios[..i]
                    .iter()
                    .any(|p| p.operator_prefix == s.operator_prefix)
        })
    {
        return Err("Invalid frozen room search guidance scenarios".into());
    }
    for scenario in &mut scenarios {
        scenario.weight /= total;
    }
    Ok(scenarios)
}
fn literal_program(network: &SearchIntent) -> Program {
    Program {
        id: 0,
        relays_on: network
            .literal
            .iter()
            .map(|p| p.relays_on.clone())
            .collect(),
        objective: 0.,
        cold_degree_hours: 0.,
        policy: PolicySummary::new(network.rooms.len()),
    }
}
fn mandatory_program(network: &SearchIntent) -> Program {
    Program {
        id: 2 * EDIT_ALLOWANCE + 1,
        relays_on: network
            .rooms
            .iter()
            .map(|r| {
                r.quarters
                    .iter()
                    .map(|q| q.fixed_relays.iter().map(|f| f.unwrap_or(false)).collect())
                    .collect()
            })
            .collect(),
        objective: 0.,
        cold_degree_hours: 0.,
        policy: PolicySummary::new(network.rooms.len()),
    }
}
fn initial_states(scenarios: &[ScenarioHeader], programs: usize) -> Vec<f64> {
    (0..programs)
        .flat_map(|_| {
            scenarios
                .iter()
                .flat_map(|s| s.initial_state.iter().copied())
        })
        .collect()
}
fn program_watts(network: &SearchIntent, program: &Program, slot: usize) -> Vec<f64> {
    let mut watts = vec![0.; network.node_count];
    for h in &network.fixed_heaters {
        watts[h.node] = h.watts[slot];
    }
    for (r, room) in network.rooms.iter().enumerate() {
        watts[room.node] = room.quarters[slot]
            .relay_w
            .iter()
            .zip(&program.relays_on[r][slot])
            .filter_map(|(w, on)| on.then_some(*w))
            .sum();
    }
    watts
}
fn edited_watts(
    network: &SearchIntent,
    program: &Program,
    base: &[f64],
    edit: &Edit,
    slot: usize,
) -> Vec<f64> {
    let mut watts = base.to_vec();
    let start = edit.bits.partition_point(|b| b.slot < slot);
    let end = edit.bits.partition_point(|b| b.slot <= slot);
    let bits = &edit.bits[start..end];
    let mut prior = None;
    for bit in bits {
        if prior == Some(bit.room) {
            continue;
        }
        prior = Some(bit.room);
        let room = &network.rooms[bit.room];
        watts[room.node] = room.quarters[slot]
            .relay_w
            .iter()
            .enumerate()
            .filter_map(|(relay, power)| {
                let toggled = bits.iter().any(|b| b.room == bit.room && b.relay == relay);
                (program.relays_on[bit.room][slot][relay] ^ toggled).then_some(*power)
            })
            .sum();
    }
    watts
}
fn mandatory_watts(network: &SearchIntent, slot: usize) -> Vec<f64> {
    let mut watts = vec![0.; network.node_count];
    for h in &network.fixed_heaters {
        watts[h.node] = h.watts[slot];
    }
    for room in &network.rooms {
        let q = &room.quarters[slot];
        watts[room.node] = q
            .relay_w
            .iter()
            .zip(&q.fixed_relays)
            .filter_map(|(w, on)| (*on == Some(true)).then_some(*w))
            .sum();
    }
    watts
}
fn power_feasible(network: &SearchIntent, slot: usize, watts: &[f64]) -> bool {
    let fixed = mandatory_watts(network, slot);
    for room in &network.rooms {
        if watts[room.node] > room.quarters[slot].maximum_w.max(fixed[room.node]) + EPS {
            return false;
        }
    }
    let total: f64 = network.rooms.iter().map(|r| watts[r.node]).sum();
    let mandatory: f64 = network.rooms.iter().map(|r| fixed[r.node]).sum();
    total <= network.headroom_w[slot].max(mandatory) + EPS
}
fn first_power_target(
    network: &SearchIntent,
    program: &Program,
    edit: &Edit,
) -> Option<RepairTarget> {
    let mut prior = None;
    for b in &edit.bits {
        if prior == Some(b.slot) {
            continue;
        }
        prior = Some(b.slot);
        let base = program_watts(network, program, b.slot);
        let watts = edited_watts(network, program, &base, edit, b.slot);
        if let Some(target) = power_target(network, b.slot, &watts) {
            return Some(target);
        }
    }
    None
}
fn costs(network: &SearchIntent, slot: usize, temperature: &[f64], watts: &[f64]) -> (f64, f64) {
    let total: f64 = network.rooms.iter().map(|r| watts[r.node]).sum();
    let solar = total.min(network.surplus_w[slot].max(0.));
    let h = network.hours[slot];
    let mut objective = h / 1000.
        * (solar * network.export_sek_per_kwh[slot]
            + (total - solar) * network.import_sek_per_kwh[slot]);
    let mut cold = 0.;
    for room in &network.rooms {
        let q = &room.quarters[slot];
        let t = temperature[room.node];
        let short = (q.required_c - t).max(0.);
        cold += h * short;
        objective += h * (10_000. * short + 1_000. * (t - q.maximum_c).max(0.));
    }
    (objective, cold)
}
fn accumulate_policy(
    network: &SearchIntent,
    slot: usize,
    trace: &TracePage,
    watts: &[f64],
    reference: Option<&ReferencePage>,
    summary: &mut PolicySummary,
) {
    let mut prefix_watts = 0.;
    for (r, room) in network.rooms.iter().enumerate() {
        summary.room_cold_degree_hours[r] += network.hours[slot] * trace.shortfall[r];
        if let Some(reference) = reference {
            summary.new_miss |=
                deadline_flags(trace.shortfall[r], reference.literal_shortfall[r]).0;
        }
        prefix_watts += watts[room.node];
        let solar = prefix_watts.min(network.surplus_w[slot].max(0.));
        summary.prefix_cost[r] += network.hours[slot] / 1000.
            * (solar * network.export_sek_per_kwh[slot]
                + (prefix_watts - solar) * network.import_sek_per_kwh[slot]);
    }
}
fn comfort_preserved(
    candidate: &PolicySummary,
    literal: &PolicySummary,
    literal_feasible: bool,
) -> bool {
    !literal_feasible
        || (!candidate.new_miss
            && candidate
                .room_cold_degree_hours
                .iter()
                .zip(&literal.room_cold_degree_hours)
                .all(|(a, b)| a - b <= EPS))
}
fn policy_admissible(
    candidate: &PolicySummary,
    literal: &PolicySummary,
    literal_feasible: bool,
) -> bool {
    if !literal_feasible {
        return true;
    }
    if !comfort_preserved(candidate, literal, true) {
        return false;
    }
    let mut shortfall_difference = 0.;
    for r in 0..candidate.room_cold_degree_hours.len() {
        shortfall_difference +=
            candidate.room_cold_degree_hours[r] - literal.room_cold_degree_hours[r];
        if !crate::room_policy::prefer_proposal(
            shortfall_difference,
            candidate.prefix_cost[r] - literal.prefix_cost[r],
            candidate.new_miss,
        ) {
            return false;
        }
    }
    true
}
fn load_operators(
    pages: &Pages<'_>,
    scenarios: &[ScenarioHeader],
    slot: usize,
    nodes: usize,
) -> Result<Option<Vec<Rc<AffineRoomEndpoint>>>, String> {
    // Pin every cached member before admitting missing ones. With a cache too
    // small for a full quarter, insertion must not evict an unprovided member
    // that the current window already promised to supply from memory.
    let cached: Vec<_> = scenarios
        .iter()
        .map(|s| {
            OPERATORS.with(|c| {
                c.borrow_mut().get(&cache_key(
                    pages.identity,
                    &operator_key(&s.operator_prefix, slot),
                ))
            })
        })
        .collect();
    let mut operators = vec![];
    for (s, cached) in scenarios.iter().zip(cached) {
        let key = operator_key(&s.operator_prefix, slot);
        let id = cache_key(pages.identity, &key);
        let op = if let Some(op) = cached {
            op
        } else {
            let Some(value) = pages.value(&key) else {
                return Ok(None);
            };
            let op: AffineRoomEndpoint = serde_json::from_value(value.clone())
                .map_err(|e| format!("Invalid search operator page {key}: {e}"))?;
            op.validate()
                .map_err(|e| format!("Invalid search operator page {key}: {e}"))?;
            if op.dimension() != nodes {
                return Err("Search operator dimensions changed".into());
            }
            let op = Rc::new(op);
            OPERATORS.with(|c| c.borrow_mut().put(id, op.clone(), op.payload_bytes()));
            op
        };
        if op.dimension() != nodes {
            return Err("Search operator dimensions changed".into());
        }
        operators.push(op);
    }
    Ok(Some(operators))
}
fn advance_program(
    network: &SearchIntent,
    scenarios: &[ScenarioHeader],
    operators: &[Rc<AffineRoomEndpoint>],
    states: &mut [f64],
    watts: &[f64],
    slot: usize,
) -> (TracePage, f64, f64) {
    let n = network.node_count;
    let d = 2 * n;
    let mut trace = TracePage {
        scenario_temperature_c: vec![0.; scenarios.len() * n],
        temperature_c: vec![0.; n],
        shortfall: vec![0.; network.rooms.len()],
    };
    let mut objective = 0.;
    let mut cold = 0.;
    for (s, scenario) in scenarios.iter().enumerate() {
        let end = operators[s].advance(&states[s * d..(s + 1) * d], watts);
        states[s * d..(s + 1) * d].copy_from_slice(&end);
        let (cost, short) = costs(network, slot, &end, watts);
        objective += scenario.weight * cost;
        cold += scenario.weight * short;
        for (i, temperature) in end.iter().take(n).enumerate() {
            trace.scenario_temperature_c[s * n + i] = *temperature;
            trace.temperature_c[i] += scenario.weight * temperature;
        }
        for (r, room) in network.rooms.iter().enumerate() {
            trace.shortfall[r] +=
                scenario.weight * (room.quarters[slot].required_c - end[room.node]).max(0.);
        }
    }
    (trace, objective, cold)
}
fn exceeds_upper(
    network: &SearchIntent,
    slot: usize,
    temperature: &[f64],
    reference: &ReferencePage,
) -> bool {
    network.rooms.iter().any(|room| {
        temperature[room.node]
            > room.quarters[slot]
                .maximum_c
                .max(if reference.literal_feasible {
                    reference.literal[room.node]
                } else {
                    f64::NEG_INFINITY
                })
                .max(reference.mandatory[room.node])
                + UPPER_TEMPERATURE_EPS
    })
}
fn plans(network: &SearchIntent, program: &Program) -> Vec<Plan> {
    network
        .rooms
        .iter()
        .enumerate()
        .map(|(r, room)| Plan {
            relays_on: program.relays_on[r].clone(),
            targets_c: vec![vec![]; network.hours.len()],
            room_targets_c: network.literal[r].room_targets_c.clone(),
            interval_power_w: Vec::new(),
            interval_heating: Vec::new(),
            interval_stored_heat_c: Vec::new(),
            power_w: room
                .quarters
                .iter()
                .enumerate()
                .map(|(slot, q)| {
                    q.relay_w
                        .iter()
                        .zip(&program.relays_on[r][slot])
                        .filter_map(|(w, on)| on.then_some(*w))
                        .sum()
                })
                .collect(),
            thermostat_w: vec![vec![]; network.hours.len()],
            temperature_c: vec![],
            shortfall_c: vec![],
        })
        .collect()
}
fn start_variant_trials(
    network: &SearchIntent,
    scenarios: &[ScenarioHeader],
    work: &mut SearchWork,
    pages: &mut Pages<'_>,
    edits: Vec<Edit>,
) -> Result<(), String> {
    // Known failures cannot become a diversification candidate; retire them
    // before the central grant owner reserves any lane.
    let offsets = bit_offsets(network);
    let base = command_key(network, &work.incumbent.relays_on);
    let mut seen = BTreeSet::new();
    let mut fresh = vec![];
    let mut selected = vec![];
    let mut reserved = 0;
    let remaining = EDIT_ALLOWANCE.saturating_sub(work.witness.attempted);
    for edit in edits {
        let key = toggled_key(&base, &edit.bits, &offsets);
        let known = memo_find(&work.memo, &key);
        if key == base || known == Some(None) || !seen.insert(key) {
            continue;
        }
        let is_fresh = known.is_none();
        if is_fresh && reserved == remaining {
            continue;
        }
        reserved += usize::from(is_fresh);
        selected.push(edit);
        fresh.push(is_fresh);
    }
    let edits = selected;
    if edits.is_empty() {
        // Memoized failures must advance the finite target agenda, rather
        // than repeatedly revisiting a target without spending a grant.
        work.variants.as_mut().unwrap().target_index += 1;
        next_variant_target(network, scenarios, work);
        return Ok(());
    }
    let v = work.variants.as_ref().unwrap();
    let key = format!(
        "search/{}/quantum/{}/{}",
        work.identity, v.target_index, v.pulse_count
    );
    pages.put(
        key.clone(),
        &LanePage {
            proposals: vec![None; edits.len()],
            edits: edits.clone(),
            fresh,
        },
    )?;
    work.repair.as_mut().unwrap().edit_key = key;
    reserve(work, reserved);
    work.states = initial_states(scenarios, edits.len());
    work.batch_active = vec![true; edits.len()];
    work.batch_objective = vec![0.; edits.len()];
    work.batch_cold = vec![0.; edits.len()];
    work.batch_effect = vec![0.; edits.len()];
    work.batch_policy = vec![PolicySummary::new(network.rooms.len()); edits.len()];
    work.slot = 0;
    work.phase = Phase::VariantTrials;
    Ok(())
}
fn start_backward(network: &SearchIntent, scenarios: &[ScenarioHeader], work: &mut SearchWork) {
    let (slots, n) = (network.hours.len(), network.node_count);
    work.slot = slots - 1;
    work.phase = Phase::Backward;
    work.adjoint = vec![0.; scenarios.len() * 2 * n];
    work.gradient = vec![0.; slots * n];
    work.round_best = None;
    work.probe = None;
    // One pending intent per sweep, rotated to the back for fairness. Its
    // target pullback uses operators only and shares this sweep's windows.
    if let Some(index) = work.agenda.iter().position(|i| i.visit) {
        let intent = work.agenda.remove(index);
        let mut gradient = vec![0.; slots * n];
        let mut adjoint = vec![];
        match intent.witness.as_ref() {
            Some(RepairTarget::RoomPower { slot, room, .. }) => {
                gradient[*slot * n + network.rooms[*room].node] = 1.;
            }
            Some(RepairTarget::HousePower { slot, .. }) => {
                for room in &network.rooms {
                    gradient[*slot * n + room.node] = 1.;
                }
            }
            Some(RepairTarget::Temperature { .. }) => {
                adjoint = vec![0.; scenarios.len() * 2 * n];
            }
            None => {}
        }
        work.probe = Some(ProbeSweep {
            intent: intent.id,
            target: intent.witness.clone(),
            gradient,
            adjoint,
        });
        work.agenda.push(intent);
    }
}

fn power_target(network: &SearchIntent, slot: usize, watts: &[f64]) -> Option<RepairTarget> {
    let mandatory = mandatory_watts(network, slot);
    for (r, room) in network.rooms.iter().enumerate() {
        let excess = watts[room.node] - room.quarters[slot].maximum_w.max(mandatory[room.node]);
        if excess > EPS {
            return Some(RepairTarget::RoomPower {
                slot,
                room: r,
                excess,
            });
        }
    }
    let total: f64 = network.rooms.iter().map(|r| watts[r.node]).sum();
    let fixed: f64 = network.rooms.iter().map(|r| mandatory[r.node]).sum();
    let excess = total - network.headroom_w[slot].max(fixed);
    (excess > EPS).then_some(RepairTarget::HousePower { slot, excess })
}
fn first_repair_target(
    network: &SearchIntent,
    slot: usize,
    temperature: &[f64],
    watts: &[f64],
    reference: &ReferencePage,
) -> Option<RepairTarget> {
    if let Some(target) = power_target(network, slot, watts) {
        return Some(target);
    }
    network
        .rooms
        .iter()
        .filter_map(|room| {
            let upper = room.quarters[slot]
                .maximum_c
                .max(if reference.literal_feasible {
                    reference.literal[room.node]
                } else {
                    f64::NEG_INFINITY
                })
                .max(reference.mandatory[room.node]);
            let excess = temperature[room.node] - upper;
            (excess > UPPER_TEMPERATURE_EPS).then_some((room.node, excess))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(node, excess)| RepairTarget::Temperature { slot, node, excess })
}

fn canonical(bits: &mut Vec<Bit>) {
    bits.sort_by_key(|b| (b.slot, b.room, b.relay));
    bits.dedup();
}
fn held(network: &SearchIntent, bit: &Bit) -> bool {
    network.rooms[bit.room].quarters[bit.slot].fixed_relays[bit.relay].is_some()
}
fn bit_offsets(network: &SearchIntent) -> Vec<Vec<u32>> {
    let mut next = 0u32;
    let mut offsets = Vec::with_capacity(network.rooms.len());
    for room in &network.rooms {
        let mut row = Vec::with_capacity(room.quarters.len());
        for q in &room.quarters {
            row.push(next);
            next += q.relay_w.len() as u32;
        }
        offsets.push(row);
    }
    offsets
}
/// Exact canonical identity of a complete command vector: every flat relay
/// index that differs from the frozen literal programme. No hash can retire a
/// lane, so a collision can never suppress a valid candidate.
fn command_key(network: &SearchIntent, relays: &[Vec<Vec<bool>>]) -> Vec<u32> {
    let mut key = vec![];
    let mut index = 0u32;
    for (r, room) in relays.iter().enumerate() {
        for (slot, row) in room.iter().enumerate() {
            for (relay, on) in row.iter().enumerate() {
                if *on != network.literal[r].relays_on[slot][relay] {
                    key.push(index);
                }
                index += 1;
            }
        }
    }
    key
}
fn toggled_key(base: &[u32], bits: &[Bit], offsets: &[Vec<u32>]) -> Vec<u32> {
    let mut toggles: Vec<u32> = bits
        .iter()
        .map(|b| offsets[b.room][b.slot] + b.relay as u32)
        .collect();
    toggles.sort_unstable();
    toggles.dedup();
    let (mut a, mut b) = (0, 0);
    let mut key = Vec::with_capacity(base.len() + toggles.len());
    while a < base.len() || b < toggles.len() {
        if b == toggles.len() || (a < base.len() && base[a] < toggles[b]) {
            key.push(base[a]);
            a += 1;
        } else if a == base.len() || toggles[b] < base[a] {
            key.push(toggles[b]);
            b += 1;
        } else {
            a += 1;
            b += 1;
        }
    }
    key
}
fn command_runs(key: &[u32]) -> Vec<[u32; 2]> {
    let mut runs: Vec<[u32; 2]> = vec![];
    for &index in key {
        if let Some(last) = runs
            .last_mut()
            .filter(|last| last[1].checked_add(1) == Some(index))
        {
            last[1] = index;
        } else {
            runs.push([index, index]);
        }
    }
    runs
}
fn memo_find(memo: &[MemoEntry], key: &[u32]) -> Option<Option<f64>> {
    let key = command_runs(key);
    memo.binary_search_by(|entry| entry.0.as_slice().cmp(&key))
        .ok()
        .map(|i| memo[i].1)
}
fn memo_put(memo: &mut Vec<MemoEntry>, key: Vec<u32>, outcome: Option<f64>) {
    let key = command_runs(&key);
    match memo.binary_search_by(|entry| entry.0.as_slice().cmp(&key)) {
        Ok(i) => memo[i].1 = outcome,
        Err(i) => memo.insert(i, (key, outcome)),
    }
}
/// The single grant owner: one reservation per new complete programme lane.
/// Resumed, no-op, duplicate and known-failed lanes never reach it.
fn reserve(work: &mut SearchWork, lanes: usize) {
    work.witness.attempted += lanes;
}
fn edit_between<'a>(
    from: &[Vec<Vec<bool>>],
    to: impl IntoIterator<Item = &'a Vec<Vec<bool>>>,
    prediction: f64,
) -> Option<Edit> {
    let mut bits = vec![];
    for (room, (a, b)) in from.iter().zip(to).enumerate() {
        for (slot, (a, b)) in a.iter().zip(b).enumerate() {
            for (relay, (a, b)) in a.iter().zip(b).enumerate() {
                if a != b {
                    bits.push(Bit { room, slot, relay });
                }
            }
        }
    }
    if bits.is_empty() {
        return None;
    }
    canonical(&mut bits);
    Some(Edit { bits, prediction })
}
/// Whole-program warm seeds keep their frozen command basis. Sparse insertion
/// intents rebase onto the latest retained programme, preserving other rooms.
fn intent_program(
    network: &SearchIntent,
    incumbent: &Program,
    intent: &ProbeIntent,
    on: &[Bit],
    off: &[Bit],
) -> Vec<Vec<Vec<bool>>> {
    let mut relays = match intent.origin {
        IntentOrigin::Seed => network
            .literal
            .iter()
            .map(|p| p.relays_on.clone())
            .collect(),
        IntentOrigin::Insertion { .. } => incumbent.relays_on.clone(),
    };
    apply_intent(network, intent, on, off, |b, value| {
        relays[b.room][b.slot][b.relay] = value
    });
    relays
}
fn apply_intent(
    network: &SearchIntent,
    intent: &ProbeIntent,
    on: &[Bit],
    off: &[Bit],
    mut write: impl FnMut(&Bit, bool),
) {
    let mut set = |bits: &[Bit], value: bool| {
        for b in bits {
            if !held(network, b) {
                write(b, value);
            }
        }
    };
    set(&intent.on, true);
    set(&intent.off, false);
    set(on, true);
    set(off, false);
    if intent.protected {
        set(&intent.on, true);
        set(&intent.off, false);
    }
}
/// Form the same complete-program delta without copying every quarter's
/// relay row for a sparse proposal. Explicit assignments retain their order.
fn intent_edit(
    network: &SearchIntent,
    incumbent: &Program,
    intent: &ProbeIntent,
    on: &[Bit],
    off: &[Bit],
    prediction: f64,
) -> Option<Edit> {
    let mut assignments = HashMap::new();
    if matches!(intent.origin, IntentOrigin::Seed) {
        if let Some(basis) = edit_between(
            &incumbent.relays_on,
            network.literal.iter().map(|p| &p.relays_on),
            prediction,
        ) {
            for bit in basis.bits {
                let value = network.literal[bit.room].relays_on[bit.slot][bit.relay];
                assignments.insert(bit, value);
            }
        }
    }
    apply_intent(network, intent, on, off, |bit, value| {
        assignments.insert(bit.clone(), value);
    });
    let mut bits: Vec<_> = assignments
        .into_iter()
        .filter_map(|(bit, value)| {
            (incumbent.relays_on[bit.room][bit.slot][bit.relay] != value).then_some(bit)
        })
        .collect();
    if bits.is_empty() {
        return None;
    }
    canonical(&mut bits);
    Some(Edit { bits, prediction })
}
/// Private constructor: protected intent and held relays are invariants of
/// every proposal, and compensating removals only ever grow.
fn new_proposal(
    network: &SearchIntent,
    intent: &ProbeIntent,
    id: usize,
    mut on: Vec<Bit>,
    mut off: Vec<Bit>,
    prediction: f64,
) -> Option<Proposal> {
    let intended: HashSet<&Bit> = intent.on.iter().collect();
    let refused: HashSet<&Bit> = intent.off.iter().collect();
    on.retain(|b| {
        !held(network, b) && !intended.contains(b) && !(intent.protected && refused.contains(b))
    });
    off.retain(|b| !held(network, b) && !(intent.protected && intended.contains(b)));
    canonical(&mut on);
    canonical(&mut off);
    let removed: HashSet<&Bit> = off.iter().collect();
    if intent.removed.iter().any(|b| !removed.contains(b)) {
        return None;
    }
    Some(Proposal {
        id,
        intent: intent.id,
        on,
        off,
        prediction,
    })
}
/// The warm scalar seed is an unprotected whole-program lineage in the same
/// agenda. Replay the proposal as written; unioning literal ON bits into it
/// can manufacture overheating that neither starting programme requested.
/// Literal restoration remains an explicit alternative, checked by policy.
fn begin_seed(network: &SearchIntent, work: &mut SearchWork) -> Result<bool, String> {
    let Some(seed) = network.accepted.as_ref() else {
        return Ok(false);
    };
    if seed.len() != network.rooms.len()
        || seed.iter().zip(&network.rooms).any(|(p, r)| {
            p.relays_on.len() != network.hours.len()
                || p.relays_on.iter().zip(&r.quarters).any(|(row, q)| {
                    row.len() != q.relay_w.len()
                        || row
                            .iter()
                            .zip(&q.fixed_relays)
                            .any(|(on, f)| f.is_some_and(|fixed| fixed != *on))
                })
        })
    {
        return Err("Invalid frozen scalar seed relay program".into());
    }
    let (mut on, mut off) = (vec![], vec![]);
    for (room, (plan, literal)) in seed.iter().zip(&network.literal).enumerate() {
        for (slot, (row, baseline)) in plan.relays_on.iter().zip(&literal.relays_on).enumerate() {
            for (relay, (a, b)) in row.iter().zip(baseline).enumerate() {
                let bit = Bit { room, slot, relay };
                if !held(network, &bit) {
                    if *a {
                        on.push(bit);
                    } else if *b {
                        off.push(bit);
                    }
                }
            }
        }
    }
    if on.is_empty() && off.is_empty() {
        return Ok(false);
    }
    canonical(&mut on);
    canonical(&mut off);
    let id = work.next_id;
    work.next_id += 2;
    work.agenda.push(ProbeIntent {
        id,
        origin: IntentOrigin::Seed,
        on,
        off,
        protected: false,
        removed: vec![],
        witness: None,
        base_program: None,
        visit: false,
        outstanding: 1,
        succeeded: false,
        failure: None,
    });
    work.proposals.push(Proposal {
        id: id + 1,
        intent: id,
        on: vec![],
        off: vec![],
        prediction: 0.,
    });
    Ok(true)
}
fn remember_blocked_insertion(
    network: &SearchIntent,
    work: &mut SearchWork,
    edit: &Edit,
    target: &RepairTarget,
) {
    if edit.prediction >= 0. || edit.bits.iter().any(|b| held(network, b)) {
        return;
    }
    let (mut on, mut off) = (vec![], vec![]);
    for b in &edit.bits {
        if work.incumbent.relays_on[b.room][b.slot][b.relay] {
            off.push(b.clone());
        } else {
            on.push(b.clone());
        }
    }
    let Some(room) = on.first().map(|b| b.room) else {
        return;
    };
    if on.iter().any(|b| b.room != room) || work.incumbent.policy.room_cold_degree_hours[room] <= 0.
    {
        return;
    }
    // Keep a local insertion as the room's repair intention. A long nested
    // insertion prefix can contain hundreds of independently infeasible ON
    // bits; protecting all of them suppresses the useful single-quarter move.
    // Prefer the smallest transaction, then predicted recovery per violation.
    // Promotion still requires a complete exact replay.
    let priority = -edit.prediction / target.excess();
    let size = on.len() + off.len();
    let prior = &mut work.blocked[room];
    if prior.as_ref().is_none_or(|p| {
        size < p.on.len() + p.off.len() || size == p.on.len() + p.off.len() && priority > p.priority
    }) {
        *prior = Some(Blocked {
            on,
            off,
            priority,
            target: target.clone(),
        });
    }
}
fn flush_blocked(work: &mut SearchWork) {
    for room in 0..work.blocked.len() {
        let Some(blocked) = work.blocked[room].take() else {
            continue;
        };
        let origin = IntentOrigin::Insertion { room };
        if let Some(prior) = work.agenda.iter().find(|i| i.origin == origin) {
            if prior.on.len() + prior.off.len() <= blocked.on.len() + blocked.off.len() {
                continue;
            }
            // A later ordinary batch may expose a strictly smaller insertion.
            // Do not keep protecting a large failed prefix while discarding
            // every local alternative from the same room.
            let id = prior.id;
            retire_intent(work, id);
        }
        work.agenda.push(ProbeIntent {
            id: work.next_id,
            origin,
            on: blocked.on,
            off: blocked.off,
            protected: true,
            removed: vec![],
            witness: Some(blocked.target),
            base_program: Some(work.incumbent.id),
            visit: true,
            outstanding: 0,
            succeeded: false,
            failure: None,
        });
        work.next_id += 1;
    }
}
fn retire_intent(work: &mut SearchWork, id: usize) {
    work.agenda.retain(|i| i.id != id);
    work.proposals.retain(|p| p.intent != id);
}
fn better_failure(a: &ProbeFailure, b: &ProbeFailure) -> bool {
    use std::cmp::Ordering;
    match a.target.slot().cmp(&b.target.slot()) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => match a.target.excess().total_cmp(&b.target.excess()) {
            Ordering::Less => true,
            Ordering::Greater => false,
            Ordering::Equal => a.removed.len() < b.removed.len(),
        },
    }
}
/// Every resolution consumes one outstanding proposal. A failure cannot touch
/// the retained programme; it can only grow a removal lineage or retire.
fn resolve_proposal(work: &mut SearchWork, proposal: &Proposal, result: LaneResult) {
    let base_program = work.incumbent.id;
    let Some(index) = work.agenda.iter().position(|i| i.id == proposal.intent) else {
        return;
    };
    let intent = &mut work.agenda[index];
    intent.outstanding = intent.outstanding.saturating_sub(1);
    match result {
        LaneResult::Retired | LaneResult::Failed(None) => {}
        LaneResult::Admissible => intent.succeeded = true,
        LaneResult::Failed(Some(target)) => {
            // Restoration patches are side proposals; only pure compensations
            // extend the monotone removal lineage.
            if proposal.on.is_empty() {
                let failure = ProbeFailure {
                    removed: proposal.off.clone(),
                    target,
                    base_program,
                };
                if intent
                    .failure
                    .as_ref()
                    .is_none_or(|f| better_failure(&failure, f))
                {
                    intent.failure = Some(failure);
                }
            }
        }
    }
    if intent.outstanding > 0 {
        return;
    }
    if let Some(failure) = intent.failure.take() {
        let grew = failure.removed.len() > intent.removed.len();
        let moved = intent.witness.as_ref() != Some(&failure.target)
            || intent.base_program != Some(failure.base_program);
        if grew || moved {
            intent.removed = failure.removed;
            intent.witness = Some(failure.target);
            intent.base_program = Some(failure.base_program);
            intent.succeeded = false;
            intent.visit = true;
            return;
        }
    }
    if intent.succeeded {
        // Admissible but not promoted: rebase on the next retained programme.
        intent.succeeded = false;
        intent.visit = true;
        return;
    }
    let id = intent.id;
    retire_intent(work, id);
}
fn agenda_pending(work: &SearchWork) -> bool {
    work.agenda.iter().any(|i| i.visit) || !work.proposals.is_empty()
}
/// One bounded operator-only pullback yields compensating removals for one
/// blocked intent; they queue into ordinary lane batches. No recursive
/// forward/backward repair episode runs.
fn visit_intent(network: &SearchIntent, work: &mut SearchWork, probe: ProbeSweep) {
    let Some(index) = work.agenda.iter().position(|i| i.id == probe.intent) else {
        return;
    };
    let n = network.node_count;
    let intent = work.agenda[index].clone();
    let base = intent_program(network, &work.incumbent, &intent, &[], &intent.removed);
    if base == work.incumbent.relays_on {
        // Every intended bit already belongs to the retained programme.
        retire_intent(work, intent.id);
        return;
    }
    let mut drafts: Vec<(Vec<Bit>, Vec<Bit>, f64)> = vec![];
    if intent.witness.is_none() || intent.base_program != Some(work.incumbent.id) {
        drafts.push((vec![], intent.removed.clone(), 0.));
    }
    if let Some(target) = probe.target.as_ref() {
        let intended: HashSet<&Bit> = intent.on.iter().collect();
        let mut removals = vec![];
        for (r, room) in network.rooms.iter().enumerate() {
            for (slot, switches) in base[r].iter().enumerate().take(target.slot() + 1) {
                let q = &room.quarters[slot];
                for (relay, power) in q.relay_w.iter().enumerate() {
                    let bit = Bit {
                        room: r,
                        slot,
                        relay,
                    };
                    if q.fixed_relays[relay].is_some()
                        || !switches[relay]
                        || (intent.protected && intended.contains(&bit))
                    {
                        continue;
                    }
                    let reduction = power * probe.gradient[slot * n + room.node];
                    if reduction > 0. {
                        let hurt = -power * work.gradient[slot * n + room.node];
                        removals.push((hurt / reduction, reduction, bit));
                    }
                }
            }
        }
        removals.sort_by(|a, b| a.0.total_cmp(&b.0));
        let tolerance = if matches!(target, RepairTarget::Temperature { .. }) {
            UPPER_TEMPERATURE_EPS
        } else {
            EPS
        };
        let mut compounds: Vec<Edit> = vec![];
        for selected_room in std::iter::once(None).chain((0..network.rooms.len()).map(Some)) {
            let (mut effect, mut prediction, mut bits) = (0., 0., vec![]);
            for (ratio, reduction, bit) in &removals {
                if selected_room.is_some_and(|room| bit.room != room) {
                    continue;
                }
                if effect + tolerance >= target.excess() {
                    break;
                }
                effect += reduction;
                prediction += ratio * reduction;
                bits.push(bit.clone());
            }
            if !bits.is_empty() && effect + tolerance >= target.excess() {
                canonical(&mut bits);
                if !compounds.iter().any(|e| e.bits == bits) {
                    compounds.push(Edit { bits, prediction });
                }
            }
            // A coupled exchange can require replacing a room's heating
            // programme, rather than shaving one pulse at each successive
            // violation. Offer that whole-room neighbourhood alongside the
            // minimal compensation. It is only a proposal: the complete replay
            // still enforces every room's comfort and electrical policies.
            if let Some(r) = selected_room {
                let mut bits = vec![];
                for (slot, switches) in base[r].iter().enumerate() {
                    for (relay, on) in switches.iter().enumerate() {
                        let bit = Bit {
                            room: r,
                            slot,
                            relay,
                        };
                        if *on
                            && !held(network, &bit)
                            && !(intent.protected && intended.contains(&bit))
                        {
                            bits.push(bit);
                        }
                    }
                }
                if !bits.is_empty()
                    && removals
                        .iter()
                        .filter(|(_, _, bit)| bit.room == r)
                        .map(|(_, reduction, _)| reduction)
                        .sum::<f64>()
                        + tolerance
                        >= target.excess()
                {
                    canonical(&mut bits);
                    if !compounds.iter().any(|e| e.bits == bits) {
                        let prediction = bits
                            .iter()
                            .map(|b| {
                                -network.rooms[r].quarters[b.slot].relay_w[b.relay]
                                    * work.gradient[b.slot * n + network.rooms[r].node]
                            })
                            .sum();
                        compounds.push(Edit { bits, prediction });
                    }
                }
            }
        }
        for edit in &compounds {
            let mut off = intent.removed.clone();
            off.extend(edit.bits.iter().cloned());
            drafts.push((vec![], off, edit.prediction));
            // Relocate a compensating pulse as well as offering its deletion.
            // Deletion alone may create a new comfort miss in the donor room;
            // moving that pulse across the adjacent OFF run can release the
            // shared peak while keeping the donor warm. Both directions still
            // receive the same complete physical and policy replay.
            if let [removed] = edit.bits.as_slice() {
                let room = removed.room;
                for before in [true, false] {
                    let slots: Box<dyn Iterator<Item = usize>> = if before {
                        Box::new((0..removed.slot).rev())
                    } else {
                        Box::new(removed.slot + 1..network.hours.len())
                    };
                    let replacement = slots
                        .map(|slot| Bit {
                            room,
                            slot,
                            relay: removed.relay,
                        })
                        .find(|bit| {
                            base[room][bit.slot].get(bit.relay).is_some_and(|on| !*on)
                                && !held(network, bit)
                                && !intent.removed.contains(bit)
                        });
                    if let Some(bit) = replacement {
                        let mut off = intent.removed.clone();
                        off.push(removed.clone());
                        drafts.push((vec![bit], off, edit.prediction));
                    }
                }
            }
        }
        if work.literal_feasible {
            let except = match *target {
                RepairTarget::Temperature { node, .. } => {
                    network.rooms.iter().position(|r| r.node == node)
                }
                RepairTarget::RoomPower { room, .. } => Some(room),
                RepairTarget::HousePower { .. } => None,
            };
            let program = Program {
                relays_on: base.clone(),
                ..work.incumbent.clone()
            };
            for edit in &compounds {
                for excluded in [None, except] {
                    let restored = restore_literal_bits(network, &program, edit, excluded);
                    if restored.bits.is_empty() {
                        continue;
                    }
                    let (mut on, mut off) = (vec![], intent.removed.clone());
                    for bit in restored.bits {
                        if base[bit.room][bit.slot][bit.relay] {
                            off.push(bit);
                        } else {
                            on.push(bit);
                        }
                    }
                    drafts.push((on, off, restored.prediction));
                }
            }
        }
    }
    let mut created = 0;
    for (on, off, prediction) in drafts {
        let Some(proposal) = new_proposal(network, &intent, work.next_id, on, off, prediction)
        else {
            continue;
        };
        if work
            .proposals
            .iter()
            .any(|p| p.intent == proposal.intent && p.on == proposal.on && p.off == proposal.off)
        {
            continue;
        }
        work.next_id += 1;
        work.proposals.push(proposal);
        created += 1;
    }
    let current = &mut work.agenda[index];
    current.visit = false;
    current.succeeded = false;
    current.failure = None;
    current.outstanding += created;
    if created == 0 {
        retire_intent(work, intent.id);
    }
}
/// Compose one round: rebased agenda proposals and ordinary ranked candidates
/// share the regular 32-lane batches. No-op, duplicate and known-failed lanes
/// are retired here, before any reservation.
fn compose_round(
    network: &SearchIntent,
    scenarios: &[ScenarioHeader],
    work: &mut SearchWork,
    pages: &mut Pages<'_>,
    ordinary: bool,
) -> Result<(), String> {
    if let Some(probe) = work.probe.take() {
        visit_intent(network, work, probe);
    }
    if work.witness.attempted >= REFINEMENT_ALLOWANCE || work.round >= REFINEMENT_ALLOWANCE {
        finish_refinement(network, work);
        return Ok(());
    }
    let offsets = bit_offsets(network);
    let base = command_key(network, &work.incumbent.relays_on);
    let incumbent_objective = work.incumbent.objective;
    // Exact summaries are reused: a known programme is only re-entered if its
    // admissible objective strictly improves on the current retained one.
    let stale = |known: Option<Option<f64>>| {
        known.is_some_and(|o| o.is_none_or(|objective| objective + EPS >= incumbent_objective))
    };
    let mut seen = HashSet::from([base.clone()]);
    let mut queued = vec![];
    let mut intended = vec![];
    for proposal in std::mem::take(&mut work.proposals) {
        let edit = {
            let intent = work
                .agenda
                .iter()
                .find(|i| i.id == proposal.intent)
                .ok_or("Room search proposal lost its intent")?;
            intent_edit(
                network,
                &work.incumbent,
                intent,
                &proposal.on,
                &proposal.off,
                proposal.prediction,
            )
        };
        let Some(edit) = edit else {
            resolve_proposal(work, &proposal, LaneResult::Retired);
            continue;
        };
        let key = toggled_key(&base, &edit.bits, &offsets);
        let known = memo_find(&work.memo, &key);
        if stale(known) || !seen.insert(key.clone()) {
            resolve_proposal(work, &proposal, LaneResult::Retired);
            continue;
        }
        intended.push((edit, Some(proposal.id), known.is_none()));
        queued.push(proposal);
    }
    work.proposals = queued;
    let mut regular = vec![];
    if ordinary {
        for edit in rank(network, &work.incumbent, &work.gradient, work.round + 1) {
            let key = toggled_key(&base, &edit.bits, &offsets);
            let known = memo_find(&work.memo, &key);
            if stale(known) || !seen.insert(key.clone()) {
                continue;
            }
            regular.push((edit, None, known.is_none()));
        }
    }
    let remaining = REFINEMENT_ALLOWANCE - work.witness.attempted;
    let (mut granted, mut lanes) = (0, vec![]);
    let (mut intended, mut regular) = (intended.into_iter(), regular.into_iter());
    loop {
        let pair = [intended.next(), regular.next()];
        if pair.iter().all(Option::is_none) {
            break;
        }
        for (edit, proposal, fresh) in pair.into_iter().flatten() {
            if fresh {
                if granted == remaining {
                    continue;
                }
                granted += 1;
            }
            lanes.push((edit, proposal, fresh));
        }
    }
    work.ordinary_round = ordinary;
    if lanes.is_empty() {
        if !ordinary || agenda_pending(work) {
            start_backward(network, scenarios, work);
        } else {
            finish_refinement(network, work);
        }
        return Ok(());
    }
    work.round += 1;
    work.batch = 0;
    work.batches = lanes.len().div_ceil(TRIAL_BATCH_SIZE);
    work.slot = 0;
    work.batch_started = false;
    for (batch, chunk) in lanes.chunks(TRIAL_BATCH_SIZE).enumerate() {
        pages.put(
            edit_key(&work.identity, work.round, batch),
            &LanePage {
                edits: chunk.iter().map(|lane| lane.0.clone()).collect(),
                proposals: chunk.iter().map(|lane| lane.1).collect(),
                fresh: chunk.iter().map(|lane| lane.2).collect(),
            },
        )?;
    }
    work.phase = Phase::Trial;
    Ok(())
}
/// External checkpoints are untrusted: every intent, proposal and memo entry
/// must satisfy the invariants the private constructors establish.
fn validate_work(
    network: &SearchIntent,
    scenarios: &[ScenarioHeader],
    work: &SearchWork,
) -> Result<(), String> {
    let (slots, n, rooms) = (network.hours.len(), network.node_count, network.rooms.len());
    let total: usize = network
        .rooms
        .iter()
        .flat_map(|r| &r.quarters)
        .map(|q| q.relay_w.len())
        .sum();
    let bit = |b: &Bit| {
        b.room < rooms
            && b.slot < slots
            && b.relay < network.rooms[b.room].quarters[b.slot].relay_w.len()
            && !held(network, b)
    };
    let target = |t: &RepairTarget| {
        t.slot() < slots
            && t.excess().is_finite()
            && match *t {
                RepairTarget::Temperature { node, .. } => {
                    network.rooms.iter().any(|r| r.node == node)
                }
                RepairTarget::RoomPower { room, .. } => room < rooms,
                RepairTarget::HousePower { .. } => true,
            }
    };
    let shaped = |relays: &[Vec<Vec<bool>>]| {
        relays.len() == rooms
            && relays.iter().zip(&network.rooms).all(|(rows, room)| {
                rows.len() == slots
                    && rows.iter().zip(&room.quarters).all(|(row, q)| {
                        row.len() == q.relay_w.len()
                            && row
                                .iter()
                                .zip(&q.fixed_relays)
                                .all(|(on, f)| f.is_none_or(|v| v == *on))
                    })
            })
    };
    let mut ids = BTreeSet::new();
    let mut insertions = BTreeSet::new();
    let intents = work.agenda.iter().all(|i| {
        let intended: HashSet<&Bit> = i.on.iter().collect();
        ids.insert(i.id)
            && i.id < work.next_id
            && i.on.iter().chain(&i.off).chain(&i.removed).all(&bit)
            && (!i.protected || !i.off.iter().chain(&i.removed).any(|b| intended.contains(b)))
            && match &i.origin {
                IntentOrigin::Seed => !i.protected,
                IntentOrigin::Insertion { room } => {
                    i.protected && *room < rooms && !i.on.is_empty() && insertions.insert(*room)
                }
            }
            && i.witness.as_ref().is_none_or(target)
            && i.failure
                .as_ref()
                .is_none_or(|f| f.removed.iter().all(&bit) && target(&f.target))
            && i.outstanding == work.proposals.iter().filter(|p| p.intent == i.id).count()
    });
    let mut proposal_ids = BTreeSet::new();
    let proposals = work.proposals.iter().all(|p| {
        ids.contains(&p.intent)
            && p.id < work.next_id
            && !ids.contains(&p.id)
            && proposal_ids.insert(p.id)
            && p.on.iter().chain(&p.off).all(&bit)
            && p.prediction.is_finite()
    });
    let memo = work.memo.windows(2).all(|w| w[0].0 < w[1].0)
        && work.memo.iter().all(|(key, objective)| {
            key.iter()
                .all(|[start, end]| start <= end && (*end as usize) < total)
                && key
                    .windows(2)
                    .all(|w| w[0][1].checked_add(1).is_some_and(|next| next < w[1][0]))
                && objective.is_none_or(f64::is_finite)
        });
    let probe = work.probe.as_ref().is_none_or(|p| {
        let temperature = matches!(p.target, Some(RepairTarget::Temperature { .. }));
        ids.contains(&p.intent)
            && p.gradient.len() == slots * n
            && p.adjoint.len()
                == if temperature {
                    scenarios.len() * 2 * n
                } else {
                    0
                }
            && p.target.as_ref().is_none_or(target)
    });
    let best = work
        .round_best
        .as_ref()
        .is_none_or(|b| b.bits.iter().all(&bit));
    let blocked = work.blocked.len() == rooms
        && work
            .blocked
            .iter()
            .flatten()
            .all(|b| b.on.iter().chain(&b.off).all(&bit) && target(&b.target));
    let programs = shaped(&work.incumbent.relays_on)
        && work.ladder.iter().all(|p| shaped(&p.relays_on))
        && work
            .repair
            .as_ref()
            .is_none_or(|r| shaped(&r.program.relays_on));
    if intents && proposals && memo && probe && best && blocked && programs {
        Ok(())
    } else {
        Err("Invalid room search checkpoint".into())
    }
}
fn complete(work: &mut SearchWork) {
    work.phase = Phase::Complete;
    work.states.clear();
    work.adjoint.clear();
    work.gradient.clear();
    work.batch_objective.clear();
    work.batch_cold.clear();
    work.batch_policy.clear();
    work.batch_active.clear();
    work.batch_failure.clear();
    work.witness.remaining_cold_degree_hours = work.incumbent.cold_degree_hours;
    work.witness.allowance_exhausted = work.witness.attempted >= EDIT_ALLOWANCE;
    work.repair = None;
    work.variants = None;
    work.batch_effect.clear();
    work.agenda.clear();
    work.proposals.clear();
    work.probe = None;
    work.blocked.fill(None);
    work.memo.clear();
}
fn finish_refinement(network: &SearchIntent, work: &mut SearchWork) {
    if work.variants.is_some()
        || work.witness.accepted_improvements == 0
        || work.witness.attempted >= EDIT_ALLOWANCE
    {
        complete(work);
        return;
    }
    // Earlier complete improvements are independent certification candidates.
    // Do not erase them when the optional pulse variants have no admissible
    // result; that would collapse a diverse ladder to one boundary-hugging plan.
    retain_best(&mut work.ladder, work.incumbent.clone());
    work.slot = 0;
    work.phase = Phase::VariantScan;
    work.variants = Some(VariantWork {
        targets: vec![],
        target_index: 0,
        one: None,
        two: None,
        one_effect: 0.,
        two_effect: 0.,
        pending: vec![],
        pulse_count: 1,
        single_bits: vec![],
    });
    work.states.clear();
    work.adjoint.clear();
    work.gradient.clear();
    work.repair = None;
    work.agenda.clear();
    work.proposals.clear();
    work.probe = None;
    work.blocked.fill(None);
    work.round_best = None;
    let _ = network;
}
fn next_variant_target(
    network: &SearchIntent,
    scenarios: &[ScenarioHeader],
    work: &mut SearchWork,
) {
    let v = work.variants.as_ref().unwrap();
    if work.witness.attempted >= EDIT_ALLOWANCE
        || v.target_index >= v.targets.len()
        || v.one.is_some()
    {
        let v = work.variants.as_mut().unwrap();
        v.pending = v.one.iter().chain(&v.two).cloned().collect();
        if v.pending.is_empty() {
            complete(work);
            return;
        }
        let program = v.pending.remove(0);
        work.repair = Some(RepairLane {
            program,
            target: None,
            edit_key: String::new(),
            gradient: vec![],
            adjoint: vec![],
        });
        work.states = initial_states(scenarios, 1);
        work.slot = 0;
        work.phase = Phase::VariantReplay;
        return;
    }
    let target = v.targets[v.target_index].clone();
    start_backward(network, scenarios, work);
    work.repair = Some(RepairLane {
        program: work.incumbent.clone(),
        target: Some(RepairTarget::Temperature {
            slot: target.slot,
            node: target.node,
            excess: 0.,
        }),
        edit_key: String::new(),
        gradient: vec![0.; network.hours.len() * network.node_count],
        adjoint: vec![0.; scenarios.len() * 2 * network.node_count],
    });
    work.phase = Phase::VariantBackward;
}

/// Keep the best distinct complete programmes in the same objective order used
/// by certification. Command distance cannot promote a much colder early plan
/// over a later improvement or a small admissible upper-temperature variant.
fn retain_best(ladder: &mut Vec<Program>, program: Program) {
    if ladder.iter().any(|p| p.relays_on == program.relays_on) {
        return;
    }
    ladder.push(program);
    ladder.sort_by(|a, b| a.objective.total_cmp(&b.objective));
    ladder.truncate(LADDER_SIZE);
}
fn restore_literal_bits(
    network: &SearchIntent,
    program: &Program,
    edit: &Edit,
    except: Option<usize>,
) -> Edit {
    let mut bits: std::collections::HashSet<_> = edit.bits.iter().cloned().collect();
    for (r, room) in network.rooms.iter().enumerate() {
        if except == Some(r) {
            continue;
        }
        for (slot, q) in room.quarters.iter().enumerate() {
            for (relay, on) in network.literal[r].relays_on[slot].iter().enumerate() {
                if !on || q.fixed_relays[relay].is_some() {
                    continue;
                }
                let bit = Bit {
                    room: r,
                    slot,
                    relay,
                };
                if program.relays_on[r][slot][relay] {
                    bits.remove(&bit);
                } else {
                    bits.insert(bit);
                }
            }
        }
    }
    let mut bits: Vec<_> = bits.into_iter().collect();
    bits.sort_by_key(|b| (b.slot, b.room, b.relay));
    Edit {
        bits,
        prediction: edit.prediction,
    }
}
fn requested(
    network: &SearchIntent,
    scenarios: &[ScenarioHeader],
    work: &SearchWork,
) -> Vec<String> {
    let h = network.hours.len();
    let mut keys = vec![];
    let needs_aux =
        |key: &str| !AUXILIARY.with(|c| c.borrow().has(&cache_key(&work.identity, key)));
    if matches!(work.phase, Phase::Trial) {
        let key = edit_key(&work.identity, work.round, work.batch);
        if needs_aux(&key) {
            keys.push(key);
        }
    }
    if matches!(work.phase, Phase::VariantTrials) {
        let key = &work.repair.as_ref().unwrap().edit_key;
        if needs_aux(key) {
            keys.push(key.clone());
        }
    }
    let slots: Vec<_> = match work.phase {
        Phase::References
        | Phase::Trial
        | Phase::Replay
        | Phase::VariantScan
        | Phase::VariantTrials
        | Phase::VariantReplay => (work.slot..(work.slot + WINDOW_QUARTERS).min(h)).collect(),
        Phase::Backward | Phase::VariantBackward => (work.slot.saturating_sub(WINDOW_QUARTERS - 1)
            ..=work.slot)
            .rev()
            .collect(),
        _ => vec![],
    };
    let n = network.node_count;
    let operator_bytes = ((3 * n * n + 4 * n) * 8).div_ceil(3) * 4 + 256;
    let mut cold_bytes = 0;
    for (index, slot) in slots.into_iter().enumerate() {
        let missing: Vec<_> = scenarios
            .iter()
            .map(|s| operator_key(&s.operator_prefix, slot))
            .filter(|key| {
                !matches!(work.phase, Phase::VariantScan)
                    && !OPERATORS.with(|c| c.borrow().has(&cache_key(&work.identity, key)))
            })
            .collect();
        let bytes = missing.len() * operator_bytes;
        // A single valid quarter may itself exceed the soft transport window.
        // It still proceeds; cache/window capacities never reject a home.
        if index > 0 && cold_bytes + bytes > COLD_WINDOW_BYTES {
            break;
        }
        cold_bytes += bytes;
        keys.extend(missing);
        let auxiliary = match work.phase {
            Phase::Trial | Phase::VariantScan | Phase::VariantTrials => {
                Some(reference_key(&work.identity, slot))
            }
            Phase::Backward | Phase::VariantBackward => {
                Some(trace_key(&work.identity, work.incumbent.id, slot))
            }
            _ => None,
        };
        if matches!(work.phase, Phase::VariantScan) {
            let trace = trace_key(&work.identity, work.incumbent.id, slot);
            if needs_aux(&trace) {
                keys.push(trace);
            }
        }
        if let Some(key) = auxiliary {
            if needs_aux(&key) {
                keys.push(key);
            }
        }
    }
    keys
}

/// One unit advances a full quarter for an entire edit batch, not one edit.
/// The same owner runs against an in-memory or a durable opaque page provider.
pub fn advance_window(input: SearchWindowInput) -> Result<SearchAdvanced, String> {
    advance(
        &input.intent,
        &input.catalog,
        input.work,
        &input.pages,
        input.max_work,
        input.max_elapsed_ms,
    )
}

pub fn advance(
    network: &SearchIntent,
    catalog: &SearchCatalog,
    previous: Option<SearchWork>,
    provided_pages: &[SearchPage],
    max_work: usize,
    max_elapsed_ms: Option<u32>,
) -> Result<SearchAdvanced, String> {
    let elapsed = crate::room_network_forecast::slice_clock();
    validate(network)?;
    let scenarios = normalize_catalog(network, catalog)?;
    if previous
        .as_ref()
        .is_some_and(|w| w.identity != catalog.identity)
    {
        return Err("Room search artifact identity changed".into());
    }
    let resumed = previous.is_some();
    let mut work = previous.unwrap_or_else(|| SearchWork {
        revision: SEARCH_REVISION.into(),
        identity: catalog.identity.clone(),
        cursor: 0,
        phase: Phase::References,
        slot: 0,
        round: 0,
        incumbent: literal_program(network),
        ladder: vec![],
        states: initial_states(&scenarios, 2),
        adjoint: vec![],
        gradient: vec![],
        batch: 0,
        batches: 0,
        batch_active: vec![],
        batch_objective: vec![],
        batch_cold: vec![],
        batch_policy: vec![],
        batch_failure: vec![],
        literal_policy: PolicySummary::new(network.rooms.len()),
        literal_feasible: (0..network.hours.len()).all(|slot| {
            power_feasible(
                network,
                slot,
                &program_watts(network, &literal_program(network), slot),
            )
        }),
        mandatory: mandatory_program(network),
        batch_started: false,
        round_best: None,
        ordinary_round: false,
        repair: None,
        variants: None,
        reference_objective: 0.,
        agenda: vec![],
        proposals: vec![],
        probe: None,
        blocked: vec![None; network.rooms.len()],
        memo: vec![],
        next_id: 0,
        batch_effect: vec![],
        witness: SearchWitness::default(),
    });
    if work.revision != SEARCH_REVISION {
        return Err("Unsupported coupled search checkpoint revision".into());
    }
    if resumed {
        validate_work(network, &scenarios, &work)?;
    }
    let start_cursor = work.cursor;
    let mut pages = Pages::new(provided_pages, &catalog.identity);
    let n = network.node_count;
    let d = 2 * n;
    let sd = scenarios.len() * d;
    for _ in 0..max_work {
        if work.cursor > start_cursor
            && max_elapsed_ms.is_some_and(|limit| elapsed() >= limit as f64)
        {
            break;
        }
        match work.phase {
            Phase::Complete => break,
            Phase::References => {
                let Some(ops) = load_operators(&pages, &scenarios, work.slot, n)? else {
                    break;
                };
                let slot = work.slot;
                let literal = program_watts(network, &work.incumbent, slot);
                let mandatory = mandatory_watts(network, slot);
                let (trace, cost, cold) = advance_program(
                    network,
                    &scenarios,
                    &ops,
                    &mut work.states[..sd],
                    &literal,
                    slot,
                );
                let (mandatory_trace, mandatory_cost, mandatory_cold) = advance_program(
                    network,
                    &scenarios,
                    &ops,
                    &mut work.states[sd..],
                    &mandatory,
                    slot,
                );
                pages.put(
                    reference_key(&work.identity, slot),
                    &ReferencePage {
                        literal: trace.temperature_c.clone(),
                        mandatory: mandatory_trace.temperature_c.clone(),
                        literal_shortfall: trace.shortfall.clone(),
                        literal_feasible: work.literal_feasible,
                    },
                )?;
                pages.put(trace_key(&work.identity, 0, slot), &trace)?;
                if !work.literal_feasible {
                    pages.put(
                        trace_key(&work.identity, work.mandatory.id, slot),
                        &mandatory_trace,
                    )?;
                }
                work.mandatory.objective += mandatory_cost;
                work.mandatory.cold_degree_hours += mandatory_cold;
                accumulate_policy(
                    network,
                    slot,
                    &mandatory_trace,
                    &mandatory,
                    None,
                    &mut work.mandatory.policy,
                );
                work.incumbent.objective += cost;
                work.incumbent.cold_degree_hours += cold;
                accumulate_policy(
                    network,
                    slot,
                    &trace,
                    &literal,
                    None,
                    &mut work.incumbent.policy,
                );
                work.slot += 1;
                if work.slot == network.hours.len() {
                    work.states.clear();
                    work.literal_policy = work.incumbent.policy.clone();
                    work.reference_objective = if work.literal_feasible {
                        work.incumbent.objective
                    } else {
                        work.mandatory.objective
                    };
                    if !work.literal_feasible {
                        work.incumbent = work.mandatory.clone();
                    }
                    memo_put(
                        &mut work.memo,
                        command_key(network, &work.incumbent.relays_on),
                        Some(work.incumbent.objective),
                    );
                    if begin_seed(network, &mut work)? {
                        // The warm seed is the first agenda lineage; ordinary
                        // ranking starts with the first backward sweep after it.
                        compose_round(network, &scenarios, &mut work, &mut pages, false)?;
                    } else {
                        start_backward(network, &scenarios, &mut work);
                    }
                }
            }
            Phase::Backward | Phase::VariantBackward => {
                let variant = matches!(work.phase, Phase::VariantBackward);
                let slot = work.slot;
                let Some(ops) = load_operators(&pages, &scenarios, slot, n)? else {
                    break;
                };
                let Some(trace) =
                    pages.get::<TracePage>(&trace_key(&work.identity, work.incumbent.id, slot))?
                else {
                    break;
                };
                if trace.scenario_temperature_c.len() != scenarios.len() * n {
                    return Err("Invalid search trajectory dimensions".into());
                }
                let watts = program_watts(network, &work.incumbent, slot);
                let total: f64 = network.rooms.iter().map(|r| watts[r.node]).sum();
                let price = if total < network.surplus_w[slot].max(0.) {
                    network.export_sek_per_kwh[slot]
                } else {
                    network.import_sek_per_kwh[slot]
                };
                // Operator-only target pullback: affine sensitivities do not
                // depend on the probed programme's own trajectory.
                let target = if variant {
                    work.repair.as_ref().and_then(|r| r.target.clone())
                } else {
                    work.probe.as_ref().and_then(|p| p.target.clone())
                };
                let target = match target {
                    Some(RepairTarget::Temperature {
                        slot: target_slot,
                        node,
                        ..
                    }) if slot <= target_slot => Some((target_slot, node)),
                    _ => None,
                };
                for (s, scenario) in scenarios.iter().enumerate() {
                    let adj = &mut work.adjoint[s * d..(s + 1) * d];
                    for room in &network.rooms {
                        let q = &room.quarters[slot];
                        let t = trace.scenario_temperature_c[s * n + room.node];
                        adj[room.node] += network.hours[slot]
                            * ((if t < q.required_c { -10_000. } else { 0. })
                                + (if t > q.maximum_c { 1_000. } else { 0. }));
                    }
                    let (prior, mut gradient) = ops[s].pullback(adj);
                    adj.copy_from_slice(&prior);
                    for room in &network.rooms {
                        gradient[room.node] += network.hours[slot] / 1000. * price;
                    }
                    for (node, value) in gradient.iter().enumerate() {
                        work.gradient[slot * n + node] += scenario.weight * value;
                    }
                    if let Some((target_slot, node)) = target {
                        let (adjoint, sensitivity) = if variant {
                            let repair = work.repair.as_mut().unwrap();
                            (&mut repair.adjoint, &mut repair.gradient)
                        } else {
                            let probe = work.probe.as_mut().unwrap();
                            (&mut probe.adjoint, &mut probe.gradient)
                        };
                        let adj = &mut adjoint[s * d..(s + 1) * d];
                        if slot == target_slot {
                            adj[node] += 1.;
                        }
                        let (prior, gradient) = ops[s].pullback(adj);
                        adj.copy_from_slice(&prior);
                        for (node, value) in gradient.iter().enumerate() {
                            sensitivity[slot * n + node] += scenario.weight * value;
                        }
                    }
                }
                if slot == 0 {
                    work.phase = if variant {
                        Phase::VariantRank
                    } else {
                        Phase::Rank
                    };
                } else {
                    work.slot -= 1;
                }
            }
            Phase::VariantScan => {
                let slot = work.slot;
                let Some(trace) =
                    pages.get::<TracePage>(&trace_key(&work.identity, work.incumbent.id, slot))?
                else {
                    break;
                };
                let Some(reference) =
                    pages.get::<ReferencePage>(&reference_key(&work.identity, slot))?
                else {
                    break;
                };
                let changed = network.rooms.iter().enumerate().any(|(r, _)| {
                    (0..=slot)
                        .any(|q| work.incumbent.relays_on[r][q] != network.literal[r].relays_on[q])
                });
                if changed {
                    let v = work.variants.as_mut().unwrap();
                    for room in &network.rooms {
                        if trace.temperature_c[room.node] <= reference.mandatory[room.node] {
                            continue;
                        }
                        let upper = room.quarters[slot]
                            .maximum_c
                            .max(reference.mandatory[room.node])
                            .max(if reference.literal_feasible {
                                reference.literal[room.node]
                            } else {
                                f64::NEG_INFINITY
                            });
                        v.targets.push(UpperTarget {
                            slot,
                            node: room.node,
                            temperature: trace.temperature_c[room.node],
                            slack: upper - trace.temperature_c[room.node],
                        });
                    }
                    v.targets.sort_by(|a, b| {
                        a.slack
                            .total_cmp(&b.slack)
                            .then(a.slot.cmp(&b.slot))
                            .then(a.node.cmp(&b.node))
                    });
                    // Repeated peaks from one room must not crowd every other
                    // room out of the finite diversification neighbourhood.
                    let mut nodes = HashSet::new();
                    let mut selected = vec![];
                    for (index, target) in v.targets.iter().enumerate() {
                        if nodes.insert(target.node) {
                            selected.push(index);
                        }
                    }
                    for index in 0..v.targets.len() {
                        if !selected.contains(&index) {
                            selected.push(index);
                        }
                    }
                    selected.truncate(VARIANT_TARGETS);
                    v.targets = selected
                        .into_iter()
                        .map(|index| v.targets[index].clone())
                        .collect();
                    v.targets.sort_by(|a, b| {
                        a.slack
                            .total_cmp(&b.slack)
                            .then(a.slot.cmp(&b.slot))
                            .then(a.node.cmp(&b.node))
                    });
                }
                work.slot += 1;
                if work.slot == network.hours.len() {
                    next_variant_target(network, &scenarios, &mut work);
                }
            }
            Phase::VariantRank => {
                let repair = work.repair.as_ref().unwrap();
                let target = work.variants.as_ref().unwrap().targets
                    [work.variants.as_ref().unwrap().target_index]
                    .clone();
                let mut controls = vec![];
                for (r, room) in network.rooms.iter().enumerate() {
                    for slot in 0..=target.slot {
                        let q = &room.quarters[slot];
                        for (relay, power) in q.relay_w.iter().enumerate() {
                            if q.fixed_relays[relay].is_some()
                                || !work.incumbent.relays_on[r][slot][relay]
                            {
                                continue;
                            }
                            let effect = power * repair.gradient[slot * n + room.node];
                            if effect > 0. {
                                controls.push((
                                    effect,
                                    -power * work.gradient[slot * n + room.node],
                                    Bit {
                                        room: r,
                                        slot,
                                        relay,
                                    },
                                ));
                            }
                        }
                    }
                }
                let mut chosen = vec![];
                controls.sort_by(|a, b| b.0.total_cmp(&a.0));
                for c in controls.iter().take(PAIR_SIDE) {
                    chosen.push(c.clone());
                }
                controls.sort_by(|a, b| (a.1 / a.0).total_cmp(&(b.1 / b.0)));
                for c in controls.iter().take(PAIR_SIDE) {
                    if !chosen.iter().any(|x: &(f64, f64, Bit)| x.2 == c.2) {
                        chosen.push(c.clone());
                    }
                }
                if chosen.is_empty() {
                    work.variants.as_mut().unwrap().target_index += 1;
                    next_variant_target(network, &scenarios, &mut work);
                } else {
                    let v = work.variants.as_mut().unwrap();
                    v.pulse_count = 1;
                    v.single_bits = chosen.iter().map(|c| c.2.clone()).collect();
                    let edits = chosen
                        .into_iter()
                        .map(|(_, prediction, bit)| Edit {
                            bits: vec![bit],
                            prediction,
                        })
                        .collect();
                    start_variant_trials(network, &scenarios, &mut work, &mut pages, edits)?;
                }
            }
            Phase::VariantTrials => {
                let key = work.repair.as_ref().unwrap().edit_key.clone();
                let Some(page) = pages.get::<LanePage>(&key)? else {
                    break;
                };
                let edits = &page.edits;
                let slot = work.slot;
                let Some(ops) = load_operators(&pages, &scenarios, slot, n)? else {
                    break;
                };
                let Some(reference) =
                    pages.get::<ReferencePage>(&reference_key(&work.identity, slot))?
                else {
                    break;
                };
                let target = work.variants.as_ref().unwrap().targets
                    [work.variants.as_ref().unwrap().target_index]
                    .clone();
                let base = program_watts(network, &work.incumbent, slot);
                for (i, edit) in edits.iter().enumerate() {
                    if !work.batch_active[i] {
                        continue;
                    }
                    let watts = edited_watts(network, &work.incumbent, &base, edit, slot);
                    let (trace, cost, cold) = advance_program(
                        network,
                        &scenarios,
                        &ops,
                        &mut work.states[i * sd..(i + 1) * sd],
                        &watts,
                        slot,
                    );
                    work.batch_objective[i] += cost;
                    work.batch_cold[i] += cold;
                    accumulate_policy(
                        network,
                        slot,
                        &trace,
                        &watts,
                        Some(&reference),
                        &mut work.batch_policy[i],
                    );
                    if slot == target.slot {
                        work.batch_effect[i] =
                            target.temperature - trace.temperature_c[target.node];
                    }
                    if exceeds_upper(network, slot, &trace.temperature_c, &reference)
                        || !power_feasible(network, slot, &watts)
                    {
                        work.batch_active[i] = false;
                    }
                }
                work.slot += 1;
                if work.slot == network.hours.len() {
                    let offsets = bit_offsets(network);
                    let base = command_key(network, &work.incumbent.relays_on);
                    for (i, edit) in edits.iter().enumerate() {
                        let admissible = work.batch_active[i]
                            && policy_admissible(
                                &work.batch_policy[i],
                                &work.literal_policy,
                                work.literal_feasible,
                            );
                        memo_put(
                            &mut work.memo,
                            toggled_key(&base, &edit.bits, &offsets),
                            admissible.then_some(work.batch_objective[i]),
                        );
                    }
                    let best = (0..edits.len())
                        .filter(|i| {
                            work.batch_active[*i]
                                && work.batch_effect[*i] > 0.
                                && work.batch_objective[*i] <= work.reference_objective + EPS
                                && policy_admissible(
                                    &work.batch_policy[*i],
                                    &work.literal_policy,
                                    work.literal_feasible,
                                )
                        })
                        .max_by(|a, b| {
                            work.batch_effect[*a]
                                .total_cmp(&work.batch_effect[*b])
                                .then_with(|| {
                                    work.batch_objective[*b].total_cmp(&work.batch_objective[*a])
                                })
                        });
                    let pulse = work.variants.as_ref().unwrap().pulse_count;
                    if let Some(i) = best {
                        let mut program = work.incumbent.clone();
                        for bit in &edits[i].bits {
                            program.relays_on[bit.room][bit.slot][bit.relay] = false;
                        }
                        program.id = 2 * EDIT_ALLOWANCE + 1 + pulse;
                        program.objective = work.batch_objective[i];
                        program.cold_degree_hours = work.batch_cold[i];
                        program.policy = work.batch_policy[i].clone();
                        let v = work.variants.as_mut().unwrap();
                        if pulse == 1 {
                            v.one = Some(program);
                            v.one_effect = work.batch_effect[i];
                        } else {
                            v.two = Some(program);
                            v.two_effect = work.batch_effect[i];
                        }
                    }
                    if let Some(index) = best.filter(|_| pulse == 1) {
                        let first = edits[index].bits[0].clone();
                        let v = work.variants.as_mut().unwrap();
                        v.pulse_count = 2;
                        let mut pairs = vec![];
                        for bit in &v.single_bits {
                            if *bit == first {
                                continue;
                            }
                            let mut bits = vec![first.clone(), bit.clone()];
                            bits.sort_by_key(|b| (b.slot, b.room, b.relay));
                            pairs.push(Edit {
                                bits,
                                prediction: 0.,
                            });
                        }
                        start_variant_trials(network, &scenarios, &mut work, &mut pages, pairs)?;
                    } else {
                        if pulse == 1 {
                            work.variants.as_mut().unwrap().target_index += 1;
                        }
                        next_variant_target(network, &scenarios, &mut work);
                    }
                }
            }
            Phase::VariantReplay => {
                let slot = work.slot;
                let Some(ops) = load_operators(&pages, &scenarios, slot, n)? else {
                    break;
                };
                let program = &work.repair.as_ref().unwrap().program;
                let watts = program_watts(network, program, slot);
                let (trace, _, _) =
                    advance_program(network, &scenarios, &ops, &mut work.states, &watts, slot);
                pages.put(trace_key(&work.identity, program.id, slot), &trace)?;
                work.slot += 1;
                if work.slot == network.hours.len() {
                    retain_best(&mut work.ladder, work.repair.take().unwrap().program);
                    let v = work.variants.as_mut().unwrap();
                    if v.pending.is_empty() {
                        complete(&mut work);
                    } else {
                        let program = v.pending.remove(0);
                        work.repair = Some(RepairLane {
                            program,
                            target: None,
                            edit_key: String::new(),
                            gradient: vec![],
                            adjoint: vec![],
                        });
                        work.states = initial_states(&scenarios, 1);
                        work.slot = 0;
                    }
                }
            }
            Phase::Rank => compose_round(network, &scenarios, &mut work, &mut pages, true)?,
            Phase::Trial => {
                let key = edit_key(&work.identity, work.round, work.batch);
                let Some(page) = pages.get::<LanePage>(&key)? else {
                    break;
                };
                let edits = &page.edits;
                if edits.len() != page.proposals.len() || edits.len() != page.fresh.len() {
                    return Err("Invalid room search lane page".into());
                }
                if !work.batch_started {
                    // Resume never re-enters this branch, so each new complete
                    // programme lane is reserved exactly once.
                    reserve(&mut work, page.fresh.iter().filter(|f| **f).count());
                    work.batch_failure = edits
                        .iter()
                        .map(|edit| first_power_target(network, &work.incumbent, edit))
                        .collect();
                    work.batch_active = work.batch_failure.iter().map(Option::is_none).collect();
                    work.witness.rejected_electrical +=
                        work.batch_active.iter().filter(|active| !**active).count();
                    for (index, failure) in work.batch_failure.clone().iter().enumerate() {
                        if let Some(target) = failure {
                            if page.proposals[index].is_none() {
                                remember_blocked_insertion(
                                    network,
                                    &mut work,
                                    &edits[index],
                                    target,
                                );
                            }
                        }
                    }
                    work.states = initial_states(&scenarios, edits.len());
                    work.batch_objective = vec![0.; edits.len()];
                    work.batch_cold = vec![0.; edits.len()];
                    work.batch_policy = vec![PolicySummary::new(network.rooms.len()); edits.len()];
                    work.batch_started = true;
                    work.cursor += 1;
                    continue;
                }
                if [
                    work.batch_active.len(),
                    work.batch_failure.len(),
                    work.batch_objective.len(),
                    work.batch_cold.len(),
                    work.batch_policy.len(),
                ]
                .iter()
                .any(|len| *len != edits.len())
                    || work.states.len() != edits.len() * sd
                {
                    return Err("Invalid room search checkpoint".into());
                }
                if work.slot < network.hours.len() && work.batch_active.iter().any(|v| *v) {
                    let slot = work.slot;
                    let Some(ops) = load_operators(&pages, &scenarios, slot, n)? else {
                        break;
                    };
                    let Some(reference) =
                        pages.get::<ReferencePage>(&reference_key(&work.identity, slot))?
                    else {
                        break;
                    };
                    let base = program_watts(network, &work.incumbent, slot);
                    for (i, edit) in edits.iter().enumerate() {
                        if !work.batch_active[i] {
                            continue;
                        }
                        let watts = edited_watts(network, &work.incumbent, &base, edit, slot);
                        let (trace, cost, cold) = advance_program(
                            network,
                            &scenarios,
                            &ops,
                            &mut work.states[i * sd..(i + 1) * sd],
                            &watts,
                            slot,
                        );
                        work.batch_objective[i] += cost;
                        work.batch_cold[i] += cold;
                        accumulate_policy(
                            network,
                            slot,
                            &trace,
                            &watts,
                            Some(&reference),
                            &mut work.batch_policy[i],
                        );
                        if exceeds_upper(network, slot, &trace.temperature_c, &reference) {
                            let target = first_repair_target(
                                network,
                                slot,
                                &trace.temperature_c,
                                &watts,
                                &reference,
                            )
                            .expect("upper violation has a witness");
                            if page.proposals[i].is_none() {
                                remember_blocked_insertion(network, &mut work, edit, &target);
                            }
                            work.batch_failure[i] = Some(target);
                            work.batch_active[i] = false;
                            work.witness.rejected_nominal_upper += 1;
                        }
                    }
                    work.slot += 1;
                }
                if work.slot == network.hours.len() || !work.batch_active.iter().any(|v| *v) {
                    let offsets = bit_offsets(network);
                    let base = command_key(network, &work.incumbent.relays_on);
                    let admissible: Vec<bool> = (0..edits.len())
                        .map(|i| {
                            work.batch_active[i]
                                && policy_admissible(
                                    &work.batch_policy[i],
                                    &work.literal_policy,
                                    work.literal_feasible,
                                )
                        })
                        .collect();
                    for (i, edit) in edits.iter().enumerate() {
                        memo_put(
                            &mut work.memo,
                            toggled_key(&base, &edit.bits, &offsets),
                            admissible[i].then_some(work.batch_objective[i]),
                        );
                        if admissible[i]
                            && work.batch_objective[i] + EPS
                                < work
                                    .round_best
                                    .as_ref()
                                    .map_or(work.incumbent.objective, |b| b.objective)
                        {
                            work.round_best = Some(RoundBest {
                                bits: edit.bits.clone(),
                                proposal: page.proposals[i],
                                objective: work.batch_objective[i],
                                cold_degree_hours: work.batch_cold[i],
                                policy: work.batch_policy[i].clone(),
                            });
                        }
                    }
                    for (i, id) in page.proposals.iter().enumerate() {
                        let Some(id) = id else {
                            continue;
                        };
                        let Some(index) = work.proposals.iter().position(|p| p.id == *id) else {
                            continue;
                        };
                        let proposal = work.proposals.remove(index);
                        let result = if admissible[i] {
                            LaneResult::Admissible
                        } else {
                            LaneResult::Failed(work.batch_failure[i].clone())
                        };
                        resolve_proposal(&mut work, &proposal, result);
                    }
                    work.batch += 1;
                    work.slot = 0;
                    work.batch_started = false;
                    work.states.clear();
                    work.batch_active.clear();
                    work.batch_failure.clear();
                    work.batch_objective.clear();
                    work.batch_cold.clear();
                    work.batch_policy.clear();
                    flush_blocked(&mut work);
                    // Finish the ordinary batch and accept its best before any
                    // pending intent is rebased on the latest retained programme.
                    if work.round_best.is_some() || work.batch == work.batches {
                        work.phase = Phase::Choose;
                    }
                }
            }
            Phase::Choose => {
                if let Some(best) = work.round_best.take() {
                    let mut program = work.incumbent.clone();
                    for bit in &best.bits {
                        program.relays_on[bit.room][bit.slot][bit.relay] ^= true;
                    }
                    // Intent-derived programmes keep their own id range.
                    program.id = work.round
                        + if best.proposal.is_some() {
                            EDIT_ALLOWANCE
                        } else {
                            0
                        };
                    program.objective = best.objective;
                    program.cold_degree_hours = best.cold_degree_hours;
                    program.policy = best.policy;
                    work.incumbent = program;
                    work.states = initial_states(&scenarios, 1);
                    work.slot = 0;
                    work.phase = Phase::Replay;
                } else if work.witness.attempted < REFINEMENT_ALLOWANCE
                    && (!work.ordinary_round || agenda_pending(&work))
                {
                    start_backward(network, &scenarios, &mut work);
                } else {
                    finish_refinement(network, &mut work);
                }
            }
            Phase::Replay => {
                let slot = work.slot;
                let Some(ops) = load_operators(&pages, &scenarios, slot, n)? else {
                    break;
                };
                let watts = program_watts(network, &work.incumbent, slot);
                let (trace, _, _) =
                    advance_program(network, &scenarios, &ops, &mut work.states, &watts, slot);
                pages.put(trace_key(&work.identity, work.incumbent.id, slot), &trace)?;
                work.slot += 1;
                if work.slot == network.hours.len() {
                    retain_best(&mut work.ladder, work.incumbent.clone());
                    work.witness.accepted_improvements += 1;
                    work.states.clear();
                    if work.witness.attempted >= REFINEMENT_ALLOWANCE {
                        finish_refinement(network, &mut work);
                    } else {
                        start_backward(network, &scenarios, &mut work);
                    }
                }
            }
        }
        work.cursor += 1;
    }
    let done = matches!(work.phase, Phase::Complete);
    let candidates = if done {
        let programs: Vec<_> = if work.ladder.is_empty() {
            vec![&work.incumbent]
        } else {
            work.ladder.iter().collect()
        };
        programs
            .iter()
            .map(|p| SearchCandidate {
                plans: plans(network, p),
                objective: p.objective,
                trajectory_prefix: trace_prefix(&work.identity, p.id),
            })
            .collect()
    } else {
        vec![]
    };
    let requests = requested(network, &scenarios, &work);
    let witness = work.witness.clone();
    Ok(SearchAdvanced {
        work,
        complete: done,
        put_pages: pages.writes,
        requests,
        candidates,
        witness,
    })
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum AdvanceOutput {
    Advanced { result: Box<SearchAdvanced> },
    Failed { issue: String },
}
pub fn window_json(bytes: &[u8]) -> Vec<u8> {
    let result = serde_json::from_slice::<SearchWindowInput>(bytes)
        .map_err(|e| e.to_string())
        .and_then(advance_window);
    serde_json::to_vec(&match result {
        Ok(result) => AdvanceOutput::Advanced {
            result: Box::new(result),
        },
        Err(issue) => AdvanceOutput::Failed { issue },
    })
    .expect("finite paged search output")
}
/// The CLI and Wasm both call the same page owner.
pub fn advance_json(bytes: &[u8]) -> Vec<u8> {
    window_json(bytes)
}

fn validate(network: &SearchIntent) -> Result<(), String> {
    let slots = network.hours.len();
    if slots == 0
        || network.literal.len() != network.rooms.len()
        || [
            network.headroom_w.len(),
            network.import_sek_per_kwh.len(),
            network.export_sek_per_kwh.len(),
            network.surplus_w.len(),
        ]
        .iter()
        .any(|n| *n != slots)
        || network.hours.iter().any(|h| !h.is_finite() || *h < 0.)
        || network
            .headroom_w
            .iter()
            .chain(&network.import_sek_per_kwh)
            .chain(&network.export_sek_per_kwh)
            .chain(&network.surplus_w)
            .any(|v| !v.is_finite())
    {
        return Err("Invalid coupled Boolean room search intent".into());
    }
    for (r, room) in network.rooms.iter().enumerate() {
        if room.node >= network.node_count
            || network.rooms[..r]
                .iter()
                .any(|prior| prior.node == room.node)
            || room.quarters.len() != slots
            || room.quarters.iter().any(|q| {
                q.fixed_relays.len() != q.relay_w.len()
                    || q.relay_w.iter().any(|w| !w.is_finite() || *w < 0.)
                    || !q.maximum_w.is_finite()
                    || q.maximum_w < 0.
                    || !q.required_c.is_finite()
                    || !q.maximum_c.is_finite()
            })
        {
            return Err("Invalid coupled room command intent".into());
        }
        let plan = &network.literal[r];
        if plan.relays_on.len() != slots
            || (!plan.room_targets_c.is_empty() && plan.room_targets_c.len() != slots)
            || plan.relays_on.iter().zip(&room.quarters).any(|(row, q)| {
                row.len() != q.relay_w.len()
                    || row
                        .iter()
                        .zip(&q.fixed_relays)
                        .any(|(on, f)| f.is_some_and(|fixed| fixed != *on))
            })
        {
            return Err("Invalid frozen literal relay program".into());
        }
    }
    for (i, heater) in network.fixed_heaters.iter().enumerate() {
        if heater.node >= network.node_count
            || network.rooms.iter().any(|r| r.node == heater.node)
            || network.fixed_heaters[..i]
                .iter()
                .any(|h| h.node == heater.node)
            || heater.watts.len() != slots
            || heater.watts.iter().any(|w| !w.is_finite() || *w < 0.)
        {
            return Err("Invalid fixed heater intent".into());
        }
    }
    Ok(())
}

fn rank(network: &SearchIntent, incumbent: &Program, gradient: &[f64], round: usize) -> Vec<Edit> {
    let mut singles = vec![];
    for (r, room) in network.rooms.iter().enumerate() {
        for (slot, q) in room.quarters.iter().enumerate() {
            for (relay, power) in q.relay_w.iter().enumerate() {
                if q.fixed_relays[relay].is_some() || *power == 0. {
                    continue;
                }
                let sign = if incumbent.relays_on[r][slot][relay] {
                    -1.
                } else {
                    1.
                };
                singles.push(Edit {
                    bits: vec![Bit {
                        room: r,
                        slot,
                        relay,
                    }],
                    prediction: sign * power * gradient[slot * network.node_count + room.node],
                });
            }
        }
    }
    singles.sort_by(|a, b| a.prediction.total_cmp(&b.prediction));
    let removals: Vec<_> = singles
        .iter()
        .filter(|e| {
            let b = &e.bits[0];
            incumbent.relays_on[b.room][b.slot][b.relay]
        })
        .cloned()
        .collect();
    let additions: Vec<_> = singles
        .iter()
        .filter(|e| {
            let b = &e.bits[0];
            !incumbent.relays_on[b.room][b.slot][b.relay]
        })
        .cloned()
        .collect();
    let mut edits: Vec<_> = singles.iter().take(SINGLE_SHORTLIST).cloned().collect();
    // Each room keeps its own ranked single-quarter alternatives. A blocked
    // leading bit must not invalidate every larger nested insertion prefix.
    for room in 0..network.rooms.len() {
        edits.extend(
            singles
                .iter()
                .filter(|e| e.bits[0].room == room)
                .take(PAIR_SIDE)
                .cloned(),
        );
    }
    for removal in removals.iter().take(PAIR_SIDE) {
        for addition in additions.iter().take(PAIR_SIDE) {
            edits.push(Edit {
                bits: vec![removal.bits[0].clone(), addition.bits[0].clone()],
                prediction: removal.prediction + addition.prediction,
            });
        }
    }
    // A single accepted move can repair an entire heating run. Prefix sizes
    // concern computational search coverage, never comfort or device limits.
    for side in [&removals, &additions] {
        for count in prefix_sizes(side.len()) {
            edits.push(batch(&side[..count]));
        }
        for room in 0..network.rooms.len() {
            let room_edits: Vec<_> = side
                .iter()
                .filter(|e| e.bits[0].room == room)
                .cloned()
                .collect();
            for count in prefix_sizes(room_edits.len()) {
                edits.push(batch(&room_edits[..count]));
            }
        }
    }
    // Include unequal coordinated changes: one hot-room removal may release
    // capacity or a reference peak for a long cold-room heating run, or vice versa.
    for count in prefix_sizes(removals.len().max(additions.len())) {
        if !removals.is_empty() && !additions.is_empty() {
            for (remove, add) in [
                (count.min(removals.len()), count.min(additions.len())),
                (1, count.min(additions.len())),
                (count.min(removals.len()), 1),
            ] {
                let mut together = batch(&removals[..remove]);
                let insertion = batch(&additions[..add]);
                together.bits.extend(insertion.bits);
                together.prediction += insertion.prediction;
                edits.push(together);
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    edits.retain(|edit| seen.insert(edit.bits.clone()));
    // Stable sorting preserves room/quarter/relay ordering for equal predictions.
    edits.sort_by(|a, b| a.prediction.total_cmp(&b.prediction));
    // A bounded first batch covers every room, plus coupled alternatives. A
    // useful batch refreshes sensitivities immediately instead of spending the
    // remaining allowance on derivatives from an obsolete complete program.
    let mut front = vec![];
    if !edits.is_empty() {
        front.push(0);
    }
    for offset in 0..network.rooms.len() {
        let room = (offset + round) % network.rooms.len();
        for single in [false, true] {
            let indices: Vec<_> = edits
                .iter()
                .enumerate()
                .filter(|(_, e)| {
                    (e.bits.len() == 1) == single && e.bits.iter().all(|b| b.room == room)
                })
                .map(|(index, _)| index)
                .collect();
            if !indices.is_empty() {
                let rank = if single {
                    round % indices.len().min(PAIR_SIDE)
                } else {
                    0
                };
                let index = indices[rank];
                if !front.contains(&index) {
                    front.push(index);
                }
            }
        }
    }
    for (index, _) in edits
        .iter()
        .enumerate()
        .filter(|(_, e)| e.bits.iter().any(|b| b.room != e.bits[0].room))
        .take(PAIR_SIDE)
    {
        if !front.contains(&index) {
            front.push(index);
        }
    }
    let mut ordered = vec![];
    let mut included = vec![false; edits.len()];
    for index in front.iter().copied().chain(0..edits.len()) {
        if !included[index] {
            included[index] = true;
            ordered.push(index);
        }
    }
    edits = ordered.into_iter().map(|i| edits[i].clone()).collect();
    for edit in &mut edits {
        edit.bits.sort_by_key(|bit| (bit.slot, bit.room, bit.relay));
    }
    edits
}

fn prefix_sizes(length: usize) -> Vec<usize> {
    let mut sizes = vec![];
    let mut count = 1;
    while count < length {
        sizes.push(count);
        count = count.saturating_mul(2);
    }
    if length > 0 {
        sizes.push(length);
    }
    sizes
}

fn batch(edits: &[Edit]) -> Edit {
    Edit {
        bits: edits
            .iter()
            .flat_map(|edit| edit.bits.iter().cloned())
            .collect(),
        prediction: edits.iter().map(|edit| edit.prediction).sum(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::room_heating::{Input as RoomInput, IntervalHeaterPower, Quarter};
    use crate::room_network;
    use crate::room_network::Input;
    use serde_json::Value;
    use shs_planner_models::room_network_operator::AffineRoomInterval;
    use shs_planner_models::{
        room::{Interval, Transition},
        room_network::{Edge, Node},
    };

    #[derive(Clone)]
    struct SearchScenario {
        initial_state: Vec<f64>,
        weight: f64,
        operators: Vec<AffineRoomInterval>,
    }
    fn intent(n: &Input) -> SearchIntent {
        SearchIntent {
            node_count: n.nodes.len(),
            rooms: n
                .rooms
                .iter()
                .map(|r| SearchRoom {
                    node: r.node,
                    quarters: r
                        .input
                        .quarters
                        .iter()
                        .map(|q| SearchQuarter {
                            required_c: q.required_c,
                            maximum_c: q.maximum_c,
                            maximum_w: q.maximum_w,
                            relay_w: q.relay_w.clone(),
                            fixed_relays: q.fixed_relays.clone(),
                        })
                        .collect(),
                })
                .collect(),
            fixed_heaters: n
                .fixed_heaters
                .iter()
                .map(|h| SearchFixedHeater {
                    node: h.node,
                    watts: h.watts.clone(),
                })
                .collect(),
            hours: n.hours.clone(),
            headroom_w: n.headroom_w.clone(),
            import_sek_per_kwh: n.import_sek_per_kwh.clone(),
            export_sek_per_kwh: n.export_sek_per_kwh.clone(),
            surplus_w: n.surplus_w.clone(),
            literal: n
                .literal
                .as_ref()
                .unwrap()
                .iter()
                .map(|p| SearchProgram {
                    relays_on: p.relays_on.clone(),
                    room_targets_c: p.room_targets_c.clone(),
                })
                .collect(),
            accepted: n.accepted.as_ref().map(|plans| {
                plans
                    .iter()
                    .map(|p| SearchProgram {
                        relays_on: p.relays_on.clone(),
                        room_targets_c: p.room_targets_c.clone(),
                    })
                    .collect()
            }),
        }
    }
    // Independently generated synthetic rooms; no captured household observations.
    fn network(count: usize, slots: usize) -> Input {
        let transition = Transition {
            decay: 1.,
            offset_c: 0.,
            stored_heat_release: 0.,
            gain_c_per_w: 0.,
            stored_heat_gain_c_per_w: 0.,
            carry: 1.,
        };
        let nodes = (0..count)
            .map(|i| Node {
                key: format!("synthetic-{i}"),
                start_c: 20.,
                start_stored_heat_c: 0.,
                outdoor_per_h: 0.,
                gain_c_per_wh: vec![0.004; slots],
                lag_h: 0.,
                forcing_c_per_h: vec![0.; slots],
                incoming: vec![],
                legacy_steps: None,
            })
            .collect();
        let rooms = (0..count)
            .map(|node| room_network::Room {
                node,
                input: RoomInput {
                    interval_initial_heating: None,
                    start_c: 20.,
                    start_stored_heat_c: 0.,
                    thermostats: vec![],
                    interval_heaters: Some(vec![IntervalHeaterPower::Fixed { on_w: 1000. }]),
                    quarters: (0..slots)
                        .map(|_| Quarter {
                            room_floor_c: None,
                            room_floor_maximum_w: None,
                            physics: Interval {
                                hours: 0.25,
                                steps: 15,
                                memory_scale: None,
                                step: transition,
                                relay_budget_w: Some(1000.),
                            },
                            transition,
                            required_c: 20.,
                            maximum_c: 22.,
                            maximum_w: 1000.,
                            relay_w: vec![1000.],
                            thermostat_power_w: None,
                            fixed_relays: vec![None],
                            fixed_targets_c: vec![],
                            import_sek_per_kwh: 1.,
                            export_sek_per_kwh: 0.,
                            surplus_w: 0.,
                            room_target: None,
                        })
                        .collect(),
                },
            })
            .collect();
        let literal = Some(
            (0..count)
                .map(|_| Plan {
                    targets_c: vec![vec![]; slots],
                    relays_on: vec![vec![false]; slots],
                    ..Plan::default()
                })
                .collect(),
        );
        Input {
            fixed_heaters: vec![],
            nodes,
            rooms,
            stage: count - 1,
            hours: vec![0.25; slots],
            headroom_w: vec![1000. * count as f64; slots],
            import_sek_per_kwh: vec![1.; slots],
            export_sek_per_kwh: vec![0.; slots],
            surplus_w: vec![0.; slots],
            accepted: None,
            literal,
        }
    }

    #[derive(Clone, Debug, Serialize)]
    struct HydratedCandidate {
        plans: Vec<Plan>,
        temperature_c: Vec<Vec<f64>>,
        objective: f64,
    }
    #[derive(Serialize)]
    struct BlockedOrigin {
        room: usize,
        base_program: usize,
        relays_on: Vec<Vec<Vec<bool>>>,
    }
    #[derive(Serialize)]
    struct LocalResult {
        work: SearchWork,
        candidates: Vec<HydratedCandidate>,
        witness: SearchWitness,
        pages: std::collections::BTreeMap<String, Value>,
        largest_work: usize,
        gradient: Vec<f64>,
        blocked_origins: Vec<BlockedOrigin>,
    }
    fn scenario(network: &Input, start: f64, weight: f64) -> SearchScenario {
        let mut state: Vec<_> = network
            .nodes
            .iter()
            .map(|n| n.start_c)
            .chain(network.nodes.iter().map(|n| n.start_stored_heat_c))
            .collect();
        state[0] = start;
        SearchScenario {
            initial_state: state,
            weight,
            operators: network
                .hours
                .iter()
                .enumerate()
                .map(|(slot, h)| AffineRoomInterval::compile(&network.nodes, slot, *h).unwrap())
                .collect(),
        }
    }
    fn prepare(
        network: &Input,
        scenarios: Vec<SearchScenario>,
    ) -> (SearchCatalog, std::collections::BTreeMap<String, Value>) {
        let mut pages = std::collections::BTreeMap::new();
        let mut headers = vec![];
        for (s, scenario) in scenarios.into_iter().enumerate() {
            let prefix = format!("synthetic-operators/{s}");
            for (slot, operator) in scenario.operators.into_iter().enumerate() {
                pages.insert(
                    operator_key(&prefix, slot),
                    serde_json::to_value(operator.endpoint_operator().unwrap()).unwrap(),
                );
            }
            headers.push(ScenarioHeader {
                initial_state: scenario.initial_state,
                weight: scenario.weight,
                operator_prefix: prefix,
            });
        }
        (
            SearchCatalog {
                identity: {
                    use std::hash::{Hash, Hasher};
                    let mut hash = std::collections::hash_map::DefaultHasher::new();
                    serde_json::to_vec(&(&pages, &headers, intent(network)))
                        .unwrap()
                        .hash(&mut hash);
                    format!("synthetic-search-{:x}", hash.finish())
                },
                scenarios: headers,
            },
            pages,
        )
    }
    fn hydrate(
        network: &Input,
        candidate: &SearchCandidate,
        pages: &std::collections::BTreeMap<String, Value>,
    ) -> HydratedCandidate {
        let mut result = HydratedCandidate {
            plans: candidate.plans.clone(),
            temperature_c: vec![vec![]; network.nodes.len()],
            objective: candidate.objective,
        };
        for slot in 0..network.hours.len() {
            let trace: TracePage = serde_json::from_value(
                pages[&operator_key(&candidate.trajectory_prefix, slot)].clone(),
            )
            .unwrap();
            for n in 0..network.nodes.len() {
                result.temperature_c[n].push(trace.temperature_c[n]);
            }
            for (r, room) in network.rooms.iter().enumerate() {
                let t = trace.temperature_c[room.node];
                result.plans[r].temperature_c.push(t);
                result.plans[r]
                    .shortfall_c
                    .push((room.input.quarters[slot].required_c - t).max(0.));
            }
        }
        result
    }
    fn run_pages(
        network: &Input,
        catalog: SearchCatalog,
        pages: std::collections::BTreeMap<String, Value>,
        partition: usize,
        elapsed: Option<u32>,
    ) -> LocalResult {
        run_pages_cache(network, catalog, pages, partition, elapsed, None)
    }
    fn run_pages_cache(
        network: &Input,
        catalog: SearchCatalog,
        mut pages: std::collections::BTreeMap<String, Value>,
        partition: usize,
        elapsed: Option<u32>,
        cache: Option<(usize, usize, bool)>,
    ) -> LocalResult {
        let reset = |op, aux| {
            OPERATORS.with(|c| *c.borrow_mut() = ImmutableCache::new(op));
            AUXILIARY.with(|c| *c.borrow_mut() = ImmutableCache::new(aux));
        };
        if let Some((op, aux, _)) = cache {
            reset(op, aux);
        }
        let mut work = None;
        let mut supplied = vec![];
        let mut largest_work = 0;
        let mut gradient = vec![];
        let mut blocked_origins = vec![];
        loop {
            if let Some((op, aux, true)) = cache {
                reset(op, aux);
            }
            let result = advance(
                &intent(network),
                &catalog,
                work,
                &supplied,
                partition,
                elapsed,
            )
            .unwrap();
            // A queued insertion proposal is always composed against the
            // retained programme current at that window.
            for queued in &result.work.agenda {
                let IntentOrigin::Insertion { room } = &queued.origin else {
                    continue;
                };
                let (room, base_program) = (*room, result.work.incumbent.id);
                if queued.outstanding > 0
                    && !blocked_origins.iter().any(|origin: &BlockedOrigin| {
                        origin.room == room && origin.base_program == base_program
                    })
                {
                    blocked_origins.push(BlockedOrigin {
                        room,
                        base_program,
                        relays_on: result.work.incumbent.relays_on.clone(),
                    });
                }
            }
            for p in &result.put_pages {
                if let Some(prior) = pages.insert(p.key.clone(), p.value.clone()) {
                    assert_eq!(prior, p.value, "immutable pages must not change");
                }
            }
            largest_work = largest_work.max(serde_json::to_vec(&result.work).unwrap().len());
            if !result.work.gradient.is_empty() {
                gradient = result.work.gradient.clone();
            }
            if result.complete {
                let candidates = result
                    .candidates
                    .iter()
                    .map(|c| hydrate(network, c, &pages))
                    .collect();
                return LocalResult {
                    work: result.work,
                    candidates,
                    witness: result.witness,
                    pages,
                    largest_work,
                    gradient,
                    blocked_origins,
                };
            }
            assert!(!result.requests.is_empty() || result.work.cursor > 0);
            supplied = result
                .requests
                .iter()
                .map(|key| SearchPage {
                    key: key.clone(),
                    value: pages
                        .get(key)
                        .unwrap_or_else(|| panic!("missing requested artifact {key}"))
                        .clone(),
                })
                .collect();
            work =
                Some(serde_json::from_slice(&serde_json::to_vec(&result.work).unwrap()).unwrap());
        }
    }
    fn run(n: &Input, partition: usize) -> LocalResult {
        run_guided(n, vec![scenario(n, n.nodes[0].start_c, 1.)], partition)
    }
    fn run_guided(n: &Input, scenarios: Vec<SearchScenario>, partition: usize) -> LocalResult {
        let (catalog, pages) = prepare(n, scenarios);
        run_pages(n, catalog, pages, partition, None)
    }
    fn paired_network() -> Input {
        let mut n = network(2, 1);
        n.nodes[0].incoming = vec![Edge {
            node: 1,
            rates: vec![vec![4.]],
        }];
        n.nodes[1].incoming = vec![Edge {
            node: 0,
            rates: vec![vec![4.]],
        }];
        n.rooms[0].input.quarters[0].required_c = 20.25;
        n.rooms[0].input.quarters[0].maximum_c = 20.4;
        n.rooms[1].input.quarters[0].required_c = 20.6;
        n.literal.as_mut().unwrap()[0].relays_on[0][0] = true;
        n
    }

    #[test]
    fn useful_deadline_preheat_uses_the_whole_complete_program() {
        let mut n = network(1, 4);
        n.nodes[0].start_c = 18.;
        for (slot, q) in n.rooms[0].input.quarters.iter_mut().enumerate() {
            q.required_c = if slot == 0 { 18. } else { 20. };
            q.maximum_c = 20.;
        }
        n.literal.as_mut().unwrap()[0].relays_on =
            vec![vec![false], vec![true], vec![true], vec![false]];
        let result = run(&n, usize::MAX);
        let best = &result.candidates[0];
        assert!(
            best.plans[0].relays_on[0][0],
            "must start before the deadline"
        );
        assert!(best.temperature_c[0][1] >= 20. - EPS);
        assert!(result.witness.accepted_improvements > 0);
    }

    #[test]
    fn delayed_heat_is_checked_after_the_edited_quarter() {
        let mut n = network(1, 12);
        n.nodes[0].lag_h = 1.;
        n.nodes[0].gain_c_per_wh.fill(0.008);
        for (slot, q) in n.rooms[0].input.quarters.iter_mut().enumerate() {
            q.required_c = if slot == 0 { 20.2 } else { 18. };
            q.maximum_c = 20.3;
        }
        let result = run(&n, usize::MAX);
        assert!(result.witness.rejected_nominal_upper > 0);
        assert!(result.candidates[0].plans[0]
            .relays_on
            .iter()
            .all(|on| !on[0]));
        assert!(result.witness.remaining_cold_degree_hours > 0.);
    }

    #[test]
    fn coordinated_removal_and_addition_warms_cold_room_without_raising_hot_reference() {
        let n = paired_network();
        let result = run(&n, usize::MAX);
        let best = &result.candidates[0];
        assert!(!best.plans[0].relays_on[0][0]);
        assert!(best.plans[1].relays_on[0][0]);
        assert!(best.temperature_c[0][0] >= 20.25);
        assert!(best.temperature_c[1][0] >= 20.6);
        assert!(result.witness.rejected_nominal_upper > 0);
    }

    #[test]
    fn heater_neighbor_self_return_is_in_the_ranked_objective() {
        let mut n = network(2, 4);
        n.nodes[0].incoming = vec![Edge {
            node: 1,
            rates: vec![vec![4.]],
        }];
        n.nodes[1].incoming = vec![Edge {
            node: 0,
            rates: vec![vec![4.]],
        }];
        // Node one's own heat is unavailable. Return heat from its warmed neighbor
        // keeps room zero warmer than treating that neighbor as a frozen sink.
        for q in &mut n.rooms[1].input.quarters {
            q.fixed_relays[0] = Some(false);
            q.required_c = 18.;
        }
        // A frozen 20C neighbor would yield only 20+(1-exp(-1))=20.632C
        // after one heating quarter. The simultaneous returning path meets20.68C.
        n.rooms[0].input.quarters[3].required_c = 20.68;
        let result = run(&n, usize::MAX);
        let best = &result.candidates[0];
        assert!(best.temperature_c[0][3] >= 20.68);
        assert!(best.temperature_c[1][3] > 20.2);
        let energy: f64 = best.plans[0].power_w.iter().sum::<f64>() * 0.25 / 1000.;
        assert!(
            (energy - 0.25).abs() < EPS,
            "coupled return makes a single quarter useful"
        );
        let off = network(2, 4);
        assert!(best.temperature_c[0][3] > off.nodes[0].start_c);
    }
    #[test]
    fn expected_upper_uses_weighted_endpoints_not_each_possible_path() {
        let mut n = network(1, 1);
        n.rooms[0].input.quarters[0].required_c = 20.5;
        n.rooms[0].input.quarters[0].maximum_c = 21.5;
        // The hot path reaches22.25C, while the expected endpoint21.125C
        // remains under21.5C. The user explicitly selected the expected rule.
        let result = run_guided(&n, vec![scenario(&n, 20., 9.), scenario(&n, 21.25, 1.)], 3);
        assert!(result.candidates[0].plans[0].relays_on[0][0]);
        assert!((result.candidates[0].temperature_c[0][0] - 21.125).abs() < EPS);
        let rejected = run_guided(&n, vec![scenario(&n, 20., 1.), scenario(&n, 21.25, 1.)], 2);
        assert!(!rejected.candidates[0].plans[0].relays_on[0][0]);
        assert!(rejected.witness.rejected_nominal_upper > 0);
    }

    #[test]
    fn expected_shortfall_is_computed_before_averaging_temperatures() {
        let mut n = network(1, 1);
        n.rooms[0].input.quarters[0].maximum_c = 100.;
        let result = run_guided(&n, vec![scenario(&n, 19., 1.), scenario(&n, 21., 3.)], 2);
        let best = &result.candidates[0];
        assert!(best.plans[0].relays_on[0][0]);
        assert!((best.temperature_c[0][0] - 21.5).abs() < EPS);
        assert!((best.objective - 0.25).abs() < EPS);
    }

    #[test]
    fn paged_search_is_exact_across_windows_serialization_and_clock_partitions() {
        let n = paired_network();
        let guidance = vec![scenario(&n, 20., 2.), scenario(&n, 20.1, 1.)];
        let one = run_guided(&n, guidance.clone(), 1);
        let uneven = run_guided(&n, guidance.clone(), 7);
        let whole = run_guided(&n, guidance.clone(), usize::MAX);
        let (catalog, pages) = prepare(&n, guidance);
        let clocked = run_pages(&n, catalog, pages, usize::MAX, Some(0));
        for result in [one, uneven, clocked] {
            assert_eq!(
                serde_json::to_value(&result.work).unwrap(),
                serde_json::to_value(&whole.work).unwrap()
            );
            assert_eq!(
                serde_json::to_value(&result.candidates).unwrap(),
                serde_json::to_value(&whole.candidates).unwrap()
            );
            assert_eq!(
                serde_json::to_value(&result.witness).unwrap(),
                serde_json::to_value(&whole.witness).unwrap()
            );
            assert_eq!(result.pages, whole.pages);
        }
    }

    #[test]
    fn elapsed_hours_control_cold_hot_cost_and_reverse_sensitivities() {
        for (start, penalty, slope) in [(19., 10_000., -10_000.), (23., 1_000., 1_000.)] {
            let mut one = network(1, 1);
            one.nodes[0].start_c = start;
            one.rooms[0].input.quarters[0].fixed_relays[0] = Some(false);
            let baseline = run(&one, 2);
            assert!((baseline.candidates[0].objective - penalty * 0.25).abs() < EPS);
            let mut split = network(1, 2);
            split.nodes[0].start_c = start;
            split.hours[0] = 0.;
            for q in &mut split.rooms[0].input.quarters {
                q.fixed_relays[0] = Some(false);
            }
            let result = run(&split, 2);
            assert!(
                (result.candidates[0].objective - baseline.candidates[0].objective).abs() < EPS
            );
            assert_eq!(result.gradient[0], 0.);
            let expected = slope * 0.25 * 0.004 * 0.25 + 0.25 / 1000.;
            assert!((result.gradient[1] - expected).abs() < EPS);
        }
    }

    #[test]
    fn impossible_zero_weight_paths_are_removed_but_positive_tiny_weights_remain() {
        let n = network(1, 1);
        let (mut catalog, _) = prepare(&n, vec![scenario(&n, 20., 1.)]);
        catalog.scenarios.push(ScenarioHeader {
            initial_state: vec![],
            weight: 0.,
            operator_prefix: String::new(),
        });
        assert_eq!(normalize_catalog(&intent(&n), &catalog).unwrap().len(), 1);
        catalog.scenarios[1] = ScenarioHeader {
            initial_state: vec![21.25, 0.],
            weight: 1e-300,
            operator_prefix: "tiny-positive".into(),
        };
        let normalized = normalize_catalog(&intent(&n), &catalog).unwrap();
        assert_eq!(normalized.len(), 2);
        assert_eq!(normalized[1].weight, 1e-300);
    }

    #[test]
    fn stale_identity_is_rejected_without_loading_artifact_pages() {
        let n = network(1, 1);
        let (catalog, _) = prepare(&n, vec![scenario(&n, 20., 1.)]);
        let first = advance(&intent(&n), &catalog, None, &[], 0, None).unwrap();
        let checkpoint = serde_json::from_slice(&serde_json::to_vec(&first.work).unwrap()).unwrap();
        let mut changed = catalog.clone();
        changed.identity = "different-synthetic-artifact".into();
        assert!(
            advance(&intent(&n), &changed, Some(checkpoint), &[], 0, None)
                .err()
                .unwrap()
                .contains("artifact identity changed")
        );
        changed.identity.clear();
        assert!(advance(&intent(&n), &changed, None, &[], 0, None)
            .err()
            .unwrap()
            .contains("requires a frozen artifact identity"));
    }

    #[test]
    fn expected_upper_tolerance_is_shared_with_final_qualification() {
        let mut n = network(1, 1);
        n.nodes[0].gain_c_per_wh[0] = 2e-11;
        n.rooms[0].input.quarters[0].maximum_c = 20.;
        let s = scenario(&n, 20., 1.);
        let headers = vec![ScenarioHeader {
            initial_state: s.initial_state.clone(),
            weight: 1.,
            operator_prefix: "synthetic".into(),
        }];
        let mut program = literal_program(&intent(&n));
        program.relays_on[0][0][0] = true;
        let watts = program_watts(&intent(&n), &program, 0);
        let mut state = s.initial_state.clone();
        let (trace, _, _) = advance_program(
            &intent(&n),
            &headers,
            &[Rc::new(s.operators[0].endpoint_operator().unwrap())],
            &mut state,
            &watts,
            0,
        );
        let increase = trace.temperature_c[0] - 20.;
        assert!(increase > UPPER_TEMPERATURE_EPS && increase < 1e-8);
        assert!(exceeds_upper(
            &intent(&n),
            0,
            &trace.temperature_c,
            &ReferencePage {
                literal: vec![20.],
                mandatory: vec![20.],
                literal_shortfall: vec![0.],
                literal_feasible: true
            }
        ));
    }

    #[test]
    fn immutable_matrices_and_plan_traces_do_not_reenter_the_checkpoint() {
        let n = network(4, 32);
        let guidance = (0..4)
            .map(|i| scenario(&n, 20. + i as f64 * 0.02, 1.))
            .collect();
        let (catalog, pages) = prepare(&n, guidance);
        let immutable_bytes = serde_json::to_vec(&pages).unwrap().len();
        let result = run_pages(&n, catalog, pages, 3, None);
        assert!(
            result.largest_work < 128 * 1024,
            "mutable checkpoint grew to{}bytes",
            result.largest_work
        );
        assert!(result.largest_work * 2 < immutable_bytes);
        let checkpoint = serde_json::to_value(&result.work).unwrap();
        assert!(checkpoint.get("operators").is_none());
        assert!(checkpoint.get("scenarios").is_none());
        assert!(checkpoint.get("paths").is_none());
    }

    #[test]
    fn a_single_accepted_batch_can_change_a_whole_heating_run() {
        let mut n = network(1, 32);
        n.nodes[0].start_c = 18.;
        n.nodes[0].outdoor_per_h = 1.;
        n.nodes[0].forcing_c_per_h.fill(18.);
        let result = run(&n, 3);
        let changed = result.candidates[0].plans[0]
            .relays_on
            .iter()
            .filter(|r| r[0])
            .count();
        assert!(changed > 8);
        assert!(result.witness.accepted_improvements > 0);
    }

    #[test]
    fn a_failed_later_batch_does_not_discard_a_complete_improvement() {
        let n = paired_network();
        let result = run(&n, 1);
        assert!(result.witness.accepted_improvements > 0);
        assert!(result.witness.rejected_nominal_upper > 0);
        assert!(!result.candidates[0].plans[0].relays_on[0][0]);
        assert!(result.candidates[0].plans[1].relays_on[0][0]);
    }
    #[test]
    fn cold_warm_disabled_and_evicted_caches_preserve_complete_search_and_cursor() {
        let mut n = network(2, 6);
        for q in &mut n.rooms[0].input.quarters {
            q.required_c = 20.6;
        }
        let paths = vec![
            scenario(&n, 20., 1.),
            scenario(&n, 20.1, 1.),
            scenario(&n, 19.9, 1.),
            scenario(&n, 20.05, 1.),
        ];
        let (catalog, pages) = prepare(&n, paths);
        let baseline = run_pages_cache(
            &n,
            catalog.clone(),
            pages.clone(),
            3,
            None,
            Some((0, 0, false)),
        );
        for cache in [
            (16 * 1024 * 1024, 1024 * 1024, false),
            (16 * 1024 * 1024, 1024 * 1024, true),
            (512, 512, false),
        ] {
            let result = run_pages_cache(&n, catalog.clone(), pages.clone(), 7, None, Some(cache));
            assert_eq!(
                serde_json::to_value(&result.work).unwrap(),
                serde_json::to_value(&baseline.work).unwrap()
            );
            assert_eq!(
                serde_json::to_value(&result.candidates).unwrap(),
                serde_json::to_value(&baseline.candidates).unwrap()
            );
            assert_eq!(
                serde_json::to_value(&result.witness).unwrap(),
                serde_json::to_value(&baseline.witness).unwrap()
            );
            assert_eq!(result.pages, baseline.pages);
        }
    }
    fn seeded_network() -> Input {
        let mut n = network(3, 1);
        n.nodes[0].incoming = vec![Edge {
            node: 1,
            rates: vec![vec![4.]],
        }];
        n.nodes[1].incoming = vec![Edge {
            node: 0,
            rates: vec![vec![4.]],
        }];
        n.rooms[0].input.quarters[0].required_c = 20.25;
        n.rooms[0].input.quarters[0].maximum_c = 20.4;
        n.rooms[1].input.quarters[0].required_c = 20.6;
        n.rooms[2].input.quarters[0].required_c = 20.8;
        n.literal.as_mut().unwrap()[0].relays_on[0][0] = true;
        let mut seed = n.literal.as_ref().unwrap().clone();
        for p in &mut seed {
            p.relays_on[0][0] = true;
        }
        n.accepted = Some(seed);
        n
    }
    #[test]
    fn full_scalar_seed_repairs_hot_room_without_throwing_away_other_heating() {
        let n = seeded_network();
        let result = run(&n, 2);
        let best = &result.candidates[0];
        assert!(!best.plans[0].relays_on[0][0]);
        assert!(best.plans[1].relays_on[0][0]);
        assert!(best.plans[2].relays_on[0][0]);
        for (room, required) in [(0, 20.25), (1, 20.6), (2, 20.8)] {
            assert!(best.temperature_c[room][0] >= required);
        }
        assert!(result.witness.accepted_improvements > 0);
        assert!(result.witness.rejected_nominal_upper > 0);
        assert!(result.work.ladder.iter().any(|p| p.id > EDIT_ALLOWANCE));
        // Every frozen ladder item is a complete feasible whole program; the
        // infeasible all-ON seed never becomes a candidate.
        for candidate in &result.candidates {
            assert!(!(candidate.plans[0].relays_on[0][0] && candidate.plans[1].relays_on[0][0]));
        }
    }
    #[test]
    fn coupled_relocation_keeps_a_whole_seed_instead_of_unioning_literal_heat() {
        // Independently synthetic: one hot room heats a cold neighbour, while
        // eleven independent rooms need short runs. A feasible relocation is
        // supplied as a witness to derive the requested comfort bands.
        let mut n = network(13, 8);
        for (i, node) in n.nodes.iter_mut().enumerate() {
            node.start_c = if i == 0 {
                23.5
            } else if i == 1 {
                18.
            } else {
                19.5
            };
            node.outdoor_per_h = 0.04;
            node.forcing_c_per_h.fill(0.2);
            node.gain_c_per_wh.fill(0.002);
        }
        for (node, peer) in [(0, 1), (1, 0)] {
            n.nodes[node].incoming = vec![Edge {
                node: peer,
                rates: vec![vec![0.35; 15]; 8],
            }];
        }
        let mut witness = n.literal.as_ref().unwrap().clone();
        for (r, plan) in witness.iter_mut().enumerate().skip(1) {
            for (slot, row) in plan.relays_on.iter_mut().enumerate() {
                row[0] = slot < 2 + r % 2;
            }
        }
        for (r, plan) in n.literal.as_mut().unwrap().iter_mut().enumerate() {
            for (slot, row) in plan.relays_on.iter_mut().enumerate() {
                row[0] = r == 0 || r > 1 && slot == 7;
            }
        }
        let mut seed = witness.clone();
        seed[0] = n.literal.as_ref().unwrap()[0].clone();
        n.accepted = Some(seed);
        let path = scenario(&n, 23.5, 1.);
        let headers = vec![ScenarioHeader {
            initial_state: path.initial_state.clone(),
            weight: 1.,
            operator_prefix: "synthetic".into(),
        }];
        let input = intent(&n);
        let mut known = literal_program(&input);
        known.relays_on = witness.iter().map(|p| p.relays_on.clone()).collect();
        let mut state = path.initial_state.clone();
        for slot in 0..8 {
            let watts = program_watts(&input, &known, slot);
            let (trace, _, _) = advance_program(
                &input,
                &headers,
                &[Rc::new(path.operators[slot].endpoint_operator().unwrap())],
                &mut state,
                &watts,
                slot,
            );
            for room in &mut n.rooms {
                room.input.quarters[slot].required_c = trace.temperature_c[room.node] - 0.06;
                room.input.quarters[slot].maximum_c = trace.temperature_c[room.node] + 0.08;
            }
        }
        let result = run(&n, 3);
        assert!(
            result.witness.remaining_cold_degree_hours < EPS,
            "a valid whole-program exchange must not lose to manufactured literal heat: {}",
            result.witness.remaining_cold_degree_hours
        );
        assert!(result.candidates[0].plans[0]
            .relays_on
            .iter()
            .all(|q| !q[0]));
        for plan in &result.candidates[0].plans[1..] {
            assert!(plan.shortfall_c.iter().all(|shortfall| *shortfall < EPS));
        }
        assert!(result.witness.attempted <= EDIT_ALLOWANCE);
    }
    #[test]
    fn seed_repair_preserves_held_bits_and_house_power_without_retuning_watts() {
        let mut n = seeded_network();
        n.headroom_w[0] = 2000.;
        let result = run(&n, 3);
        assert!(
            (result.candidates[0]
                .plans
                .iter()
                .map(|p| p.power_w[0])
                .sum::<f64>()
                - 2000.)
                .abs()
                < EPS
        );
        n.rooms[0].input.quarters[0].fixed_relays[0] = Some(true);
        let held = run(&n, 1);
        for candidate in held.candidates {
            assert!(candidate.plans[0].relays_on[0][0]);
            assert!(candidate.plans.iter().map(|p| p.power_w[0]).sum::<f64>() <= 2000. + EPS);
        }
    }
    #[test]
    fn seed_repair_has_the_same_frozen_programs_when_cold_warm_or_repartitioned() {
        let n = seeded_network();
        let paths = vec![scenario(&n, 20., 1.), scenario(&n, 20.1, 1.)];
        let (catalog, pages) = prepare(&n, paths);
        let cold = run_pages_cache(
            &n,
            catalog.clone(),
            pages.clone(),
            1,
            None,
            Some((0, 0, false)),
        );
        let warm = run_pages_cache(
            &n,
            catalog,
            pages,
            usize::MAX,
            Some(0),
            Some((16 * 1024 * 1024, 1024 * 1024, false)),
        );
        assert_eq!(
            serde_json::to_value(&cold.work).unwrap(),
            serde_json::to_value(&warm.work).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&cold.candidates).unwrap(),
            serde_json::to_value(&warm.candidates).unwrap()
        );
        assert_eq!(cold.pages, warm.pages);
    }
    #[test]
    fn room_policy_guidance_cannot_buy_an_earlier_room_loss_or_a_new_miss() {
        let mut literal = PolicySummary::new(2);
        literal.room_cold_degree_hours = vec![1., 1.];
        literal.prefix_cost = vec![1., 2.];
        let mut candidate = literal.clone();
        candidate.room_cold_degree_hours = vec![0., 1.1];
        assert!(!policy_admissible(&candidate, &literal, true));
        candidate.room_cold_degree_hours = vec![0.5, 0.5];
        candidate.new_miss = true;
        assert!(!policy_admissible(&candidate, &literal, true));
        candidate.new_miss = false;
        candidate.room_cold_degree_hours = vec![1., 0.];
        candidate.prefix_cost = vec![1.1, 1.8];
        assert!(
            !policy_admissible(&candidate, &literal, true),
            "later recovery cannot pay for an earlier prefix"
        );
        candidate.room_cold_degree_hours = vec![0.9, 0.];
        candidate.prefix_cost = vec![1.1, 2.1];
        assert!(policy_admissible(&candidate, &literal, true));
        candidate.room_cold_degree_hours = vec![1., 1.];
        candidate.prefix_cost = vec![0.9, 1.9];
        assert!(policy_admissible(&candidate, &literal, true));
    }
    #[test]
    fn scalar_seed_keeps_every_literal_on_bit_before_coupled_repair() {
        let mut n = network(2, 1);
        n.rooms[0].input.quarters[0].required_c = 21.5;
        n.rooms[1].input.quarters[0].required_c = 20.6;
        n.literal.as_mut().unwrap()[1].relays_on[0][0] = true;
        let mut scalar = n.literal.as_ref().unwrap().clone();
        scalar[0].relays_on[0][0] = true;
        scalar[1].relays_on[0][0] = false;
        n.accepted = Some(scalar);
        let result = run(&n, 2);
        assert!(result.candidates[0].plans[0].relays_on[0][0]);
        for candidate in &result.candidates {
            assert!(
                candidate.plans[1].relays_on[0][0],
                "a colder room cannot finance another room's recovery"
            );
        }
        for program in &result.work.ladder {
            assert!(policy_admissible(
                &program.policy,
                &result.work.literal_policy,
                true
            ));
        }
    }
    #[test]
    fn an_unexecutable_literal_neither_funds_overheating_nor_blocks_valid_recovery() {
        let mut n = network(2, 1);
        n.headroom_w[0] = 1000.;
        n.rooms[0].input.quarters[0].required_c = 20.5;
        n.rooms[0].input.quarters[0].maximum_c = 20.2;
        n.rooms[1].input.quarters[0].required_c = 21.5;
        for p in n.literal.as_mut().unwrap() {
            p.relays_on[0][0] = true;
        }
        n.accepted = n.literal.clone();
        let result = run(&n, 2);
        assert!(!result.work.literal_feasible);
        let best = &result.candidates[0];
        assert!(!best.plans[0].relays_on[0][0]);
        assert!(best.plans[1].relays_on[0][0]);
        assert!(best.temperature_c[0][0] <= 20.2 + UPPER_TEMPERATURE_EPS);
        assert!(best.plans.iter().map(|p| p.power_w[0]).sum::<f64>() <= 1000. + EPS);
        // This valid recovery creates a miss relative to a physically impossible
        // all-ON comparison; that comparison cannot veto executable commands.
        assert!(result.work.incumbent.policy.new_miss);
    }
    #[test]
    fn literal_restoration_is_a_coordinated_patch_not_a_reset_of_other_rooms() {
        let mut n = network(2, 1);
        n.nodes[0].incoming = vec![Edge {
            node: 1,
            rates: vec![vec![4.]],
        }];
        n.nodes[1].incoming = vec![Edge {
            node: 0,
            rates: vec![vec![4.]],
        }];
        n.rooms[0].input.quarters[0].relay_w = vec![1000., 1000.];
        n.rooms[0].input.quarters[0].fixed_relays = vec![None, None];
        n.rooms[0].input.quarters[0].maximum_w = 2000.;
        n.rooms[0].input.quarters[0].maximum_c = 21.2;
        for r in &mut n.rooms {
            r.input.quarters[0].required_c = 21.;
        }
        n.literal.as_mut().unwrap()[0].relays_on[0] = vec![true, false];
        n.literal.as_mut().unwrap()[1].relays_on[0][0] = true;
        let input = intent(&n);
        let literal = literal_program(&input);
        let mut current = literal.clone();
        current.relays_on[0][0][1] = true;
        current.relays_on[1][0][0] = false;
        let original = Edit {
            bits: vec![Bit {
                room: 0,
                slot: 0,
                relay: 1,
            }],
            prediction: 0.,
        };
        let coordinated = restore_literal_bits(&input, &current, &original, Some(0));
        assert!(coordinated.bits.iter().any(|b| b.room == 1));
        let base = program_watts(&input, &current, 0);
        let watts = edited_watts(&input, &current, &base, &coordinated, 0);
        assert_eq!(watts, program_watts(&input, &literal, 0));
        let s = scenario(&n, 20., 1.);
        let headers = vec![ScenarioHeader {
            initial_state: s.initial_state.clone(),
            weight: 1.,
            operator_prefix: "synthetic".into(),
        }];
        let operators = vec![Rc::new(s.operators[0].endpoint_operator().unwrap())];
        let mut state = s.initial_state;
        let (trace, _, _) = advance_program(&input, &headers, &operators, &mut state, &watts, 0);
        assert!(trace.shortfall.iter().all(|d| *d < EPS));
        assert!(!exceeds_upper(
            &input,
            0,
            &trace.temperature_c,
            &ReferencePage {
                literal: trace.temperature_c.clone(),
                mandatory: vec![20.; 2],
                literal_shortfall: trace.shortfall.clone(),
                literal_feasible: true
            }
        ));
    }
    #[test]
    fn frozen_ladder_contains_one_and_two_hardware_quanta_at_an_active_upper() {
        let mut n = network(1, 6);
        n.nodes[0].start_c = 18.;
        for (slot, q) in n.rooms[0].input.quarters.iter_mut().enumerate() {
            q.required_c = if slot < 3 { 18. } else { 22. };
            q.maximum_c = 22.;
        }
        n.literal.as_mut().unwrap()[0].relays_on = vec![
            vec![false],
            vec![false],
            vec![false],
            vec![false],
            vec![true],
            vec![true],
        ];
        let result = run(&n, 2);
        assert_eq!(result.candidates.len(), 3);
        let count = |p: &HydratedCandidate| p.plans[0].relays_on.iter().filter(|q| q[0]).count();
        let best = count(&result.candidates[0]);
        assert_eq!(count(&result.candidates[1]) + 1, best);
        assert_eq!(count(&result.candidates[2]) + 2, best);
        let best_endpoint = result.candidates[0].temperature_c[0][3];
        assert!(result.candidates[1].temperature_c[0][3] < best_endpoint);
        assert!(
            result.candidates[2].temperature_c[0][3] < result.candidates[1].temperature_c[0][3]
        );
        for program in &result.work.ladder {
            assert!(policy_admissible(
                &program.policy,
                &result.work.literal_policy,
                true
            ));
            assert!(program.objective <= result.work.reference_objective + EPS);
        }
        assert!(result.witness.attempted <= EDIT_ALLOWANCE);
    }
    fn blocked_components() -> Input {
        // Two connected rooms need a simultaneous heater relocation. Nine
        // disconnected warm rooms and an essential satisfied room keep that
        // necessary removal outside the global top-eight pair proposals.
        let mut n = network(13, 1);
        n.nodes[0].incoming = vec![Edge {
            node: 1,
            rates: vec![vec![4.]],
        }];
        n.nodes[1].incoming = vec![Edge {
            node: 0,
            rates: vec![vec![4.]],
        }];
        n.rooms[0].input.quarters[0].required_c = 20.25;
        n.rooms[0].input.quarters[0].maximum_c = 20.4;
        n.rooms[1].input.quarters[0].required_c = 20.6;
        n.literal.as_mut().unwrap()[0].relays_on[0][0] = true;
        for room in 2..=10 {
            n.rooms[room].input.quarters[0].required_c = 18.;
            n.rooms[room].input.quarters[0].maximum_c = 20.;
            n.literal.as_mut().unwrap()[room].relays_on[0][0] = true;
        }
        n.rooms[11].input.quarters[0].required_c = 20.99;
        n.literal.as_mut().unwrap()[11].relays_on[0][0] = true;
        // A second cold component must retain the independent improvement that
        // the first ordinary batch finds before repairing the connected pair.
        n.rooms[12].input.quarters[0].required_c = 20.6;
        n
    }
    #[test]
    fn blocked_heating_gets_coupled_relief_and_keeps_the_latest_other_component() {
        let n = blocked_components();
        let result = run(&n, 1);
        let best = &result.candidates[0];
        assert!(
            result
                .blocked_origins
                .iter()
                .any(|origin| origin.room == 1 && origin.relays_on[12][0][0]),
            "repair must start from the latest retained independent improvement"
        );
        assert!(!best.plans[0].relays_on[0][0]);
        assert!(best.plans[1].relays_on[0][0]);
        assert!(best.plans[12].relays_on[0][0]);
        assert!(best.plans[11].relays_on[0][0]);
        assert!(best.temperature_c[0][0] >= 20.25);
        assert!(best.temperature_c[1][0] >= 20.6);
        assert!(best.temperature_c[12][0] >= 20.6);
        assert!(best.temperature_c[11][0] >= 20.99);
        let reference: ReferencePage = serde_json::from_value(
            result
                .pages
                .values()
                .find(|v| v.get("literal_feasible").is_some())
                .unwrap()
                .clone(),
        )
        .unwrap();
        for (room, input) in n.rooms.iter().enumerate() {
            let upper = input.input.quarters[0]
                .maximum_c
                .max(reference.literal[input.node])
                .max(reference.mandatory[input.node]);
            assert!(best.temperature_c[room][0] <= upper + UPPER_TEMPERATURE_EPS);
        }
        assert!(policy_admissible(
            &result.work.incumbent.policy,
            &result.work.literal_policy,
            true
        ));
        assert!(result.witness.attempted <= EDIT_ALLOWANCE);
        assert!(result.candidates.len() > 1,
            "independently useful complete improvements remain available for certification even when no optional pulse can be removed");
    }
    #[test]
    fn blocked_repair_continuation_is_identical_across_cold_warm_and_clock_slices() {
        let n = blocked_components();
        let (catalog, pages) = prepare(&n, vec![scenario(&n, 20., 1.), scenario(&n, 20.05, 1.)]);
        let cold = run_pages_cache(
            &n,
            catalog.clone(),
            pages.clone(),
            1,
            None,
            Some((0, 0, false)),
        );
        let warm = run_pages_cache(
            &n,
            catalog,
            pages,
            usize::MAX,
            Some(0),
            Some((16 * 1024 * 1024, 1024 * 1024, false)),
        );
        assert_eq!(
            serde_json::to_value(&cold.work).unwrap(),
            serde_json::to_value(&warm.work).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&cold.candidates).unwrap(),
            serde_json::to_value(&warm.candidates).unwrap()
        );
        assert_eq!(cold.pages, warm.pages);
    }
    fn first_ordinary_round(
        n: &Input,
    ) -> (SearchIntent, SearchCatalog, Vec<ScenarioHeader>, SearchWork) {
        let (catalog, mut pages) = prepare(n, vec![scenario(n, 20.02, 1.)]);
        let input = intent(n);
        let scenarios = normalize_catalog(&input, &catalog).unwrap();
        let mut work = None;
        loop {
            let supplied: Vec<_> = pages
                .iter()
                .map(|(key, value)| SearchPage {
                    key: key.clone(),
                    value: value.clone(),
                })
                .collect();
            let result = advance(&input, &catalog, work, &supplied, 1, None).unwrap();
            for page in &result.put_pages {
                pages.insert(page.key.clone(), page.value.clone());
            }
            assert!(!result.complete);
            if matches!(result.work.phase, Phase::Rank) {
                return (input, catalog, scenarios, result.work);
            }
            work =
                Some(serde_json::from_slice(&serde_json::to_vec(&result.work).unwrap()).unwrap());
        }
    }
    #[test]
    fn protected_intent_survives_every_proposal_and_held_relays_are_never_commanded() {
        let mut n = network(2, 2);
        n.rooms[1].input.quarters[1].fixed_relays[0] = Some(false);
        let input = intent(&n);
        let incumbent = literal_program(&input);
        let wanted = Bit {
            room: 0,
            slot: 0,
            relay: 0,
        };
        let other = Bit {
            room: 1,
            slot: 0,
            relay: 0,
        };
        let pinned = Bit {
            room: 1,
            slot: 1,
            relay: 0,
        };
        let probe = ProbeIntent {
            id: 0,
            origin: IntentOrigin::Insertion { room: 0 },
            on: vec![wanted.clone()],
            off: vec![],
            protected: true,
            removed: vec![],
            witness: None,
            base_program: None,
            visit: false,
            outstanding: 0,
            succeeded: false,
            failure: None,
        };
        let proposal = new_proposal(
            &input,
            &probe,
            1,
            vec![pinned.clone()],
            vec![wanted.clone(), other.clone()],
            0.,
        )
        .unwrap();
        assert_eq!(proposal.off, vec![other.clone()]);
        assert!(proposal.on.is_empty(), "a held relay is never commanded");
        let relays = intent_program(&input, &incumbent, &probe, &proposal.on, &proposal.off);
        assert!(relays[0][0][0], "protected intended ON is never erased");
        assert!(!relays[1][1][0], "a held relay keeps its held command");
        let mut lineage = probe.clone();
        lineage.removed = vec![other.clone()];
        assert!(
            new_proposal(&input, &lineage, 2, vec![], vec![], 0.).is_none(),
            "compensating removals only grow"
        );
        let mut seed = probe.clone();
        seed.origin = IntentOrigin::Seed;
        seed.protected = false;
        let warm = new_proposal(&input, &seed, 3, vec![], vec![wanted.clone()], 0.).unwrap();
        assert!(
            !intent_program(&input, &incumbent, &seed, &warm.on, &warm.off)[0][0][0],
            "an unprotected warm lineage may remove its own bits"
        );
    }
    #[test]
    fn duplicate_no_op_and_known_failed_lanes_are_retired_before_any_grant() {
        let n = paired_network();
        let (input, catalog, scenarios, work) = first_ordinary_round(&n);
        let offsets = bit_offsets(&input);
        let base = command_key(&input, &work.incumbent.relays_on);
        let mut fresh = work.clone();
        let mut sink = Pages::new(&[], &catalog.identity);
        compose_round(&input, &scenarios, &mut fresh, &mut sink, true).unwrap();
        assert!(matches!(fresh.phase, Phase::Trial));
        let lanes: Vec<LanePage> = sink
            .writes
            .iter()
            .map(|p| serde_json::from_value(p.value.clone()).unwrap())
            .collect();
        let mut keys = BTreeSet::new();
        for page in &lanes {
            for edit in &page.edits {
                let key = toggled_key(&base, &edit.bits, &offsets);
                assert_ne!(key, base, "a no-op lane is never composed");
                assert!(keys.insert(key), "a complete programme is composed once");
            }
        }
        assert!(!keys.is_empty());
        let mut known = work.clone();
        for key in keys {
            memo_put(&mut known.memo, key, None);
        }
        let attempted = known.witness.attempted;
        let mut sink = Pages::new(&[], &catalog.identity);
        compose_round(&input, &scenarios, &mut known, &mut sink, true).unwrap();
        assert!(
            sink.writes.is_empty(),
            "known failures are retired before composition"
        );
        assert_eq!(known.witness.attempted, attempted);
        assert!(!matches!(known.phase, Phase::Trial));
    }
    #[test]
    fn compressed_command_memo_preserves_every_distinct_programme_exactly() {
        let keys: Vec<Vec<u32>> = (0..1024)
            .map(|mask| (0..10).filter(|bit| mask & (1 << bit) != 0).collect())
            .collect();
        let mut memo = vec![];
        for (value, key) in keys.iter().enumerate() {
            memo_put(&mut memo, key.clone(), Some(value as f64));
        }
        let restored: Vec<MemoEntry> =
            serde_json::from_slice(&serde_json::to_vec(&memo).unwrap()).unwrap();
        assert_eq!(
            restored.len(),
            1024,
            "no distinct command programmes collide"
        );
        for (value, key) in keys.iter().enumerate() {
            assert_eq!(memo_find(&restored, key), Some(Some(value as f64)));
        }
        assert_eq!(
            command_runs(&(0..4096).collect::<Vec<_>>()),
            vec![[0, 4095]]
        );
        assert_eq!(
            command_runs(&[0, u32::MAX - 1, u32::MAX]),
            vec![[0, 0], [u32::MAX - 1, u32::MAX]]
        );
    }
    #[test]
    fn sparse_intent_deltas_equal_full_programmes_for_every_small_incumbent() {
        let mut n = network(2, 4);
        n.literal.as_mut().unwrap()[0].relays_on[2][0] = true;
        n.rooms[1].input.quarters[3].fixed_relays[0] = Some(false);
        let input = intent(&n);
        let bit = |room, slot| Bit {
            room,
            slot,
            relay: 0,
        };
        for mask in 0..256 {
            let mut incumbent = literal_program(&input);
            for room in 0..2 {
                for slot in 0..4 {
                    incumbent.relays_on[room][slot][0] = mask & (1 << (room * 4 + slot)) != 0;
                }
            }
            incumbent.relays_on[1][3][0] = false;
            for origin in [IntentOrigin::Seed, IntentOrigin::Insertion { room: 0 }] {
                let intent = ProbeIntent {
                    id: 0,
                    protected: matches!(origin, IntentOrigin::Insertion { .. }),
                    origin,
                    on: vec![bit(0, 1), bit(0, 2)],
                    off: vec![bit(0, 3)],
                    removed: vec![],
                    witness: None,
                    base_program: None,
                    visit: false,
                    outstanding: 0,
                    succeeded: false,
                    failure: None,
                };
                let on = vec![bit(1, 1)];
                let off = vec![bit(0, 1), bit(1, 0), bit(1, 3)];
                let expected = intent_program(&input, &incumbent, &intent, &on, &off);
                let mut actual = incumbent.relays_on.clone();
                if let Some(edit) = intent_edit(&input, &incumbent, &intent, &on, &off, -1.) {
                    for bit in edit.bits {
                        actual[bit.room][bit.slot][bit.relay] ^= true;
                    }
                }
                assert_eq!(actual, expected, "mask {mask}");
            }
        }
    }
    #[test]
    fn an_impossible_first_quarter_insertion_retires_without_null_lanes_or_replacing_retained() {
        let mut n = network(1, 4);
        n.rooms[0].input.quarters[0].required_c = 20.5;
        for q in &mut n.rooms[0].input.quarters {
            q.maximum_c = 20.2;
        }
        let result = run(&n, 1);
        assert_eq!(result.work.incumbent.id, 0);
        assert_eq!(result.witness.accepted_improvements, 0);
        assert!(result.witness.rejected_nominal_upper > 0);
        assert_eq!(result.candidates.len(), 1);
        assert!(result.candidates[0].plans[0]
            .relays_on
            .iter()
            .all(|q| !q[0]));
        assert!(result.witness.attempted < EDIT_ALLOWANCE / 4);
        for (key, value) in &result.pages {
            if key.contains("/edits/") {
                let page: LanePage = serde_json::from_value(value.clone()).unwrap();
                assert!(page.edits.iter().all(|e| !e.bits.is_empty()));
            }
        }
    }
    #[test]
    fn upper_blocked_relief_shares_regular_batches_with_ordinary_candidates() {
        let n = blocked_components();
        let result = run(&n, usize::MAX);
        let mixed = result
            .pages
            .iter()
            .filter(|(key, _)| key.contains("/edits/"))
            .any(|(_, value)| {
                let page: LanePage = serde_json::from_value(value.clone()).unwrap();
                page.proposals.iter().any(Option::is_some)
                    && page.proposals.iter().any(Option::is_none)
            });
        assert!(
            mixed,
            "queued compensations join ordinary lanes instead of pausing them"
        );
        let best = &result.candidates[0];
        assert!(!best.plans[0].relays_on[0][0]);
        assert!(best.plans[1].relays_on[0][0] && best.plans[12].relays_on[0][0]);
        assert!(result.work.agenda.is_empty() && result.work.proposals.is_empty());
        assert!(result.witness.attempted <= EDIT_ALLOWANCE);
    }
    #[test]
    fn deserialized_work_cannot_remove_protected_intent_or_invent_proposals() {
        let n = paired_network();
        let (input, catalog, _, work) = first_ordinary_round(&n);
        let bit = Bit {
            room: 1,
            slot: 0,
            relay: 0,
        };
        let mut tampered = work.clone();
        tampered.agenda.push(ProbeIntent {
            id: tampered.next_id,
            origin: IntentOrigin::Insertion { room: 1 },
            on: vec![bit.clone()],
            off: vec![],
            protected: true,
            removed: vec![bit],
            witness: None,
            base_program: None,
            visit: true,
            outstanding: 0,
            succeeded: false,
            failure: None,
        });
        tampered.next_id += 1;
        let mut invented = work.clone();
        invented.proposals.push(Proposal {
            id: invented.next_id,
            intent: 7,
            on: vec![],
            off: vec![],
            prediction: 0.,
        });
        invented.next_id += 1;
        for checkpoint in [tampered, invented] {
            let checkpoint =
                serde_json::from_slice(&serde_json::to_vec(&checkpoint).unwrap()).unwrap();
            let issue = advance(&input, &catalog, Some(checkpoint), &[], 1, None)
                .err()
                .unwrap();
            assert!(issue.contains("Invalid room search checkpoint"));
        }
        assert!(advance(&input, &catalog, Some(work), &[], 1, None).is_ok());
    }
}
