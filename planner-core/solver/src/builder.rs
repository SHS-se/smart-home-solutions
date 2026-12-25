use crate::charging_blocks::BatteryHeadroom;
use crate::opportunity::Opportunity;
use crate::physics::{self, State};
use crate::policy::{self, Index};
use crate::*;

#[derive(Clone)]
struct Label {
    state: State,
    parent: usize,
    points: f64,
    cash: f64,
    wear: f64,
    continuity: f64,
    rank: (f64, f64),
}
#[derive(Clone)]
struct Node {
    parent: usize,
    command: Command,
}
#[derive(Clone)]
struct Candidate {
    commands: Vec<Command>,
    quarters: Vec<Quarter>,
    account: Account,
}
impl Candidate {
    fn better(&self, than: &Candidate) -> bool {
        self.account.score_sek > than.account.score_sek + policy::MIN_GAIN_SEK
    }
}

fn command(
    p: &Problem,
    pool_on: bool,
    ev_amps: u32,
    battery: Operation,
    charge: f64,
    discharge: f64,
) -> Command {
    Command {
        pool_on,
        ev_amps,
        battery,
        charge_limit_w: p.battery.as_ref().map_or(0.0, |_| charge),
        discharge_limit_w: p.battery.as_ref().map_or(0.0, |_| discharge),
    }
}
fn ev_levels(p: &Problem, index: &Index, i: usize, label: &Label, household_w: f64) -> Vec<u32> {
    let s = &p.slots[i];
    let h = physics::projected_hours(s);
    let f = &index.future[i];
    let hold = commitments::hold(p, i);
    let held = hold.impose(command(p, false, 0, Operation::Idle, 0.0, 0.0));
    let mut levels = vec![0];
    if let Some((car, charger)) = p.car.as_ref().zip(p.charger.as_ref()) {
        let room = (p.car_policy.as_ref().unwrap().limit_kwh - label.state.ev).max(0.0) * 1000.0
            / h
            / car.charge_efficiency;
        let need = (f.ev_goal - label.state.ev).max(0.0) * 1000.0 / h / car.charge_efficiency;
        if s.ev_available && need > 0.0 && room > 0.0 {
            // Offer the native current that shares this pool decision with the
            // house. Keep max as well: the battery may supply eligible loads.
            levels.push(charger.fitting_amps(room.min((p.limits.import_w - household_w).max(0.0))));
            let min = charger.min_current_a;
            levels.push(min);
            let target = charger.fitting_amps(need).max(min);
            let target = if charger.watts(target).unwrap() < need {
                target
                    .saturating_add(charger.current_step_a)
                    .min(charger.max_current_a)
            } else {
                target
            };
            if charger.watts(target).unwrap() <= room {
                levels.push(target);
            }
            let max = charger.fitting_amps(room);
            if max > 0 {
                levels.push(max);
            }
        }
    }
    if hold.has(commitments::Owner::Ev) {
        levels = vec![held.ev_amps];
    } else if commitments::unavailable(p, i, commitments::Owner::Ev) {
        levels = vec![0];
    } else if let Some(limit) = s.ev_current_ceiling_a {
        if let Some(charger) = &p.charger {
            let ceiling = charger.fitting_amps(
                f64::from(limit.min(charger.max_current_a))
                    * charger.voltage_v
                    * f64::from(charger.phase_count),
            );
            for amps in &mut levels {
                *amps = (*amps).min(ceiling);
            }
        }
    }
    levels.sort_unstable();
    levels.dedup();
    levels
}
fn actions(
    p: &Problem,
    index: &Index,
    i: usize,
    label: &Label,
    projector: &mut physics::Projector,
) -> Vec<Command> {
    actions_with_pool(p, index, i, label, |on| {
        projector.pool_transition(i, &label.state, on)
    })
}

fn actions_with_pool(
    p: &Problem,
    index: &Index,
    i: usize,
    label: &Label,
    mut pool_step: impl FnMut(bool) -> Option<shs_planner_models::PoolTransition>,
) -> Vec<Command> {
    if let Some(command) = commitments::hold(p, i).full() {
        return vec![command.clone()];
    }
    let hold = commitments::hold(p, i);
    let held = hold.impose(command(p, false, 0, Operation::Idle, 0.0, 0.0));
    let s = &p.slots[i];
    let h = physics::projected_hours(s);
    let f = &index.future[i];
    // Comfort and future demand propose heating; complete physics and score select it.
    let pool_goal = f.pool_goal;
    let pool_needed = p.pool_store.as_ref().is_some_and(|store| {
        let coast = store.idle_per_hour(pool_goal, s.outdoor_c).abs()
            * h
            * f.next_cheaper
                .saturating_sub(i)
                .max(1)
                .min(p.slots.len() - i) as f64;
        pool_step(false).unwrap().water_c < pool_goal + coast
            && p.pool_stop_c.is_none_or(|stop| label.state.pool < stop)
    });
    let mut out = Vec::new();
    for on in [false, true] {
        if hold.has(commitments::Owner::Pool) && on != held.pool_on
            || !hold.has(commitments::Owner::Pool) && on && !pool_needed
            || on && commitments::unavailable(p, i, commitments::Owner::Pool)
        {
            continue;
        }
        let pool = pool_step(on);
        let pool_demand = physics::pool_demand(p, s, on, label.state.pool, pool.as_ref());
        let household_w = s.base_w + pool_demand.average_w - s.solar_w;
        let admission_w = s.base_w + pool_demand.reservation_w - s.solar_w
            + p.battery.as_ref().map_or(0.0, |b| b.conversion.idle_loss_w);
        for amps in ev_levels(p, index, i, label, admission_w) {
            let ev_w = p
                .charger
                .as_ref()
                .map_or(0.0, |charger| charger.watts(amps).unwrap());
            let Some(battery) = &p.battery else {
                out.push(command(p, on, amps, Operation::Idle, 0.0, 0.0));
                continue;
            };
            let demand = household_w + ev_w;
            let grid_room = (p.limits.import_w - demand).max(0.0);
            let gross_w = demand + s.solar_w;
            let refill_hours = h * f
                .next_cheaper
                .saturating_sub(i)
                .max(1)
                .min(p.slots.len() - i) as f64;
            let stored = battery.discharge_for_inventory_w(
                (label.state.battery - battery.min_soc * battery.capacity_kwh).max(0.0),
                refill_hours,
            ) * refill_hours
                / 1000.0;
            // Full physical room and grid headroom use the same source-specific model as projection.
            let cap = battery
                .available_charge_w(label.state.battery, h, s.solar_w, gross_w)
                .min(battery.charge_grid_room_w(grid_room, s.solar_w, gross_w));
            // Automatic supply follows eligible measured demand. A forecast-sized
            // cap would suppress later appliance moves and ordinary load changes.
            out.push(command(
                p,
                on,
                amps,
                Operation::SelfConsumption,
                battery.maximum_charge_ac_w(),
                battery.maximum_discharge_ac_w(),
            ));
            out.push(command(
                p,
                on,
                amps,
                Operation::Hold,
                battery.maximum_charge_ac_w(),
                0.0,
            ));
            out.push(command(p, on, amps, Operation::Idle, 0.0, 0.0));
            if cap > 0.0 {
                let needed_stored = battery.discharge_dc_w(
                    (f.refill_demand_kwh - stored).max(0.0) * 1000.0 / refill_hours,
                ) * refill_hours
                    / 1000.0
                    / battery.discharge_efficiency;
                let refill = battery
                    .charge_for_inventory_w(needed_stored, h, s.solar_w, gross_w)
                    .min(cap);
                if refill > 0.0 {
                    out.push(command(p, on, amps, Operation::GridCharge, refill, 0.0));
                }
                out.push(command(p, on, amps, Operation::GridCharge, cap, 0.0));
                // Battery power is continuous: half power is a real alternative
                // where the connection or the price curve does not suit all of it.
                out.push(command(p, on, amps, Operation::GridCharge, cap * 0.5, 0.0));
            }
            if p.limits.battery_export_enabled
                && s.export_price >= p.limits.battery_export_min_price
                && label.state.battery > p.limits.battery_export_reserve_kwh
            {
                out.push(command(
                    p,
                    on,
                    amps,
                    Operation::Export,
                    0.0,
                    battery.maximum_discharge_ac_w(),
                ));
            }
        }
    }
    // Held owner values must participate in the physical candidate, including
    // ON commands that the current-state need heuristic did not propose.
    let hold = commitments::hold(p, i);
    out = out
        .into_iter()
        .map(|c| hold.impose(c))
        .filter(|c| commitments::available_command(p, i, c))
        .fold(Vec::new(), |mut commands, c| {
            if !commands.contains(&c) {
                commands.push(c);
            }
            commands
        });
    // Round-robin the whole pool/current cross product. Truncating halves of
    // the flat list erased high-current EV actions when battery variants grew.
    if out.len() > p.recipe.max_actions {
        let mut groups = std::collections::BTreeMap::<(bool, u32), Vec<Command>>::new();
        for c in out {
            groups.entry((c.pool_on, c.ev_amps)).or_default().push(c);
        }
        out = Vec::new();
        for variant in 0..groups.values().map(Vec::len).max().unwrap_or(0) {
            for group in groups.values() {
                if let Some(c) = group.get(variant) {
                    if out.len() < p.recipe.max_actions {
                        out.push(c.clone());
                    }
                }
            }
        }
    }
    out
}
fn rank(opportunity: &Opportunity, i: usize, l: &Label) -> (f64, f64) {
    // A point is a krona: one number ranks a partial plan, its cost breaking ties.
    let future = opportunity.to_go(i + 1, &l.state);
    let cost = l.cash + l.wear + l.continuity + future.cost;
    (l.points + future.points - cost, cost)
}

