//! Rules every plan must keep, whatever the home, prices and weather.
//! A failure prints the smallest home that breaks the rule.
use proptest::prelude::*;
use proptest::test_runner::RngSeed;
use shs_planner_core::*;
use shs_planner_properties::{conditions, home, replan_after, topping_up};

const QUARTERS: usize = 16;
/// Watts and watt-hours of rounding, never a physical allowance.
const EPS: f64 = 1e-5;

fn solved(p: &Problem) -> Result<Box<Selection>, TestCaseError> {
    match solve(p) {
        Outcome::Selected { selection } => Ok(selection),
        Outcome::Failed { issue } => Err(TestCaseError::fail(format!("no plan: {issue}"))),
    }
}

/// The same homes on every run, so a deploy never fails by chance. Look for new
/// ones with PROPTEST_RNG_SEED and PROPTEST_CASES.
fn config() -> ProptestConfig {
    let mut config = ProptestConfig {
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(2026);
    }
    config
}

/// Every published schedule: the selection and each alternative that can replace it.
fn schedules(s: &Selection) -> Vec<(&[Command], &[Quarter], &Account)> {
    std::iter::once((&s.commands[..], &s.quarters[..], &s.account))
        .chain(
            s.charging_alternatives
                .iter()
                .map(|a| (&a.commands[..], &a.quarters[..], &a.account)),
        )
        .collect()
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn a_plan_stays_within_grid_battery_and_car_limits(p in home(QUARTERS)) {
        let plan = solved(&p)?;
        let b = p.battery.as_ref().unwrap();
        let start = p.initial.battery_kwh.unwrap();
        let (low, high) = ((b.min_soc * b.capacity_kwh).min(start), (b.max_soc * b.capacity_kwh).max(start));
        for (commands, quarters, _) in schedules(&plan) {
            for ((s, c), q) in p.slots.iter().zip(commands).zip(quarters) {
                // Only the house's own uncontrolled load may exceed the import limit.
                let unavoidable = (s.base_w - s.solar_w + b.conversion.idle_loss_w).max(0.0);
                prop_assert!(q.net_w <= p.limits.import_w.max(unavoidable) + EPS, "import {} over {}", q.net_w, p.limits.import_w);
                prop_assert!(-q.net_w <= p.limits.export_w + EPS, "export {}", -q.net_w);
                let kwh = q.battery_kwh.unwrap();
                prop_assert!(kwh >= low - EPS && kwh <= high + EPS, "battery {kwh} outside {low}..{high}");
                prop_assert!(q.charge_dc_w <= b.charge_max_w + EPS && q.discharge_dc_w <= b.discharge_max_w + EPS);
                prop_assert!(s.ev_available || c.ev_amps == 0, "charging an absent car");
                prop_assert!(q.ev_kwh.unwrap() <= p.car_policy.as_ref().unwrap().limit_kwh.max(p.initial.ev_kwh.unwrap()) + EPS);
            }
        }
    }

    #[test]
    fn every_watt_is_counted_once(p in home(QUARTERS)) {
        let plan = solved(&p)?;
        let (b, car) = (p.battery.as_ref().unwrap(), p.car.as_ref().unwrap());
        for (_, quarters, account) in schedules(&plan) {
            let (mut kwh, mut ev, mut cash) = (p.initial.battery_kwh.unwrap(), p.initial.ev_kwh.unwrap(), 0.0);
            for (s, q) in p.slots.iter().zip(quarters) {
                let meter = s.base_w + q.pool_w + q.ev_w + q.battery_idle_w + q.charge_w - q.discharge_w - s.solar_w + q.curtailed_w;
                prop_assert!((q.net_w - meter).abs() < EPS, "meter {} but the loads add up to {meter}", q.net_w);
                prop_assert!((q.pool_w - q.pool_compressor_w - q.pool_auxiliary_w).abs() < EPS);
                kwh += (q.charge_dc_w * b.charge_efficiency - q.discharge_dc_w / b.discharge_efficiency) * s.hours / 1000.0;
                prop_assert!((q.battery_kwh.unwrap() - kwh).abs() < EPS, "battery holds {:?}, flows give {kwh}", q.battery_kwh);
                ev += q.ev_w * s.hours / 1000.0 * car.charge_efficiency;
                prop_assert!((q.ev_kwh.unwrap() - ev).abs() < EPS, "car holds {:?}, flows give {ev}", q.ev_kwh);
                cash += (q.net_w.max(0.0) * s.import_price - (-q.net_w).max(0.0) * s.export_price) * s.hours / 1000.0;
            }
            prop_assert!((account.cash_sek - cash).abs() < EPS, "account {} but the meter costs {cash}", account.cash_sek);
        }
    }

    #[test]
    fn the_published_forecast_is_what_its_commands_do(p in home(QUARTERS)) {
        let plan = solved(&p)?;
        for (commands, quarters, _) in schedules(&plan) {
            match project(&p, commands) {
                ProjectionOutcome::Projected { quarters: again } => prop_assert_eq!(&again[..], quarters),
                ProjectionOutcome::Failed { issue } => prop_assert!(false, "own plan refused: {issue}"),
            }
        }
    }

    /// A rule of ours never fails a plan: some schedule always fits.
    #[test]
    fn topping_up_the_car_in_a_cheap_spell_still_gives_a_plan(p in topping_up(QUARTERS)) {
        solved(&p)?;
    }

    /// A home that ran as forecast gets a new plan from new prices, with the
    /// previous plan's next hour held exactly.
    #[test]
    fn new_prices_never_cost_the_home_its_plan_or_its_held_hour(
        p in home(QUARTERS), elapsed in 0..8_usize, prices in prop::collection::vec(conditions(), QUARTERS),
    ) {
        let first = solved(&p)?;
        let mut next = replan_after(&p, &first, elapsed);
        for (s, row) in next.slots.iter_mut().zip(&prices) {
            (s.import_price, s.export_price) = (row.import_price, row.export_price);
        }
        let second = solved(&next)?;
        for (commands, _, _) in schedules(&second) {
            prop_assert_eq!(&commands[..4], &next.accepted.as_ref().unwrap()[..]);
        }
    }

    /// Weather and household load move too. A held command that no longer fits
    /// may be refused by name, which the TypeScript planner recovers from.
    #[test]
    fn a_changed_forecast_keeps_the_held_hour_or_names_the_conflict(
        p in home(QUARTERS), elapsed in 0..8_usize, rows in prop::collection::vec(conditions(), QUARTERS), late in 0.0..899.0_f64,
    ) {
        let first = solved(&p)?;
        let mut next = replan_after(&p, &first, elapsed);
        for (s, row) in next.slots.iter_mut().zip(&rows) {
            (s.base_w, s.solar_w) = (row.base_w, row.solar_w);
            (s.import_price, s.export_price) = (row.import_price, row.export_price);
            s.start_seconds -= late;
        }
        let held = next.slots.iter().take_while(|s| s.start_seconds < 3600.0).count();
        next.accepted = Some(first.commands[elapsed..elapsed + held].to_vec());
        match solve(&next) {
            Outcome::Selected { selection } => for (commands, _, _) in schedules(&selection) {
                prop_assert_eq!(&commands[..held], &next.accepted.as_ref().unwrap()[..]);
            },
            Outcome::Failed { issue } => prop_assert!(issue.starts_with("committed_command_infeasible:"), "{issue}"),
        }
    }
}
