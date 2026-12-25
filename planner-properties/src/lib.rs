//! Synthetic homes for the planner's property tests; no home's records.
use proptest::prelude::*;
use shs_planner_core::*;
use shs_planner_models::{
    Battery, CarBattery, Charger, Conversion, Curve, Heater, HeaterState, Response, StandingLoss,
    ThermalStore,
};

/// The search settings production plans with.
#[derive(serde::Deserialize)]
struct Deployed {
    work_grant: u64,
    #[serde(flatten)]
    recipe: Recipe,
}
fn deployed() -> Deployed {
    serde_json::from_str(include_str!("../../planner-core/recipe.json")).expect("search recipe")
}

/// What the weather, the market and the household do in one quarter.
#[derive(Clone, Copy, Debug)]
pub struct Conditions {
    pub base_w: f64,
    pub solar_w: f64,
    pub import_price: f64,
    pub export_price: f64,
    pub ev_available: bool,
}

pub fn conditions() -> impl Strategy<Value = Conditions> {
    (
        0.0..6000.0_f64,
        prop_oneof![2 => Just(0.0), 1 => 0.0..12000.0_f64],
        prop_oneof![8 => 0.0..4.0_f64, 1 => -1.0..0.0_f64, 1 => 4.0..40.0_f64],
        0.0..1.0_f64,
        prop::bool::weighted(0.8),
    )
        .prop_map(
            |(base_w, solar_w, import_price, share, ev_available)| Conditions {
                base_w,
                solar_w,
                import_price,
                export_price: import_price * share,
                ev_available,
            },
        )
}

fn curve() -> impl Strategy<Value = Curve> {
    (0.88..1.0_f64, 0.0..120.0_f64).prop_map(|(gain, overhead_w)| Curve { gain, overhead_w })
}

/// A home with a battery, a car and a pool, over the given number of quarters.
pub fn home(quarters: usize) -> impl Strategy<Value = Problem> {
    let battery = (
        5.0..20.0_f64,
        0.0..0.2_f64,
        0.85..1.0_f64,
        1500.0..8000.0_f64,
        0.9..1.0_f64,
        0.9..1.0_f64,
        (curve(), curve(), curve(), 0.0..90.0_f64),
        0.0..1.0_f64,
    );
    let car = (0.1..0.8_f64, 0.0..0.9_f64, 0.85..1.0_f64);
    let pool = (
        500.0..3000.0_f64,
        3.0..6.0_f64,
        20.0..60.0_f64,
        24.0..31.0_f64,
        prop_oneof![
            Just(HeaterState::OffUnobserved),
            Just(HeaterState::Steady),
            (0.0..7200.0_f64).prop_map(|seconds| HeaterState::Running { seconds }),
        ],
    );
    let limits = (
        6000.0..17000.0_f64,
        3000.0..17000.0_f64,
        any::<bool>(),
        0.0..0.5_f64,
        0.0..3.0_f64,
        0.0..0.5_f64,
    );
    (
        prop::collection::vec(conditions(), quarters),
        battery,
        car,
        pool,
        limits,
        any::<bool>(),
    )
        .prop_map(move |(rows, b, c, h, l, ev_battery_supply_allowed)| {
            let limit_kwh = 48.0;
            Problem {
                abi: 18,
                ev_battery_supply_allowed,
                work_grant: deployed().work_grant,
                recipe: deployed().recipe,
                slots: rows
                    .iter()
                    .enumerate()
                    .map(|(i, row)| slot(i, row))
                    .collect(),
                battery: Some(Battery {
                    capacity_kwh: b.0,
                    min_soc: b.1,
                    max_soc: b.2,
                    charge_max_w: b.3,
                    discharge_max_w: b.3,
                    charge_efficiency: b.4,
                    discharge_efficiency: b.5,
                    conversion: Conversion {
                        revision: "synthetic".into(),
                        grid_charge: b.6 .0,
                        surplus_charge: b.6 .1,
                        discharge: b.6 .2,
                        idle_loss_w: b.6 .3,
                    },
                }),
                car: Some(CarBattery {
                    capacity_kwh: 60.0,
                    kwh_per_km: 0.2,
                    charge_efficiency: c.2,
                }),
                charger: Some(Charger {
                    voltage_v: 230.0,
                    phase_count: 1,
                    min_current_a: 6,
                    max_current_a: 16,
                    current_step_a: 1,
                }),
                pool_store: Some(ThermalStore {
                    capacity_kwh_per_c: h.2,
                    response_time_constant_h: 0.0,
                    loss: StandingLoss::Linear {
                        kw_per_c: 0.1,
                        surroundings_c: None,
                    },
                }),
                heater: Some(Heater {
                    source: None,
                    compressor_w: h.0,
                    auxiliary_w: 200.0,
                    heat_w: h.0 * h.1,
                    response: Response::Steady,
                    reservation: None,
                }),
                initial: Initial {
                    pool_source_depletion_kwh: None,
                    battery_kwh: Some(b.0 * b.7),
                    ev_kwh: Some(60.0 * c.0),
                    pool_c: Some(h.3),
                    pool_pending_heat_kwh: Some(0.0),
                    heater_state: Some(h.4),
                },
                charging_before: ChargingBoundary::default(),
                pool_stop_c: Some(31.5),
                targets: Targets { pool_c: Some(29.0) },
                car_policy: Some(CarPolicy {
                    floor_kwh: limit_kwh * c.1,
                    limit_kwh,
                    breach_permille: vec![None; quarters],
                }),
                limits: Limits {
                    import_w: l.0,
                    export_w: l.1,
                    battery_export_enabled: l.2,
                    battery_export_reserve_kwh: 0.0,
                    battery_export_min_price: 0.0,
                    wear_per_kwh: l.3,
                    pool_start_cost_sek: l.4,
                    ev_change_preference_sek: l.5,
                    battery_change_preference_sek: l.5,
                },
                rules: vec![],
                end_credit: EndCreditTerms {
                    reference_sek_per_kwh: 1.0,
                    battery: Some(StoreTerm {
                        cap: b.0,
                        grid_kwh_per_unit: 1.0,
                    }),
                    pool: Some(StoreTerm {
                        cap: 29.0,
                        grid_kwh_per_unit: h.2 / h.1,
                    }),
                    ev: Some(CarTerm {
                        grid_kwh_per_unit: 1.1,
                        tiers: vec![CarTier {
                            up_to: limit_kwh,
                            sek_per_kwh: 1.5,
                        }],
                    }),
                },
                accepted: None,
                released: None,
                unavailable: None,
                fixed_commands: None,
                locked_through_seconds: 0.0,
            }
        })
}