fn initial_label(p: &Problem) -> Label {
    Label {
        state: physics::initial(p),
        parent: usize::MAX,
        points: 0.0,
        cash: 0.0,
        wear: 0.0,
        continuity: 0.0,
        rank: (0.0, 0.0),
    }
}

fn construct(
    p: &Problem,
    index: &Index,
    opportunity: &Opportunity,
    work: &mut Work,
) -> Result<Vec<Vec<Command>>, String> {
    let mut projector = physics::Projector::new(p);
    let mut arena = Vec::new();
    let mut labels = vec![initial_label(p)];
    for i in 0..p.slots.len() {
        let arena_base = arena.len();
        let mut expanded = Vec::new();
        let mut committed_issue = None;
        for l in &labels {
            // Prepay generation before the action cap: two pool modes, up to
            // five native currents and seven battery variants per current.
            if !work.spend(work.unit_cost * (2 * 5 * 7)) {
                return Err("work_grant_cannot_complete_construction".into());
            }
            for c in actions(p, index, i, l, &mut projector) {
                if !work.spend(work.unit_cost + 128) {
                    return Err("work_grant_cannot_complete_construction".into());
                }
                work.expansions += 1;
                let mut next = l.clone();
                let q = match projector.step(i, &c, &mut next.state) {
                    Ok(q) => q,
                    Err(issue) if commitments::hold(p, i).any() => {
                        committed_issue = Some(format!("committed_command_infeasible:{i}:{issue}"));
                        continue;
                    }
                    Err(_) => continue,
                };
                // HA requires forced purchases/sales to equal their physical
                // allocations. Check the actual retained trajectory here;
                // opportunity tables explore hypothetical inventory states.
                if commitments::hold(p, i).has(commitments::Owner::Battery)
                    && ((c.battery == Operation::GridCharge
                        && (q.charge_w - c.charge_limit_w).abs() > 0.01
                        && !physics::quantized_allocation(c.charge_limit_w, q.charge_w))
                        || (c.battery == Operation::Export
                            && (q.discharge_w - c.discharge_limit_w).abs() > 0.01
                            && !physics::quantized_allocation(c.discharge_limit_w, q.discharge_w)))
                {
                    committed_issue = Some(format!(
                        "committed_command_infeasible:{i}:native_battery_power_limit"
                    ));
                    continue;
                }
                next.points += policy::guidance_quarter(p, index, i, &q, l.state.pool);
                next.cash += q.cost;
                next.wear += q.wear;
                next.continuity += q.continuity;
                next.rank = rank(opportunity, i, &next);
                let parent = arena.len();
                arena.push(Node {
                    parent: l.parent,
                    command: c,
                });
                next.parent = parent;
                expanded.push(next);
            }
        }
        if expanded.is_empty() {
            return Err(committed_issue.unwrap_or_else(|| "no_complete_native_trajectory".into()));
        }
        if !work.spend(expanded.len() as u64 * (work.unit_cost + expanded.len().ilog2() as u64 * 4))
        {
            return Err("work_grant_cannot_rank".into());
        }
        expanded.sort_by(|a, b| {
            let ra = a.rank;
            let rb = b.rank;
            rb.0.total_cmp(&ra.0).then(ra.1.total_cmp(&rb.1))
        });
        // Prefer distinct joint inventory/startup cells before keeping siblings.
        // Cells are proposal diversity, not state equivalence or dominance: all
        // retained labels keep their exact physics and rule histories.
        let mut cells = std::collections::BTreeSet::new();
        let mut chosen = Vec::new();
        for (j, l) in expanded.iter().enumerate() {
            if cells.insert(opportunity.cell(&l.state)) {
                chosen.push(j);
            }
            if chosen.len() == p.recipe.beam_width {
                break;
            }
        }
        for j in 0..expanded.len() {
            if chosen.len() == p.recipe.beam_width {
                break;
            }
            if !chosen.contains(&j) {
                chosen.push(j);
            }
        }
        if chosen.is_empty() {
            chosen.push(0);
        }
        let retained: Vec<(Label, Node)> = chosen
            .into_iter()
            .map(|j| (expanded[j].clone(), arena[expanded[j].parent].clone()))
            .collect();
        arena.truncate(arena_base);
        labels = retained
            .into_iter()
            .map(|(mut l, node)| {
                l.parent = arena.len();
                arena.push(node);
                l
            })
            .collect();
    }
    let finished = |l: &Label| {
        l.points - (l.cash + l.wear + l.continuity)
            + policy::end_credit(
                p,
                l.state.battery,
                l.state.pool,
                l.state.pool_pending_heat_kwh,
                l.state.ev,
            )
    };
    labels.sort_by(|a, b| finished(b).total_cmp(&finished(a)));
    let mut out = Vec::new();
    let mut profiles = std::collections::BTreeSet::new();
    let mut siblings = Vec::new();
    for l in labels {
        if !work.spend(p.slots.len() as u64 * work.unit_cost) {
            break;
        }
        let mut commands = Vec::with_capacity(p.slots.len());
        let mut at = l.parent;
        while at != usize::MAX {
            commands.push(arena[at].command.clone());
            at = arena[at].parent;
        }
        commands.reverse();
        let mut profile = Vec::new();
        for owner in 0..3 {
            let active = |c: &Command| match owner {
                0 => c.pool_on,
                1 => c.ev_amps > 0,
                _ => c.battery == Operation::GridCharge,
            };
            let mut start = None;
            for i in 0..=commands.len() {
                if i < commands.len() && active(&commands[i]) {
                    if start.is_none() {
                        start = Some(i);
                    }
                } else if let Some(from) = start.take() {
                    profile.push((owner, from, i));
                }
            }
        }
        if profiles.insert(profile) {
            out.push(commands);
        } else {
            siblings.push(commands);
        }
        if out.len() == p.recipe.finalists {
            break;
        }
    }
    for commands in siblings {
        if out.len() == p.recipe.finalists {
            break;
        }
        out.push(commands);
    }
    if out.is_empty() {
        return Err("work_grant_cannot_reconstruct".into());
    }
    Ok(out)
}
enum EvaluationIssue {
    GrantUnavailable,
    Infeasible,
}
/// A candidate's account from one projection of its commands. The economic
/// certificates prove savings that are on the bill already, so they are no
/// part of a score: the audit of every family is a source of proposals
/// (`improve`) and the selected plan's report, not a cost of each candidate.
/// Economic witnesses propose improvements; they never change this account.
struct CandidateScorer<'p> {
    problem: &'p Problem,
    index: &'p Index,
    projector: physics::Projector<'p>,
}
impl<'p> CandidateScorer<'p> {
    fn new(problem: &'p Problem, index: &'p Index) -> Self {
        Self {
            problem,
            index,
            projector: physics::Projector::new(problem),
        }
    }
    fn score(
        &mut self,
        commands: Vec<Command>,
        work: &mut Work,
        reuse: Option<&Candidate>,
    ) -> Result<Candidate, EvaluationIssue> {
        score_projection(
            self.problem,
            self.index,
            commands,
            work,
            reuse,
            |commands, work, prefix| {
                self.projector
                    .project_normalized_metered_prefix(commands, work, prefix)
            },
        )
    }
}
#[cfg(test)]
fn score(
    p: &Problem,
    index: &Index,
    commands: Vec<Command>,
    work: &mut Work,
) -> Result<Candidate, EvaluationIssue> {
    score_prefix(p, index, commands, work, None)
}
#[cfg(test)]
fn score_prefix(
    p: &Problem,
    index: &Index,
    commands: Vec<Command>,
    work: &mut Work,
    reuse: Option<&Candidate>,
) -> Result<Candidate, EvaluationIssue> {
    score_projection(p, index, commands, work, reuse, |commands, work, prefix| {
        physics::project_normalized_metered_prefix(p, commands, work, prefix)
    })
}
/// Reuse only the physically identical command prefix of this same problem.
fn score_projection(
    p: &Problem,
    index: &Index,
    mut commands: Vec<Command>,
    work: &mut Work,
    reuse: Option<&Candidate>,
    project: impl FnOnce(&mut [Command], &mut Work, &[Quarter]) -> Option<Vec<Quarter>>,
) -> Result<Candidate, EvaluationIssue> {
    let n = p.slots.len() as u64;
    // Decline before projecting what could not also be accounted.
    if work.free() < n * work.unit_cost * 4 {
        return Err(EvaluationIssue::GrantUnavailable);
    }
    let prefix = reuse.map_or(&[][..], |base| {
        let count = commands
            .iter()
            .zip(&base.commands)
            .take_while(|(a, b)| {
                a == b
                    && a.charge_limit_w.to_bits() == b.charge_limit_w.to_bits()
                    && a.discharge_limit_w.to_bits() == b.discharge_limit_w.to_bits()
            })
            .count();
        &base.quarters[..count]
    });
    let quarters = project(&mut commands, work, prefix).ok_or(EvaluationIssue::Infeasible)?;
    if !work.spend(n * work.unit_cost) {
        return Err(EvaluationIssue::GrantUnavailable);
    }
    let account = policy::totals(p, &quarters, index);
    Ok(Candidate {
        commands,
        quarters,
        account,
    })
}
/// A proposal made from `base`, carried onto a plan that has since moved on.
/// Each device's change applies where the plan still holds what the proposal
/// started from; a proposal the plan has overtaken anywhere is dropped.
fn carry(base: &[Command], proposal: &[Command], onto: &[Command]) -> Option<Vec<Command>> {
    let battery = |c: &Command| (c.battery, c.charge_limit_w, c.discharge_limit_w);
    let mut out = onto.to_vec();
    for ((b, a), o) in base.iter().zip(proposal).zip(&mut out) {
        if a.pool_on != b.pool_on {
            if o.pool_on != b.pool_on {
                return None;
            }
            o.pool_on = a.pool_on;
        }
        if a.ev_amps != b.ev_amps {
            if o.ev_amps != b.ev_amps {
                return None;
            }
            o.ev_amps = a.ev_amps;
        }
        if battery(a) != battery(b) {
            if battery(o) != battery(b) {
                return None;
            }
            (o.battery, o.charge_limit_w, o.discharge_limit_w) = battery(a);
        }
    }
    Some(out)
}
/// Scores each of `count` proposals made from the incumbent and adopts the
/// best. The other improving proposals are then carried onto the new incumbent
/// in order of their gain and adopted where they still improve it, so one pass
/// takes every independent improvement it found. Returns how many proposals
/// were scored and how many adopted.
fn adopt(
    scorer: &mut CandidateScorer,
    best: &mut Candidate,
    count: usize,
    propose: impl Fn(&[Command], usize) -> Vec<Command>,
    work: &mut Work,
    declined: &mut bool,
) -> (u64, u64) {
    let base = best.commands.clone();
    let mut improving: Vec<(f64, usize)> = Vec::new();
    let mut leader: Option<(usize, Candidate)> = None;
    let mut scored = 0;
    for k in 0..count {
        let commands = propose(&base, k);
        if commands == base {
            continue;
        }
        scored += 1;
        match scorer.score(commands, work, Some(best)) {
            Ok(c) if c.better(best) => {
                improving.push((c.account.score_sek, k));
                if leader
                    .as_ref()
                    .is_none_or(|(_, l)| c.account.score_sek > l.account.score_sek)
                {
                    leader = Some((k, c));
                }
            }
            Ok(_) | Err(EvaluationIssue::Infeasible) => {}
            Err(EvaluationIssue::GrantUnavailable) => {
                *declined = true;
                break;
            }
        }
    }
    let Some((first, leader)) = leader else {
        return (scored, 0);
    };
    *best = leader;
    let mut adopted = 1;
    improving.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    for (_, k) in improving {
        if k == first || *declined {
            continue;
        }
        let Some(commands) = carry(&base, &propose(&base, k), &best.commands) else {
            continue;
        };
        scored += 1;
        match scorer.score(commands, work, Some(best)) {
            Ok(c) if c.better(best) => {
                *best = c;
                adopted += 1;
            }
            Ok(_) | Err(EvaluationIssue::Infeasible) => {}
            Err(EvaluationIssue::GrantUnavailable) => *declined = true,
        }
    }
    (scored, adopted)
}
/// Climbs from the incumbent until no proposal improves it or the grant runs
/// out. Span edits (move_resize.rs) are taken to a local optimum first; the
/// audit of every family then proposes its proven moves of energy in time,
/// and an adopted one sends the climb back to the span edits. Every proposal
/// is scored exactly, so whatever is adopted is an improvement. Returns the
/// incumbent's audit of every family when the climb ended on one.
fn improve(
    scorer: &mut CandidateScorer,
    mut best: Candidate,
    work: &mut Work,
    declined: &mut bool,
) -> (Candidate, Option<WitnessAudit>) {
    let p = scorer.problem;
    let index = scorer.index;
    if p.recipe.repair_trials == 0 {
        return (best, None);
    }
    let mut battery_dirty = true;
    let mut allocation = None;
    loop {
        loop {
            // A whole-horizon battery allocation before appliance edits, then
            // once more when an adopted appliance schedule changes its draw.
            if battery_dirty {
                if let Some(next) =
                    battery_schedule::allocate(p, index, &best.commands, &best.quarters, work)
                {
                    match scorer.score(next.commands.clone(), work, None) {
                        Ok(c) if c.better(&best) => best = c,
                        Ok(_) | Err(EvaluationIssue::Infeasible) => {}
                        Err(EvaluationIssue::GrantUnavailable) => {
                            *declined = true;
                            break;
                        }
                    }
                    allocation = Some(next);
                }
            }
            if *declined {
                break;
            }
            let appliance_before: Vec<_> = best
                .commands
                .iter()
                .map(|c| (c.pool_on, c.ev_amps))
                .collect();
            let epoch = best.commands.clone();
            let Some(edits) = move_resize::proposals(
                p,
                &best.commands,
                &best.quarters,
                p.recipe.repair_trials.saturating_mul(32),
                work,
            ) else {
                *declined = true;
                break;
            };
            work.move_resize_passes += 1;
            // These complete appliance moves compete with their battery response,
            // including moves infeasible under the inherited battery commands.
            let mut joint_adopted = 0;
            if let Some(response) = &allocation {
                for edit in &edits.coordinated {
                    let Some(commands) = carry(&epoch, &edit.apply(&epoch), &best.commands) else {
                        continue;
                    };
                    let commands = match response.respond(p, index, &commands, &best.quarters, work)
                    {
                        Ok(commands) => commands,
                        Err(battery_schedule::ResponseIssue::Infeasible) => continue,
                        Err(battery_schedule::ResponseIssue::GrantUnavailable) => break,
                    };
                    work.move_resize_trials += 1;
                    match scorer.score(commands, work, None) {
                        Ok(c) if c.better(&best) => {
                            best = c;
                            joint_adopted += 1;
                        }
                        Ok(_) | Err(EvaluationIssue::Infeasible) => {}
                        Err(EvaluationIssue::GrantUnavailable) => break,
                    }
                }
            }
            let edits = edits.singles;
            let count = edits.len();
            let (scored, adopted) = adopt(
                scorer,
                &mut best,
                count,
                |base, k| match carry(&epoch, &edits[k].apply(&epoch), base) {
                    Some(commands) => commands,
                    None => base.to_vec(),
                },
                work,
                declined,
            );
            work.move_resize_trials += scored;
            work.move_resize_improvements += adopted + joint_adopted;
            battery_dirty = best
                .commands
                .iter()
                .zip(&appliance_before)
                .any(|(c, before)| (c.pool_on, c.ev_amps) != *before);
            if battery_dirty {
                if let Some(response) = &allocation {
                    if let Ok(commands) =
                        response.respond(p, index, &best.commands, &best.quarters, work)
                    {
                        if let Ok(c) = scorer.score(commands, work, None) {
                            if c.better(&best) {
                                best = c;
                            }
                        }
                    }
                }
            }
            if adopted + joint_adopted == 0 || *declined {
                break;
            }
        }
        if *declined {
            break;
        }
        if work.free() < witnesses::bound(p, work.unit_cost) {
            *declined = true;
            break;
        }
        let audit = witnesses::audit(
            p,
            &best.commands,
            &best.quarters,
            index,
            work,
            p.recipe.witness_trials,
        );
        let (scored, adopted) = adopt(
            scorer,
            &mut best,
            audit.repairs.len(),
            |_, k| audit.repairs[k].clone(),
            work,
            declined,
        );
        work.repairs += scored;
        battery_dirty = adopted > 0;
        if adopted == 0 {
            return (best, Some(audit));
        }
        if *declined {
            break;
        }
    }
    (best, None)
}
fn runs(p: &Problem, commands: &[Command]) -> Vec<RunPurpose> {
    let mut out = Vec::new();
    for device in ["pool", "ev", "battery"] {
        let mut from = 0;
        while from < commands.len() {
            let active = |i: usize| match device {
                "pool" => commands[i].pool_on,
                "ev" => commands[i].ev_amps > 0,
                _ => commands[i].battery == Operation::GridCharge,
            };
            if !active(from) {
                from += 1;
                continue;
            }
            let mut to = from + 1;
            while to < commands.len() && active(to) {
                to += 1;
            }
            let purpose = if commitments::hold(p, from).has(match device {
                "pool" => commitments::Owner::Pool,
                "ev" => commitments::Owner::Ev,
                _ => commitments::Owner::Battery,
            }) {
                "accepted_command"
            } else if device == "battery" {
                "forecast_demand_or_permitted_sale"
            } else {
                "service"
            };
            out.push(RunPurpose {
                device,
                from,
                to,
                purpose,
            });
            from = to;
        }
    }
    out
}

