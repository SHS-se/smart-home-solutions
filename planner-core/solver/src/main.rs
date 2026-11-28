use std::io::{self, Read, Write};
fn main() {
    let mut input = Vec::new();
    io::stdin()
        .read_to_end(&mut input)
        .expect("read ready problem");
    let output = match std::env::args().nth(1).as_deref() {
        Some("--room") => shs_planner_core::room_heating::plan_json(&input),
        Some("--room-network-search") => {
            shs_planner_core::room_network_search::advance_json(&input)
        }
        Some("--room-network-guidance") => {
            shs_planner_core::room_network_forecast::guidance::advance_json(&input)
        }
        Some("--room-network-forecast") => {
            shs_planner_core::room_network_forecast::advance_json(&input)
        }
        Some("--room-network-finalize") => {
            shs_planner_core::room_network_forecast::finalize_json(&input)
        }
        _ => shs_planner_core::solve_json(&input),
    };
    io::stdout()
        .write_all(&output)
        .expect("write selected result");
}
