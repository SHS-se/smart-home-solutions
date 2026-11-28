//! Independent frozen process paths for coupled search, emitted as immutable pages.
use super::*;
use crate::room_network_search::{operator_key, ScenarioHeader, SearchCatalog, SearchPage};
use shs_planner_models::room_network_operator::AffineRoomInterval;

pub const GUIDANCE_REVISION: &str = "coupled-guidance-pages-v3";
const DRAWS: usize = 4;
#[derive(Clone, Deserialize, Serialize)]
pub struct GuidanceWork {
    revision: String,
    identity: String,
    seed: [u32; 2],
    pub cursor: usize,
    draw: usize,
    slot: usize,
    minute: usize,
    needs_scenario: bool,
    path: Option<Path>,
    pending: Option<InitialTrajectory>,
    scenarios: Vec<ScenarioHeader>,
}
#[derive(Deserialize, Serialize)]
pub struct HypothesisRequest {
    node: usize,
    index: usize,
}
#[derive(Serialize)]
pub struct GuidanceAdvanced {
    pub work: GuidanceWork,
    pub complete: bool,
    pub put_pages: Vec<SearchPage>,
    pub requests_hypotheses: Vec<HypothesisRequest>,
    pub catalog: SearchCatalog,
}
#[derive(Deserialize)]
struct Request {
    network: NetworkInput,
    node_headers: Vec<NodeHeader>,
    seed: [u32; 2],
    identity: String,
    work: Option<GuidanceWork>,
    selected_hypotheses: Vec<SelectedHypothesis>,
    max_work: usize,
    max_elapsed_ms: Option<u32>,
}
/// Domain separation belongs to the sampler, never to a caller convention.
fn guidance_seed(seed: [u32; 2]) -> [u32; 2] {
    [seed[0] ^ 0x414e_4345, seed[1] ^ 0x4755_4944]
}
fn advance(request: Request, elapsed_ms: impl Fn() -> f64) -> Result<GuidanceAdvanced, String> {
    if request.max_work == 0
        || request.identity.is_empty()
        || request.node_headers.len() != request.network.nodes.len()
        || request.network.hours.is_empty()
    {
        return Err("Invalid command guidance request".into());
    }
    request.network.validate_fixed_heaters()?;
    let provider = ReplicaProvider::new(request.node_headers, 0, request.selected_hypotheses)?;
    let seed = guidance_seed(request.seed);
    let mut input = Input {
        network: request.network,
        beliefs: provider
            .headers
            .iter()
            .map(NodeHeader::empty_belief)
            .collect(),
        seed,
        identity: request.identity.clone(),
        replicate_count: 4,
        target_trajectories: DRAWS,
        max_minute_steps: request.max_work,
        work: None,
    };
    let mut work = request.work.unwrap_or_else(|| GuidanceWork {
        revision: GUIDANCE_REVISION.into(),
        identity: request.identity.clone(),
        seed,
        cursor: 0,
        draw: 0,
        slot: 0,
        minute: 0,
        needs_scenario: true,
        path: None,
        pending: None,
        scenarios: vec![],
    });
    if work.revision != GUIDANCE_REVISION || work.identity != request.identity || work.seed != seed
    {
        return Err("Command guidance checkpoint identity changed".into());
    }
    let mut spent = 0;
    let mut noise_cache = HashMap::new();
    let mut put_pages = vec![];
    let mut requests_hypotheses = vec![];
    while work.draw < DRAWS && spent < request.max_work {
        if spent > 0
            && request
                .max_elapsed_ms
                .is_some_and(|ms| elapsed_ms() >= f64::from(ms))
        {
            break;
        }
        if work.path.is_none() {
            let Some(beliefs) = provider.selected(seed, work.draw)? else {
                for (node, header) in provider.headers.iter().enumerate() {
                    if let Some(index) = header.index(seed, work.draw, node)? {
                        if !provider.selected.contains_key(&(node, index)) {
                            requests_hypotheses.push(HypothesisRequest { node, index });
                        }
                    }
                }
                break;
            };
            input.beliefs = beliefs;
            let (path, pending) = start_path(&input.draw_context(), work.draw)?;
            work.path = Some(path);
            work.pending = pending;
        }
        let path = work.path.as_mut().unwrap();
        if work.needs_scenario {
            let initial = &path.states[0];
            work.scenarios.push(ScenarioHeader {
                initial_state: initial
                    .temperatures
                    .iter()
                    .chain(&initial.heat)
                    .copied()
                    .collect(),
                weight: path.weight / DRAWS as f64,
                operator_prefix: format!("{}/guidance/{}", request.identity, work.scenarios.len()),
            });
            work.needs_scenario = false;
        }
        let steps = (input.network.hours[work.slot] * 60.).ceil() as usize;
        if steps > 0 {
            let prepared = innovations(
                &input.draw_context(),
                path,
                work.draw,
                work.slot,
                work.minute,
                &mut noise_cache,
                (request.max_work - spent).min(64),
            )?;
            spent += prepared.work;
            work.cursor += prepared.work;
            let Some(minute) = prepared.minute else {
                continue;
            };
            path.quarter_rates.push(minute.rates);
            path.quarter_noise.push(minute.noise);
        }
        spent += 1;
        work.cursor += 1;
        work.minute += 1;
        if work.minute >= steps {
            let nodes: Vec<_> = input
                .network
                .nodes
                .iter()
                .enumerate()
                .map(|(n, node)| shs_planner_models::room_network::Node {
                    key: node.key.clone(),
                    start_c: node.start_c,
                    start_stored_heat_c: node.start_stored_heat_c,
                    outdoor_per_h: node.outdoor_per_h,
                    lag_h: node.lag_h,
                    gain_c_per_wh: vec![node.gain_c_per_wh[work.slot]],
                    forcing_c_per_h: vec![node.forcing_c_per_h[work.slot]],
                    legacy_steps: node
                        .legacy_steps
                        .as_ref()
                        .map(|legacy| vec![legacy[work.slot].clone()]),
                    incoming: node
                        .incoming
                        .iter()
                        .enumerate()
                        .map(|(e, edge)| shs_planner_models::room_network::Edge {
                            node: edge.node,
                            rates: vec![path
                                .quarter_rates
                                .iter()
                                .map(|rates| rates[n][e])
                                .collect()],
                        })
                        .collect(),
                })
                .collect();
            let operator = AffineRoomInterval::compile_with_innovations(
                &nodes,
                0,
                input.network.hours[work.slot],
                &path.quarter_noise,
            )
            .map_err(|error| error.to_string())?;
            let key = operator_key(&work.scenarios.last().unwrap().operator_prefix, work.slot);
            put_pages.push(SearchPage {
                key,
                value: serde_json::to_value(
                    operator.endpoint_operator().map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?,
            });
            path.quarter_rates.clear();
            path.quarter_noise.clear();
            work.slot += 1;
            work.minute = 0;
            if work.slot == input.network.hours.len() {
                work.slot = 0;
                work.path = work
                    .pending
                    .take()
                    .map(|initial| path_from_initial(&input.draw_context(), initial));
                work.needs_scenario = true;
                if work.path.is_none() {
                    work.draw += 1;
                }
            }
        }
    }
    let catalog = SearchCatalog {
        identity: request.identity,
        scenarios: work.scenarios.clone(),
    };
    Ok(GuidanceAdvanced {
        complete: work.draw == DRAWS,
        work,
        put_pages,
        requests_hypotheses,
        catalog,
    })
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Outcome {
    Advanced { result: Box<GuidanceAdvanced> },
    Failed { issue: String },
}
pub fn advance_json(bytes: &[u8]) -> Vec<u8> {
    let elapsed_ms = slice_clock();
    let result = serde_json::from_slice::<Request>(bytes)
        .map_err(|e| e.to_string())
        .and_then(|request| advance(request, elapsed_ms));
    serde_json::to_vec(&match result {
        Ok(result) => Outcome::Advanced {
            result: Box::new(result),
        },
        Err(issue) => Outcome::Failed { issue },
    })
    .expect("finite command guidance")
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::room_network::FixedHeater;
    use shs_planner_models::room_network::{Edge, Node};

    fn input() -> Input {
        // Synthetic coupled plant, independent of all household captures.
        let nodes = (0..2)
            .map(|i| Node {
                key: format!("synthetic-guidance-{i}"),
                start_c: 19. + i as f64,
                start_stored_heat_c: 0.1,
                outdoor_per_h: 0.08,
                gain_c_per_wh: vec![0.003; 3],
                lag_h: 0.4,
                forcing_c_per_h: vec![0.4; 3],
                incoming: vec![Edge {
                    node: 1 - i,
                    rates: vec![vec![0.3; 15]; 3],
                }],
                legacy_steps: None,
            })
            .collect();
        let beliefs = (0..2)
            .map(|i| NodeBelief {
                hypotheses: vec![Hypothesis {
                    log_weight: 0.,
                    incoming: vec![Dynamics::LogOu {
                        from: 1 - i,
                        mean_log_per_h: 0.3_f64.ln(),
                        reversion_per_h: 0.5,
                        stationary_variance: 0.2,
                    }],
                    posterior: Posterior {
                        temperature_c: 19. + i as f64,
                        log_rates: vec![0.3_f64.ln()],
                        log_centers: Some(vec![0.3_f64.ln()]),
                        covariance: vec![
                            vec![0.02, 0., -0.01, 0.],
                            vec![0., 0., 0., 0.],
                            vec![-0.01, 0., 0.08, 0.],
                            vec![0., 0., 0., 0.02],
                        ],
                    },
                    hazards: Some(vec![Hazard {
                        shape: 1.2,
                        rate_h: 2.,
                    }]),
                }],
                thermal_noise_c2_per_h: 0.004,
                bounded_thermal: false,
                reset_priors: Some(vec![ResetPrior {
                    from: 1 - i,
                    center_mean: 0.3_f64.ln(),
                    center_variance: 0.1,
                    log_reversion_mean: 0.5_f64.ln(),
                    log_reversion_sd: 0.2,
                    stationary_variance_scale: 0.1,
                    constant_probability: 0.3,
                }]),
            })
            .collect();
        Input {
            network: NetworkInput {
                nodes,
                fixed_heaters: vec![
                    FixedHeater {
                        node: 0,
                        watts: vec![600., 0., 0.],
                    },
                    FixedHeater {
                        node: 1,
                        watts: vec![0., 0., 400.],
                    },
                ],
                rooms: vec![],
                stage: 0,
                hours: vec![0.25, 0., 0.25],
                headroom_w: vec![2000.; 3],
                import_sek_per_kwh: vec![1.; 3],
                export_sek_per_kwh: vec![0.; 3],
                surplus_w: vec![0.; 3],
                accepted: Some(vec![]),
                literal: Some(vec![]),
            },
            beliefs,
            seed: [419, 907],
            identity: "synthetic-guidance".into(),
            replicate_count: 4,
            target_trajectories: 4,
            max_minute_steps: 1_000_000,
            work: None,
        }
    }
    fn request(input: Input, partition: usize, work: Option<GuidanceWork>) -> Request {
        let node_headers = input
            .beliefs
            .iter()
            .cloned()
            .map(|belief| node_header(belief).unwrap())
            .collect();
        let selected_hypotheses = input
            .beliefs
            .iter()
            .enumerate()
            .flat_map(|(node, belief)| {
                belief
                    .hypotheses
                    .iter()
                    .enumerate()
                    .map(move |(index, h)| SelectedHypothesis {
                        node,
                        index,
                        json: serde_json::to_string(h).unwrap(),
                    })
            })
            .collect();
        Request {
            network: input.network,
            node_headers,
            seed: input.seed,
            identity: input.identity,
            work,
            selected_hypotheses,
            max_work: partition,
            max_elapsed_ms: None,
        }
    }
    fn run(partition: usize) -> GuidanceAdvanced {
        let mut work = None;
        let mut pages = std::collections::BTreeMap::new();
        loop {
            let mut result = advance(request(input(), partition, work), || 0.).unwrap();
            for page in result.put_pages.drain(..) {
                pages.insert(page.key, page.value);
            }
            assert!(result.requests_hypotheses.is_empty());
            if result.complete {
                result.put_pages = pages
                    .into_iter()
                    .map(|(key, value)| SearchPage { key, value })
                    .collect();
                return result;
            }
            work =
                Some(serde_json::from_slice(&serde_json::to_vec(&result.work).unwrap()).unwrap());
        }
    }
    #[test]
    fn frozen_guidance_matches_authoritative_weighted_forecast() {
        let guided = run(1_000_000);
        assert_eq!(guided.work.scenarios.len(), 8);
        assert!((guided.work.scenarios.iter().map(|s| s.weight).sum::<f64>() - 1.).abs() < 1e-12);
        let mut certification = input();
        certification.seed = guidance_seed(certification.seed);
        let replay = super::super::advance(certification).unwrap();
        assert!(replay.reached_target);
        let totals = replay.statistics.unwrap().total;
        let means = &totals[..6];
        let mut expected = [0.; 6];
        for scenario in &guided.work.scenarios {
            let mut state = scenario.initial_state.clone();
            for slot in 0..3 {
                let key = operator_key(&scenario.operator_prefix, slot);
                let page = guided.put_pages.iter().find(|p| p.key == key).unwrap();
                let operator: shs_planner_models::room_network_operator::AffineRoomEndpoint =
                    serde_json::from_value(page.value.clone()).unwrap();
                let watts = if slot == 0 {
                    vec![600., 0.]
                } else if slot == 2 {
                    vec![0., 400.]
                } else {
                    vec![0., 0.]
                };
                state = operator.advance(&state, &watts);
                for node in 0..2 {
                    expected[node * 3 + slot] += scenario.weight * state[node];
                }
            }
        }
        for (a, b) in expected.iter().zip(means) {
            let b = b / 4.;
            assert!((a - b).abs() < 1e-10, "{a} != {b}");
        }
    }
    #[test]
    fn guidance_and_certification_have_distinct_frozen_domains() {
        let input = input();
        let guided = run(1_000_000);
        let (certification, _) = start_path(&input.draw_context(), 0).unwrap();
        assert_ne!(
            guided.work.scenarios[0].initial_state[..2],
            certification.states[0].temperatures
        );
        assert_ne!(guided.work.seed, input.seed);
        assert_eq!(guided.work.seed, guidance_seed(input.seed));
    }
    #[test]
    fn guidance_sampling_and_reset_strata_are_partition_invariant() {
        let once = run(1_000_000);
        let split = run(1);
        assert_eq!(
            serde_json::to_value(&once.work).unwrap(),
            serde_json::to_value(&split.work).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&once.put_pages).unwrap(),
            serde_json::to_value(&split.put_pages).unwrap()
        );
    }
    #[test]
    fn guidance_requests_only_missing_records_and_keeps_matrices_outside_checkpoint() {
        let mut first = request(input(), 1_000_000, None);
        first.selected_hypotheses.clear();
        let first = advance(first, || 0.).unwrap();
        assert_eq!(first.requests_hypotheses.len(), 2);
        assert!(first.put_pages.is_empty());
        let resumed = advance(request(input(), 1_000_000, Some(first.work)), || 0.).unwrap();
        assert!(resumed.complete);
        assert_eq!(resumed.put_pages.len(), 24);
        let wire = serde_json::to_string(&resumed.work).unwrap();
        assert!(!wire.contains("endpoint"));
        assert!(!wire.contains("operators"));
        let mut stale = request(input(), 1, Some(resumed.work));
        stale.identity = "other-capture".into();
        assert!(advance(stale, || 0.).is_err());
    }
}