/// Where the executor reports a reduced opening ceiling, break a complete
/// score tie in favor of more immediate charge at the same switching cost.
fn prefer_opening_current(
    scorer: &mut CandidateScorer,
    ordinary: &Candidate,
    work: &mut Work,
) -> Option<Candidate> {
    let p = scorer.problem;
    let ceiling = p.slots[0].ev_current_ceiling_a?;
    let charger = p.charger.as_ref()?;
    let ceiling = charger.fitting_amps(
        f64::from(ceiling.min(charger.max_current_a))
            * charger.voltage_v
            * f64::from(charger.phase_count),
    );
    let before = p.charging_before.ev_amps;
    let after = ordinary.commands.get(1).map(|c| c.ev_amps);
    let changes = |amps| {
        u8::from(before.is_some_and(|a| a != amps)) + u8::from(after.is_some_and(|a| a != amps))
    };
    let opening = ordinary.commands[0].ev_amps;
    if opening == 0
        || opening >= ceiling
        || changes(ceiling) > changes(opening)
        || commitments::hold(p, 0).has(commitments::Owner::Ev)
    {
        return None;
    }
    let mut commands = ordinary.commands.clone();
    commands[0].ev_amps = ceiling;
    let candidate = scorer.score(commands, work, None).ok()?;
    (candidate.quarters[0].ev_w > ordinary.quarters[0].ev_w
        && candidate.account.continuity_sek <= ordinary.account.continuity_sek + 1e-9
        && candidate.account.points >= ordinary.account.points - 1e-9
        && candidate.account.score_sek >= ordinary.account.score_sek - 1e-9)
        .then_some(candidate)
}