/// A cheap spell with the car almost full and the battery almost empty, so both
/// fill the connection and the car stops part-way through a quarter.
pub fn topping_up(quarters: usize) -> impl Strategy<Value = Problem> {
    (home(quarters), 0..quarters - 4, 0.05..1.5_f64).prop_map(|(mut p, from, missing)| {
        for (i, s) in p.slots.iter_mut().enumerate() {
            s.import_price = if (from..from + 4).contains(&i) {
                0.1
            } else {
                3.0
            };
            s.export_price = 0.0;
            s.solar_w = 0.0;
            s.base_w *= 0.4;
            s.ev_available = true;
        }
        let battery = p.battery.as_ref().unwrap();
        p.initial.battery_kwh = Some(battery.capacity_kwh * (battery.min_soc + 0.05));
        p.initial.ev_kwh = Some(p.car_policy.as_ref().unwrap().limit_kwh - missing);
        p
    })
}

pub fn slot(i: usize, row: &Conditions) -> Slot {
    Slot {
        battery_export_allowed: None,
        local_month: 7,
        start_seconds: i as f64 * 900.0,
        hours: 0.25,
        base_w: row.base_w,
        base_ev_w: 0.0,
        base_battery_excluded_w: 0.0,
        solar_w: row.solar_w,
        outdoor_c: 15.0,
        import_price: row.import_price,
        export_price: row.export_price,
        published: true,
        ev_available: row.ev_available,
        ev_usage_kw: None,
        ev_current_ceiling_a: None,
        pool_auxiliary_dispatch: None,
    }
}

/// The home as it stands `elapsed` quarters into a plan that ran as forecast,
/// asking for a new plan with the old one's next hour held.
pub fn replan_after(p: &Problem, plan: &Selection, elapsed: usize) -> Problem {
    let mut next = p.clone();
    next.slots = p.slots[elapsed..].to_vec();
    for (i, s) in next.slots.iter_mut().enumerate() {
        s.start_seconds = i as f64 * 900.0;
    }
    next.car_policy.as_mut().unwrap().breach_permille = vec![None; next.slots.len()];
    if elapsed > 0 {
        let q = &plan.quarters[elapsed - 1];
        next.initial = Initial {
            pool_source_depletion_kwh: q.pool_source_depletion_kwh,
            battery_kwh: q.battery_kwh,
            ev_kwh: q.ev_kwh,
            pool_c: q.pool_c,
            pool_pending_heat_kwh: q.pool_pending_heat_kwh,
            heater_state: q.heater_state,
        };
    }
    next.accepted = Some(plan.commands[elapsed..elapsed + 4].to_vec());
    next.locked_through_seconds = 3600.0;
    next
}