/// Once the readiness ramp calls for the full limit, finish an almost-complete
/// charge at the first feasible opportunity. The car stops at the limit.
fn finish_ev_charge(
    scorer: &mut CandidateScorer,
    candidate: &Candidate,
    work: &mut Work,
) -> Option<Candidate> {
    let p = scorer.problem;
    let (car, charger, policy) = (p.car.as_ref()?, p.charger.as_ref()?, p.car_policy.as_ref()?);
    if !p
        .rules
        .iter()
        .any(|r| r.key == RuleKey::CarFloor && r.points < 0.0)
    {
        return None;
    }
    let remaining =
        policy.limit_kwh - candidate.quarters.last()?.ev_kwh? - physics::ev_usage(p.slots.last()?);
    let amps = charger.min_current_a;
    let watts = charger.watts(amps)?;
    if remaining <= 0.0 || remaining >= watts * 0.25 / 1000.0 * car.charge_efficiency {
        return None;
    }
    let start = candidate
        .commands
        .iter()
        .rposition(|c| c.ev_amps > 0)
        .map_or(0, |i| i + 1);
    let mut trials = 0;
    let full_target_permille = (policy.limit_kwh / car.capacity_kwh * 1000.0).round();
    for i in start..p.slots.len() {
        let s = &p.slots[i];
        let stored = if i == 0 {
            p.initial.ev_kwh?
        } else {
            candidate.quarters[i - 1].ev_kwh?
        };
        let room = policy.limit_kwh - stored;
        if !s.ev_available
            || commitments::hold(p, i).has(commitments::Owner::Ev)
            || commitments::unavailable(p, i, commitments::Owner::Ev)
            || s.ev_current_ceiling_a.is_some_and(|limit| amps > limit)
            || !policy.breach_permille[i]
                .is_some_and(|line| f64::from(line + 1) >= full_target_permille)
            || room <= 0.0
            || room > watts * physics::projected_hours(s) / 1000.0 * car.charge_efficiency
            || candidate.quarters[i].net_w + watts > p.limits.import_w + 1e-7
        {
            continue;
        }
        let mut commands = candidate.commands.clone();
        commands[i].ev_amps = amps;
        match scorer.score(commands, work, Some(candidate)) {
            Ok(finished) => return Some(finished),
            Err(EvaluationIssue::GrantUnavailable) => return None,
            Err(EvaluationIssue::Infeasible) => {
                trials += 1;
                if trials == 4 {
                    return None;
                }
            }
        }
    }
    None
}

/// Complete block trials compete inside the native optimizer. Keep the ordinary
/// incumbent independently so final permission refinement can reverse the rank.
fn charging_blocks(
    scorer: &mut CandidateScorer,
    ordinary: &Candidate,
    work: &mut Work,
) -> Option<Candidate> {
    let p = scorer.problem;
    if p.recipe.repair_trials == 0 {
        return None;
    }
    let trials =
        crate::charging_blocks::proposals(p, &ordinary.commands, &ordinary.quarters, work)?;
    let stretch = crate::charging_blocks::stretch_ev(
        p,
        &ordinary.commands,
        &ordinary.quarters,
        BatteryHeadroom::Fixed,
        work,
    );
    let mut alternative: Option<Candidate> = None;
    let mut response = None;
    let mut fresh_tried = false;
    let mut battery = trials.iter().filter(|t| !t.battery_response);
    let mut ev = trials.iter().filter(|t| t.battery_response);
    let ordered = (0..8)
        .flat_map(|_| [ev.next(), battery.next()])
        .flatten()
        .take(8 - usize::from(stretch.is_some()));
    for trial in ordered {
        work.charging_block_trials += 1;
        let mut commands = vec![trial.commands.clone()];
        if trial.battery_response && p.battery.is_some() {
            if !fresh_tried {
                // Recompute continuation values against one changed EV window,
                // rather than assuming the old inventory path can rank it.
                fresh_tried = true;
                if let Some(fresh) = battery_schedule::allocate(
                    p,
                    scorer.index,
                    &trial.commands,
                    &ordinary.quarters,
                    work,
                ) {
                    commands.push(fresh.commands);
                }
            } else {
                let table = response.get_or_insert_with(|| {
                    battery_schedule::allocate(
                        p,
                        scorer.index,
                        &ordinary.commands,
                        &ordinary.quarters,
                        work,
                    )
                });
                if let Some(table) = table {
                    if let Ok(adjusted) =
                        table.respond(p, scorer.index, &trial.commands, &ordinary.quarters, work)
                    {
                        commands.push(adjusted);
                    }
                }
            }
        }
        for commands in commands {
            match scorer.score(commands, work, Some(ordinary)) {
                Ok(candidate)
                    if candidate.commands != ordinary.commands
                        && alternative.as_ref().is_none_or(|c| candidate.better(c)) =>
                {
                    if candidate.better(ordinary) {
                        work.charging_block_improvements += 1;
                    }
                    alternative = Some(candidate);
                }
                Err(EvaluationIssue::GrantUnavailable) => return alternative,
                _ => {}
            }
        }
    }
    if let Some(stretch) = stretch {
        let stretched = stretch.apply(&ordinary.commands);
        let best = alternative
            .as_ref()
            .filter(|c| c.better(ordinary))
            .unwrap_or(ordinary);
        // Keep an independent improvement elsewhere in the schedule when the
        // stretched current can be applied without undoing that improvement.
        let (commands, base) = match carry(&ordinary.commands, &stretched, &best.commands) {
            Some(commands) => (commands, best),
            None => (stretched, ordinary),
        };
        work.charging_block_trials += 1;
        if let Ok(candidate) = scorer.score(commands, work, Some(base)) {
            if stretch.needs_no_discharge(p, &candidate.quarters)
                && candidate.better(ordinary)
                && alternative.as_ref().is_none_or(|c| candidate.better(c))
            {
                work.charging_block_improvements += 1;
                alternative = Some(candidate);
            }
        }
    }
    alternative
}

/// Compare a stretch within existing headroom with one that can move grid
/// purchases. Only the latter gets a fresh battery allocation.
fn refine_charging(
    scorer: &mut CandidateScorer,
    seed: &Candidate,
    work: &mut Work,
) -> Option<Candidate> {
    let p = scorer.problem;
    let mut best = None;
    for headroom in [BatteryHeadroom::Fixed, BatteryHeadroom::Reallocate] {
        let Some(stretch) =
            crate::charging_blocks::stretch_ev(p, &seed.commands, &seed.quarters, headroom, work)
        else {
            continue;
        };
        let mut commands = stretch.apply(&seed.commands);
        if headroom == BatteryHeadroom::Reallocate {
            let Some(allocation) =
                battery_schedule::allocate(p, scorer.index, &commands, &seed.quarters, work)
            else {
                continue;
            };
            commands = allocation.commands;
        }
        work.charging_block_trials += 1;
        let Ok(candidate) = scorer.score(commands, work, Some(seed)) else {
            continue;
        };
        if candidate.better(best.as_ref().unwrap_or(seed)) {
            best = Some(candidate);
        }
    }
    work.charging_block_improvements += u64::from(best.is_some());
    best
}

pub(crate) fn solve(p: &Problem) -> Result<Selection, String> {
    validate(p)?;
    for i in 0..p.slots.len() {
        // Diagnose an unavailable held/booked owner before opportunity guidance
        // obscures the exact conflict as a missing hypothetical transition.
        let retained =
            commitments::hold(p, i).impose(command(p, false, 0, Operation::Idle, 0.0, 0.0));
        if !commitments::available_command(p, i, &retained) {
            return Err(format!(
                "committed_command_infeasible:{i}:owner_unavailable"
            ));
        }
    }
    let n = p.slots.len() as u64;
    let startup = match p.heater.as_ref().map(|h| &h.response) {
        None | Some(shs_planner_models::Response::Steady) => 0,
        Some(shs_planner_models::Response::Bergvarme { startup }) => startup.len() as u64 * 4,
    };
    let loss = match p.pool_store.as_ref().map(|s| &s.loss) {
        None | Some(shs_planner_models::StandingLoss::Linear { .. }) => 0,
        Some(shs_planner_models::StandingLoss::Measured { points }) => points.len() as u64,
    };
    let unit = 96 + startup + loss + p.rules.len() as u64 * 6;
    let reserved = n
        .checked_mul(unit)
        .and_then(|v| v.checked_mul(4))
        .ok_or("work_recipe_overflow")?;
    let construction = n
        .checked_mul(unit)
        .and_then(|v| {
            v.checked_mul(
                6u64.checked_add(
                    3u64.checked_mul(p.recipe.beam_width as u64)?
                        .checked_mul(p.recipe.max_actions as u64)?,
                )?,
            )
        })
        .and_then(|v| v.checked_add(reserved))
        .ok_or("work_recipe_overflow")?;
    let construction = construction
        .checked_add(opportunity::work_bound(p, unit).ok_or("work_recipe_overflow")?)
        .ok_or("work_recipe_overflow")?;
    if p.work_grant < construction {
        return Err("work_grant_cannot_construct_and_certify".into());
    }
    let mut work = Work {
        used: 0,
        limit: p.work_grant,
        reserved,
        unit_cost: unit,
        expansions: 0,
        evaluations: 0,
        witness_trials: 0,
        repairs: 0,
        move_resize_trials: 0,
        move_resize_passes: 0,
        move_resize_improvements: 0,
        charging_block_trials: 0,
        charging_block_improvements: 0,
    };
    let index = policy::index(p, &mut work)?;
    let opportunity = Opportunity::prepare(p, &index, &mut work)?;
    let proposals = construct(p, &index, &opportunity, &mut work)?;

    // The selected plan's report is an audit of every family. Set its cost
    // aside while the search spends, unless that would take the search's half.
    let report_cost = witnesses::bound(p, unit);
    let held = if work.free() >= report_cost.saturating_mul(2) {
        report_cost
    } else {
        0
    };
    work.reserved += held;
    let mut budget_declined = false;
    let mut scorer = CandidateScorer::new(p, &index);
    let mut candidates = Vec::new();
    for commands in proposals {
        match scorer.score(commands, &mut work, None) {
            Ok(c) => candidates.push(c),
            Err(EvaluationIssue::GrantUnavailable) => budget_declined = true,
            Err(EvaluationIssue::Infeasible) => {}
        }
    }
    if candidates.is_empty() {
        return Err("no_complete_candidate".into());
    }
    candidates.sort_by(|a, b| b.account.score_sek.total_cmp(&a.account.score_sek));
    let block_bound = if p.recipe.repair_trials > 0 {
        battery_schedule::block_round_bound(
            p,
            &candidates[0].commands,
            &candidates[0].quarters,
            unit,
        )
    } else {
        0
    };
    let block_reserve = if work.free() >= block_bound.saturating_mul(2) {
        block_bound
    } else {
        0
    };
    work.reserved += block_reserve;
    // Construction rank is not the rank after local refinement. Give every
    // distinct finalist a share of half the remaining grant, then spend the
    // rest climbing from the best refined candidate. All compete on the same
    // complete objective; this is one search, not an alternate cost policy.
    let ceiling = work.limit;
    let trial_grant = work.free() / 2 / candidates.len() as u64;
    let mut best: Option<Candidate> = None;
    for candidate in candidates {
        work.limit = work.used + work.reserved + trial_grant;
        let mut trial_declined = false;
        let (candidate, _) = improve(&mut scorer, candidate, &mut work, &mut trial_declined);
        work.limit = ceiling;
        if best.as_ref().is_none_or(|b| candidate.better(b)) {
            best = Some(candidate);
        }
    }
    let (mut ordinary, mut report) =
        improve(&mut scorer, best.unwrap(), &mut work, &mut budget_declined);
    work.reserved -= block_reserve;
    if let Some(candidate) = prefer_opening_current(&mut scorer, &ordinary, &mut work) {
        ordinary = candidate;
        report = None;
    }
    let challenger = charging_blocks(&mut scorer, &ordinary, &mut work);
    let mut candidates = vec![(ChargingRole::Ordinary, ordinary)];
    let mut leader = 0;
    // Prepay each alternate's complete account and projection in assembly.
    if let Some(block) = challenger.filter(|_| work.spend(n * unit * 5)) {
        if block.better(&candidates[leader].1) {
            leader = 1;
        }
        candidates.push((ChargingRole::Block, block));
    }
    if p.recipe.repair_trials > 0 {
        let seed = &candidates[leader].1;
        if let Some(refined) =
            refine_charging(&mut scorer, seed, &mut work).filter(|_| work.spend(n * unit * 5))
        {
            leader = candidates.len();
            candidates.push((ChargingRole::Refinement, refined));
        }
    }
    let mut finished_any = false;
    for (_, candidate) in &mut candidates {
        if let Some(finished) = finish_ev_charge(&mut scorer, candidate, &mut work) {
            *candidate = finished;
            report = None;
            finished_any = true;
        }
    }
    if finished_any {
        leader = (0..candidates.len()).fold(leader, |best, i| {
            if candidates[i].1.better(&candidates[best].1) {
                i
            } else {
                best
            }
        });
    }
    let (charging_role, best) = candidates.remove(leader);
    let charging_alternatives = candidates
        .into_iter()
        .map(|(role, candidate)| ChargingAlternative {
            role,
            account: policy::account(p, &candidate.quarters),
            commands: candidate.commands,
            quarters: candidate.quarters,
        })
        .collect();
    let report = if charging_role == ChargingRole::Ordinary {
        report
    } else {
        None
    };
    work.reserved -= held;
    let report = report.unwrap_or_else(|| {
        witnesses::audit(
            p,
            &best.commands,
            &best.quarters,
            &index,
            &mut work,
            p.recipe.witness_trials,
        )
    });
    work.reserved = 0;
    let certified = physics::project_metered(p, &best.commands, &mut work)
        .ok_or("work_grant_cannot_certify")?;
    if !work.spend(n * unit) {
        return Err("work_grant_cannot_certify".into());
    }
    let account = policy::account(p, &certified);
    if certified != best.quarters
        || account.points != best.account.points
        || account.score_sek != best.account.score_sek
        || account.cash_sek != best.account.cash_sek
        || account.wear_sek != best.account.wear_sek
    {
        return Err("account_parity".into());
    }
    for (i, c) in best.commands.iter().enumerate() {
        if !commitments::hold(p, i).admits(c) {
            return Err("commitment_changed".into());
        }
    }
    let run_purposes = runs(p, &best.commands);
    let termination = if budget_declined {
        "grant_exhausted"
    } else {
        "bounded_complete"
    };
    Ok(Selection {
        commands: best.commands,
        quarters: certified,
        account,
        work_used: work.used,
        evaluations: work.evaluations,
        termination,
        witness_coverage: report.coverage,
        economic: report.economic,
        runs: run_purposes,
        work,
        charging_role,
        charging_alternatives,
        minimum_gain_sek: policy::MIN_GAIN_SEK,
    })
}

#[cfg(test)]
mod move_resize_tests {
    use super::*;
    #[test]
    fn reused_prefix_preserves_complete_physics_account_and_work() {
        let p = crate::witnesses::tests::problem(96);
        let mut initial_work = work(&p);
        let index = policy::index(&p, &mut initial_work).unwrap();
        let commands = vec![
            Command {
                pool_on: false,
                ev_amps: 0,
                battery: Operation::SelfConsumption,
                charge_limit_w: 4000.0,
                discharge_limit_w: 4000.0,
            };
            p.slots.len()
        ];
        let base = score(&p, &index, commands.clone(), &mut work(&p))
            .ok()
            .unwrap();
        for at in [0, 20, 95, 96] {
            let mut edited = commands.clone();
            if at < edited.len() {
                edited[at].pool_on = true;
            }
            let mut full_work = work(&p);
            let mut reused_work = work(&p);
            let full = score(&p, &index, edited.clone(), &mut full_work)
                .ok()
                .unwrap();
            let reused = score_prefix(&p, &index, edited, &mut reused_work, Some(&base))
                .ok()
                .unwrap();
            assert_eq!(reused.quarters, full.quarters);
            assert_eq!(
                serde_json::to_value(&reused.account).unwrap(),
                serde_json::to_value(&full.account).unwrap()
            );
            assert_eq!(reused_work.used, full_work.used);
            assert_eq!(reused_work.evaluations, full_work.evaluations);
        }
        let mut failed = commands;
        failed[95].ev_amps = 1;
        assert!(matches!(
            score_prefix(&p, &index, failed.clone(), &mut work(&p), Some(&base)),
            Err(EvaluationIssue::Infeasible)
        ));
        assert!(matches!(
            score(&p, &index, failed, &mut work(&p)),
            Err(EvaluationIssue::Infeasible)
        ));
    }
    fn work(p: &Problem) -> Work {
        Work {
            used: 0,
            limit: p.work_grant,
            reserved: 10000,
            unit_cost: 128,
            expansions: 0,
            evaluations: 0,
            witness_trials: 0,
            repairs: 0,
            move_resize_trials: 0,
            move_resize_passes: 0,
            move_resize_improvements: 0,
            charging_block_trials: 0,
            charging_block_improvements: 0,
        }
    }
    fn idle() -> Command {
        Command {
            pool_on: false,
            ev_amps: 0,
            battery: Operation::Hold,
            charge_limit_w: 1000.0,
            discharge_limit_w: 4000.0,
        }
    }
    #[test]
    fn winning_block_opens_a_stretch_that_the_ordinary_schedule_cannot_make() {
        // Synthetic house: the first EV block is hemmed in by full-rate
        // battery purchases. A cheaper block opens an earlier quarter.
        let mut p = witnesses::tests::problem(12);
        p.work_grant = 1_520_000_000;
        p.limits.import_w = 6000.0;
        p.limits.battery_export_enabled = false;
        p.limits.wear_per_kwh = 0.25;
        p.battery.as_mut().unwrap().capacity_kwh = 8.0;
        p.battery.as_mut().unwrap().charge_efficiency = 0.9;
        p.end_credit.reference_sek_per_kwh = 3.0;
        p.end_credit.battery = Some(StoreTerm {
            cap: 8.0,
            grid_kwh_per_unit: 1.0,
        });
        for (i, slot) in p.slots.iter_mut().enumerate() {
            slot.base_w = 3500.0;
            slot.import_price = if (2..=4).contains(&i) { 0.8 } else { 1.2 };
        }
        let ev = Command {
            ev_amps: 14,
            battery: Operation::ShaveImport,
            ..idle()
        };
        let buy = Command {
            battery: Operation::GridCharge,
            charge_limit_w: 2500.0,
            discharge_limit_w: 0.0,
            ..idle()
        };
        let mut ordinary = vec![idle(); p.slots.len()];
        ordinary[5] = buy.clone();
        ordinary[6..8].fill(ev.clone());
        ordinary[8..].fill(buy.clone());
        let mut block = ordinary.clone();
        block[3..5].fill(ev);
        block[6..8].fill(buy);
        let mut work = work(&p);
        let index = policy::index(&p, &mut work).unwrap();
        let mut scorer = CandidateScorer::new(&p, &index);
        let ordinary = scorer.score(ordinary, &mut work, None).ok().unwrap();
        assert!(crate::charging_blocks::stretch_ev(
            &p,
            &ordinary.commands,
            &ordinary.quarters,
            BatteryHeadroom::Fixed,
            &mut work,
        )
        .is_none());
        let block = scorer.score(block, &mut work, None).ok().unwrap();
        assert!(block.better(&ordinary));
        assert!(block.quarters[3..5].iter().all(|q| q.discharge_w > 0.0));
        let refined = refine_charging(&mut scorer, &block, &mut work)
            .expect("the cheaper block can spread its charge into newly open headroom");
        assert!(refined.commands[2].ev_amps > 0);
        assert!(refined.quarters[2..5].iter().all(|q| q.discharge_w == 0.0));
        assert_eq!(
            refined.quarters.last().unwrap().ev_kwh,
            block.quarters.last().unwrap().ev_kwh
        );
        let stored = |c: &Candidate| c.quarters.last().unwrap().battery_kwh.unwrap();
        assert!((stored(&refined) - stored(&block)).abs() < 1e-9);
        assert!(refined.better(&block));
    }

    #[test]
    fn packing_preserves_energy_and_partitions_at_commitments_and_partial_quarters() {
        let mut p = witnesses::tests::problem(8);
        p.slots[0].start_seconds = -450.0;
        let mut commands = vec![idle(); 8];
        for (c, amps) in commands.iter_mut().zip([5, 16, 5, 8, 16, 5, 16, 8]) {
            c.ev_amps = amps;
        }
        let mut fixed = vec![None; 8];
        fixed[3] = Some(commands[3].clone());
        p.fixed_commands = Some(fixed);
        p.slots[5].ev_available = false;
        let mut w = work(&p);
        let proposals = crate::charging_blocks::permutations(&p, &commands, &mut w).unwrap();
        assert!(!proposals.is_empty());
        let energy = |cs: &[Command]| {
            cs.iter()
                .zip(&p.slots)
                .map(|(c, s)| c.ev_amps as f64 * physics::projected_hours(s))
                .sum::<f64>()
        };
        for proposal in proposals {
            let packed = proposal.apply(&commands);
            assert_eq!(energy(&packed), energy(&commands));
            for at in [0, 3, 5] {
                assert_eq!(packed[at], commands[at]);
            }
            assert_eq!(
                packed.iter().map(|c| c.ev_amps).collect::<Vec<_>>(),
                [5, 5, 16, 8, 16, 5, 16, 8]
            );
        }
        w.limit = w.used + w.reserved;
        assert!(crate::charging_blocks::permutations(&p, &commands, &mut w).is_none());
        assert!(w.used + w.reserved <= w.limit);
    }

    #[test]
    fn one_pass_adopts_the_best_proposal_and_carries_an_independent_one_onto_it() {
        let mut p = witnesses::tests::problem(24);
        p.rules.clear();
        for (i, slot) in p.slots.iter_mut().enumerate() {
            slot.import_price = if i < 8 { 0.9 } else { 1.1 };
        }
        let mut commands = vec![idle(); 24];
        commands[18].pool_on = true;
        commands[18].ev_amps = 6;
        let mut work = work(&p);
        let index = policy::index(&p, &mut work).unwrap();
        let mut best = score(&p, &index, commands.clone(), &mut work).ok().unwrap();
        // The pool to a quarter as dear, the car to a cheap one, the pool to a cheap one.
        let mut sideways = commands.clone();
        sideways[18].pool_on = false;
        sideways[20].pool_on = true;
        let mut car = commands.clone();
        car[18].ev_amps = 0;
        car[3].ev_amps = 6;
        let mut pool = commands.clone();
        pool[18].pool_on = false;
        pool[2].pool_on = true;
        let proposals = [sideways, car, pool.clone()];
        let mut declined = false;
        let (scored, adopted) = adopt(
            &mut CandidateScorer::new(&p, &index),
            &mut best,
            proposals.len(),
            |_, k| proposals[k].clone(),
            &mut work,
            &mut declined,
        );
        // Three scored; the pool's saves most, and the car's is scored again on top of it.
        assert_eq!((scored, adopted, declined), (4, 2, false));
        assert!(best.commands[2].pool_on && !best.commands[18].pool_on);
        assert_eq!(
            (best.commands[3].ev_amps, best.commands[18].ev_amps),
            (6, 0)
        );
        // A proposal the plan has overtaken is dropped, not forced onto it.
        assert!(carry(&commands, &pool, &best.commands).is_none());
    }
    #[test]
    fn exhausted_improvement_budget_keeps_a_fully_audited_incumbent_and_certification_reserve() {
        let p = witnesses::tests::problem(8);
        let mut work = work(&p);
        let index = policy::index(&p, &mut work).unwrap();
        let before = score(&p, &index, vec![idle(); 8], &mut work).ok().unwrap();
        let expected = before.commands.clone();
        work.limit = work.used + work.reserved + 1;
        let mut declined = false;
        let (after, _) = improve(
            &mut CandidateScorer::new(&p, &index),
            before,
            &mut work,
            &mut declined,
        );
        assert_eq!(after.commands, expected);
        assert!(declined);
        assert_eq!(work.reserved, 10000);
        assert!(work.used + work.reserved <= work.limit);
    }
}

#[cfg(test)]
mod forecast_tests {
    use super::*;
    fn work(p: &Problem) -> Work {
        Work {
            used: 0,
            limit: p.work_grant,
            reserved: 10000,
            unit_cost: 128,
            expansions: 0,
            evaluations: 0,
            witness_trials: 0,
            repairs: 0,
            move_resize_trials: 0,
            move_resize_passes: 0,
            move_resize_improvements: 0,
            charging_block_trials: 0,
            charging_block_improvements: 0,
        }
    }
    fn pool_problem() -> Problem {
        let mut p = witnesses::tests::problem(12);
        p.battery = None;
        p.initial.battery_kwh = None;
        p.car = None;
        p.charger = None;
        p.initial.ev_kwh = None;
        p.car_policy = None;
        p.initial.pool_c = Some(29.7);
        p.pool_store.as_mut().unwrap().loss = shs_planner_models::StandingLoss::Linear {
            kw_per_c: 0.05,
            surroundings_c: Some(20.0),
        };
        p.recipe.beam_width = 32;
        p.recipe.max_actions = 32;
        p.recipe.finalists = 4;
        p.recipe.witness_trials = 12;
        p.recipe.repair_trials = 8;
        p.rules = vec![Rule {
            key: RuleKey::PoolShortfall,
            threshold: 0.0,
            points: -2.0,
            required: false,
        }];
        for (i, s) in p.slots.iter_mut().enumerate() {
            s.import_price = if (4..7).contains(&i) {
                0.5
            } else {
                2.0 + i as f64 / 100.0
            };
        }
        p
    }
    #[test]
    fn pool_search_matches_exhaustive_fully_audited_small_horizon() {
        for variant in 0..4 {
            let mut p = pool_problem();
            match variant {
                1 => {
                    for (i, s) in p.slots.iter_mut().enumerate() {
                        s.import_price = if i < 3 { 0.5 } else { 2.0 + i as f64 / 100.0 };
                    }
                }
                2 => {
                    p.initial.pool_c = Some(28.05);
                    p.pool_store.as_mut().unwrap().loss =
                        shs_planner_models::StandingLoss::Linear {
                            kw_per_c: 0.5,
                            surroundings_c: Some(20.0),
                        };
                }
                3 => {
                    p.accepted = Some(
                        (0..4)
                            .map(|i| Command {
                                pool_on: i % 2 == 0,
                                ..idle()
                            })
                            .collect(),
                    );
                    p.locked_through_seconds = 3600.0;
                }
                _ => {}
            }
            let mut w = work(&p);
            let index = policy::index(&p, &mut w).unwrap();
            let mut oracle: Option<Account> = None;
            for bits in 0..1usize << p.slots.len() {
                let commands: Vec<_> = (0..p.slots.len())
                    .map(|i| Command {
                        pool_on: bits & (1 << i) != 0,
                        ..idle()
                    })
                    .collect();
                let Ok(candidate) = score(&p, &index, commands, &mut work(&p)) else {
                    continue;
                };
                if oracle.as_ref().is_none_or(|old| {
                    candidate.account.score_sek > old.score_sek + policy::MIN_GAIN_SEK
                }) {
                    oracle = Some(candidate.account);
                }
            }
            let selected = solve(&p).unwrap();
            let oracle = oracle.unwrap();
            assert_eq!(selected.account.points, oracle.points, "variant {variant}");
            assert!(
                (selected.account.cash_sek - oracle.cash_sek).abs() < 1e-8,
                "variant {variant}: {} vs {}",
                selected.account.cash_sek,
                oracle.cash_sek
            );
            if variant == 3 {
                assert_eq!(&selected.commands[..4], p.accepted.as_ref().unwrap());
            }
        }
    }
    fn idle() -> Command {
        Command {
            pool_on: false,
            ev_amps: 0,
            battery: Operation::Idle,
            charge_limit_w: 0.0,
            discharge_limit_w: 0.0,
        }
    }
    #[test]
    fn action_limit_preserves_high_ev_current_with_pool_and_battery_choices() {
        let mut p = witnesses::tests::problem(24);
        p.recipe.max_actions = 32;
        p.initial.pool_c = Some(29.0);
        p.car_policy.as_mut().unwrap().floor_kwh = 50.0;
        p.rules.clear();
        for s in &mut p.slots {
            s.base_w = 1000.0;
        }
        let index = policy::index(&p, &mut work(&p)).unwrap();
        let choices = actions(
            &p,
            &index,
            0,
            &initial_label(&p),
            &mut physics::Projector::new(&p),
        );
        assert_eq!(choices.len(), p.recipe.max_actions);
        for pool_on in [false, true] {
            assert!(choices
                .iter()
                .any(|c| c.pool_on == pool_on
                    && c.ev_amps == p.charger.as_ref().unwrap().max_current_a));
        }
    }
    #[test]
    fn action_memo_preserves_direct_choices_at_thermostat_and_startup_boundaries() {
        use shs_planner_models::{PoolConditions, Response, SourceModel, StartupPoint};
        for source in [false, true] {
            for delayed in [false, true] {
                let mut p = witnesses::tests::problem(24);
                p.car_policy.as_mut().unwrap().floor_kwh = 50.0;
                p.slots[0].start_seconds = -300.0;
                p.slots[0].base_w = 1000.0;
                p.pool_stop_c = Some(30.0001);
                p.pool_store.as_mut().unwrap().response_time_constant_h =
                    if delayed { 0.7 } else { 0.0 };
                if source {
                    p.heater.as_mut().unwrap().source = Some(SourceModel {
                        recovery_rate_per_h: 0.15,
                        heat_loss_per_kwh: 0.02,
                    });
                }
                for startup in [false, true] {
                    p.heater.as_mut().unwrap().response = if startup {
                        Response::Bergvarme {
                            startup: vec![
                                StartupPoint {
                                    elapsed_seconds: 0.0,
                                    electric_fraction: 0.0,
                                    heat_fraction: 0.0,
                                },
                                StartupPoint {
                                    elapsed_seconds: 600.0,
                                    electric_fraction: 1.0,
                                    heat_fraction: 1.0,
                                },
                            ],
                        }
                    } else {
                        Response::Steady
                    };
                    let index = policy::index(&p, &mut work(&p)).unwrap();
                    let mut projector = physics::Projector::new(&p);
                    for _ in 0..2 {
                        for water in [29.0, 30.0, 30.0001, 30.001] {
                            let mut label = initial_label(&p);
                            label.state.pool = water;
                            label.state.pool_pending_heat_kwh = 0.3;
                            label.state.pool_source_depletion_kwh = 3.0;
                            let direct = actions_with_pool(&p, &index, 0, &label, |on| {
                                Some(p.heater.as_ref().unwrap().pool_transition(
                                    p.pool_store.as_ref().unwrap(),
                                    label.state.heater,
                                    on,
                                    PoolConditions {
                                        source_depletion_kwh: 3.0,
                                        water_c: water,
                                        pending_heat_kwh: 0.3,
                                        outdoor_c: p.slots[0].outdoor_c,
                                        seconds: 600.0,
                                        stop_c: Some(30.0001),
                                    },
                                ))
                            });
                            let cached = actions(&p, &index, 0, &label, &mut projector);
                            assert_eq!(
                                serde_json::to_vec(&cached).unwrap(),
                                serde_json::to_vec(&direct).unwrap()
                            );
                        }
                    }
                    assert!(projector.thermal_hits() > 0);
                }
            }
        }
    }
    #[test]
    fn joint_current_uses_pool_power_solar_auxiliaries_and_native_steps_under_action_cap() {
        for variant in 0..6 {
            let mut p = witnesses::tests::problem(8);
            p.recipe.max_actions = 32;
            p.charger.as_mut().unwrap().phase_count = 3;
            p.charger.as_mut().unwrap().min_current_a = 5;
            p.limits.import_w = 15000.0;
            p.initial.pool_c = Some(29.0);
            p.initial.heater_state = Some(HeaterState::Steady);
            p.heater.as_mut().unwrap().compressor_w = 2990.5;
            p.heater.as_mut().unwrap().auxiliary_w = 760.0;
            p.car_policy.as_mut().unwrap().floor_kwh = 50.0;
            p.slots[0].base_w = 1000.0;
            let expected = match variant {
                1 => {
                    p.slots[0].solar_w = 500.0;
                    15
                }
                2 => {
                    p.slots[0].pool_auxiliary_dispatch = Some(PoolAuxiliaryDispatch {
                        fixed_w: 500.0,
                        on_w: 1000.0,
                    });
                    13
                }
                3 => {
                    p.charger.as_mut().unwrap().current_step_a = 2;
                    p.charger.as_mut().unwrap().max_current_a = 15;
                    13
                }
                4 => {
                    // A tiny thermostat-limited burst must fit before it starts.
                    p.pool_stop_c = Some(29.0001);
                    14
                }
                5 => {
                    // An observed electrical startup delay is not permission
                    // to reserve zero power for a full ON command.
                    p.heater.as_mut().unwrap().response = shs_planner_models::Response::Bergvarme {
                        startup: vec![
                            shs_planner_models::StartupPoint {
                                elapsed_seconds: 0.0,
                                electric_fraction: 0.0,
                                heat_fraction: 0.0,
                            },
                            shs_planner_models::StartupPoint {
                                elapsed_seconds: 900.0,
                                electric_fraction: 0.0,
                                heat_fraction: 0.0,
                            },
                            shs_planner_models::StartupPoint {
                                elapsed_seconds: 1800.0,
                                electric_fraction: 1.0,
                                heat_fraction: 1.0,
                            },
                        ],
                    };
                    p.initial.heater_state = Some(HeaterState::OffUnobserved);
                    14
                }
                _ => 14,
            };
            let index = policy::index(&p, &mut work(&p)).unwrap();
            let choices = actions(
                &p,
                &index,
                0,
                &initial_label(&p),
                &mut physics::Projector::new(&p),
            );
            assert!(choices.len() <= p.recipe.max_actions);
            let c = choices
                .iter()
                .find(|c| c.pool_on && c.ev_amps == expected && c.battery == Operation::Idle)
                .expect("joint native current survives action cap");
            let mut state = physics::initial(&p);
            let q = physics::step(&p, 0, c, &mut state).unwrap();
            assert!(q.net_w <= p.limits.import_w);
            if variant == 4 || variant == 5 {
                let max = choices
                    .iter()
                    .find(|c| c.pool_on && c.ev_amps == 16 && c.battery == Operation::Idle)
                    .unwrap();
                assert_eq!(
                    physics::step(&p, 0, max, &mut physics::initial(&p)).unwrap_err(),
                    "shared_grid_limit"
                );
            }
            // Still offer maximum current: a battery may supply the pool/house.
            assert!(choices
                .iter()
                .any(|c| c.pool_on && c.ev_amps == p.charger.as_ref().unwrap().max_current_a));
        }
    }

    #[test]
    fn a_reservation_above_the_expected_draw_bounds_admission_and_not_energy() {
        // The heater is expected to draw 2990.5 W; the home bounds an ON
        // command at 3690.5 W. The car's current must fit beside the bound,
        // while the quarter's electricity stays the expected draw.
        let problem = |reservation| {
            let mut p = witnesses::tests::problem(8);
            p.recipe.max_actions = 32;
            p.charger.as_mut().unwrap().phase_count = 3;
            p.charger.as_mut().unwrap().min_current_a = 5;
            p.limits.import_w = 15000.0;
            p.initial.pool_c = Some(29.0);
            p.initial.heater_state = Some(HeaterState::Steady);
            p.heater.as_mut().unwrap().compressor_w = 2990.5;
            p.heater.as_mut().unwrap().auxiliary_w = 760.0;
            p.heater.as_mut().unwrap().reservation = reservation;
            p.car_policy.as_mut().unwrap().floor_kwh = 50.0;
            p.slots[0].base_w = 1000.0;
            p
        };
        let step = |p: &Problem, amps| {
            let index = policy::index(p, &mut work(p)).unwrap();
            let choices = actions(
                p,
                &index,
                0,
                &initial_label(p),
                &mut physics::Projector::new(p),
            );
            let c = choices
                .iter()
                .find(|c| c.pool_on && c.ev_amps == amps && c.battery == Operation::Idle)
                .unwrap_or_else(|| panic!("{amps} A beside the pool is offered"))
                .clone();
            physics::step(p, 0, &c, &mut physics::initial(p))
        };
        let unbounded = problem(None);
        let expected = step(&unbounded, 14).unwrap();
        let bounded = problem(Some(shs_planner_models::pool::Reservation {
            compressor_w: 3690.5,
            auxiliary_w: 760.0,
        }));
        // 14 A no longer fits beside the bound, so 13 A is the joint current;
        // the maximum is still offered for a battery to carry, and refused here.
        let admitted = step(&bounded, 13).unwrap();
        assert_eq!(step(&bounded, 16).unwrap_err(), "shared_grid_limit");
        assert!((admitted.pool_w - expected.pool_w).abs() < 1e-9);
        assert!((admitted.pool_w - 3750.5).abs() < 1e-6);
        // A bound below the expected draw never lowers what ON reserves.
        let low = problem(Some(shs_planner_models::pool::Reservation {
            compressor_w: 100.0,
            auxiliary_w: 0.0,
        }));
        assert!((step(&low, 14).unwrap().net_w - expected.net_w).abs() < 1e-9);
        assert_eq!(step(&low, 16).unwrap_err(), "shared_grid_limit");
    }

    #[test]
    fn replan_retains_the_exact_clipped_allocation_behind_an_integer_ac_request() {
        let mut p = witnesses::tests::problem(4);
        p.car = None;
        p.charger = None;
        p.initial.ev_kwh = None;
        p.car_policy = None;
        p.heater = None;
        p.pool_store = None;
        p.pool_stop_c = None;
        p.initial.pool_c = None;
        p.initial.pool_pending_heat_kwh = None;
        p.initial.heater_state = None;
        p.targets.pool_c = None;
        for s in &mut p.slots {
            s.base_w = 1000.0;
        }
        let b = p.battery.as_mut().unwrap();
        b.conversion.grid_charge.gain = 0.9;
        b.conversion.grid_charge.overhead_w = 90.0;
        b.conversion.discharge.gain = 0.96;
        b.conversion.discharge.overhead_w = 120.0;
        b.conversion.idle_loss_w = 150.0;
        b.discharge_max_w = 1703.4;
        for (operation, request, expected) in [
            (Operation::GridCharge, 301.0, 300.25),
            (Operation::Export, 1516.0, 1515.264),
        ] {
            p.limits.import_w = 1350.25;
            let c = Command {
                pool_on: false,
                ev_amps: 0,
                battery: operation,
                charge_limit_w: if operation == Operation::GridCharge {
                    request
                } else {
                    0.0
                },
                discharge_limit_w: if operation == Operation::Export {
                    request
                } else {
                    0.0
                },
            };
            p.accepted = Some(vec![c.clone()]);
            p.locked_through_seconds = 900.0;
            let selected = solve(&p).unwrap();
            assert_eq!(selected.commands[0], c);
            let actual = if operation == Operation::GridCharge {
                selected.quarters[0].charge_w
            } else {
                selected.quarters[0].discharge_w
            };
            assert!((actual - expected).abs() < 1e-8);
            assert!(physics::quantized_allocation(request, actual));
            let mut impossible = c.clone();
            if operation == Operation::GridCharge {
                impossible.charge_limit_w += 2.0;
            } else {
                impossible.discharge_limit_w += 2.0;
            }
            p.accepted = Some(vec![impossible]);
            assert!(
                solve(&p).is_err(),
                "a genuinely unachievable retained request is still rejected"
            );
        }
    }
    #[test]
    fn pool_admission_reserves_held_grid_charge_instead_of_saturated_average() {
        let mut p = witnesses::tests::problem(4);
        p.car = None;
        p.charger = None;
        p.slots[0].base_w = 9000.0;
        p.slots[0].solar_w = 0.0;
        p.limits.import_w = 15000.0;
        p.heater.as_mut().unwrap().compressor_w = 3000.0;
        p.heater.as_mut().unwrap().auxiliary_w = 700.0;
        p.initial.pool_c = Some(29.0);
        p.pool_stop_c = Some(29.001);
        let battery = p.battery.as_ref().unwrap();
        p.initial.battery_kwh = Some(battery.capacity_kwh * battery.max_soc - 0.45);
        let c = command(&p, true, 0, Operation::GridCharge, 5000.0, 0.0);
        // An unheld purchase publishes the smaller energy-saturated allocation.
        assert!(physics::step(&p, 0, &c, &mut physics::initial(&p)).is_ok());
        p.accepted = Some(vec![c.clone(); p.slots.len()]);
        p.locked_through_seconds = 3600.0;
        assert_eq!(
            physics::step(&p, 0, &c, &mut physics::initial(&p)).unwrap_err(),
            "shared_grid_limit"
        );
    }

    #[test]
    fn pool_admission_does_not_credit_unpublished_peak_export_discharge() {
        let mut p = witnesses::tests::problem(4);
        p.slots[0].base_w = 1000.0;
        p.slots[0].solar_w = 0.0;
        p.charger.as_mut().unwrap().phase_count = 3;
        p.limits.import_w = 15000.0;
        p.limits.battery_export_enabled = true;
        p.slots[0].export_price = p.limits.battery_export_min_price + 1.0;
        p.heater.as_mut().unwrap().compressor_w = 4000.0;
        p.heater.as_mut().unwrap().auxiliary_w = 700.0;
        p.initial.pool_c = Some(29.0);
        p.pool_stop_c = Some(29.001);
        p.car_policy.as_mut().unwrap().limit_kwh = p.car.as_ref().unwrap().capacity_kwh;
        p.initial.battery_kwh = Some(p.battery.as_ref().unwrap().capacity_kwh * 0.8);
        let c = command(&p, true, 16, Operation::Export, 0.0, 6000.0);
        assert_eq!(
            physics::step(&p, 0, &c, &mut physics::initial(&p)).unwrap_err(),
            "shared_grid_limit"
        );
    }

    #[test]
    fn joint_current_respects_partial_quarter_charge_room_and_ev_ownership() {
        let mut p = witnesses::tests::problem(8);
        p.charger.as_mut().unwrap().phase_count = 3;
        p.charger.as_mut().unwrap().min_current_a = 5;
        p.car_policy.as_mut().unwrap().floor_kwh = 50.0;
        p.slots[0].start_seconds = -450.0;
        p.car_policy.as_mut().unwrap().limit_kwh = 10.6;
        let index = policy::index(&p, &mut work(&p)).unwrap();
        let label = initial_label(&p);
        let levels = ev_levels(&p, &index, 0, &label, 1000.0);
        assert_eq!(levels, vec![0, 5, 6]);
        assert_eq!(ev_levels(&p, &index, 0, &label, 100000.0), levels);
        p.slots[0].ev_available = false;
        assert_eq!(ev_levels(&p, &index, 0, &label, 1000.0), vec![0]);
        p.accepted = Some(vec![Command {
            ev_amps: 5,
            ..idle()
        }]);
        p.locked_through_seconds = 900.0;
        assert_eq!(ev_levels(&p, &index, 0, &label, 1000.0), vec![5]);
    }
    #[test]
    fn automatic_supply_proposal_follows_changed_pool_demand_without_serving_ev() {
        let mut p = witnesses::tests::problem(1);
        p.slots[0].base_w = 1000.0;
        p.car_policy.as_mut().unwrap().floor_kwh = 20.0;
        let index = policy::index(&p, &mut work(&p)).unwrap();
        let mut c = actions(
            &p,
            &index,
            0,
            &initial_label(&p),
            &mut physics::Projector::new(&p),
        )
        .into_iter()
        .find(|c| !c.pool_on && c.ev_amps == 6 && c.battery == Operation::SelfConsumption)
        .unwrap();
        assert_eq!(c.discharge_limit_w, 4000.0);
        assert_eq!(
            physics::projection(&p, &[c.clone()]).unwrap()[0].discharge_w,
            1000.0
        );
        c.pool_on = true;
        let q = physics::projection(&p, &[c.clone()]).unwrap();
        assert_eq!(q[0].discharge_w, 4000.0);
        assert_eq!(q[0].ev_w, 1380.0);
        p.slots[0].solar_w = 2690.0;
        let q = physics::project_external(&p, &[c]).unwrap();
        assert_eq!(q[0].discharge_w, 2000.0);
    }
}
