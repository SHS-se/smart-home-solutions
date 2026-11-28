//! Affine quarter operators compiled from the authoritative minute integrator.
//!
//! State coordinates are all temperatures followed by all stored-heat states.
//! Means retain the replay kernel's minute trapezoids and fast-memory correction.
use crate::room_network::{advance_cached, Edge, NetworkInterval, NetworkKernels, Node};
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Clone, Debug, PartialEq)]
pub enum RoomIntervalError {
    InvalidHours,
    InvalidNode { node: usize, field: &'static str },
    InvalidInnovationDimensions,
    NonFiniteInnovation { minute: usize, node: usize },
    NonFiniteOperator,
    InvalidOperatorDimensions,
    InvalidEndpointStructure,
}
impl fmt::Display for RoomIntervalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidHours => {
                write!(f, "Room interval duration must be finite and nonnegative")
            }
            Self::InvalidNode { node, field } => {
                write!(f, "Invalid room interval node {node}: {field}")
            }
            Self::InvalidInnovationDimensions => {
                write!(f, "Room innovations must match the minute/node dimensions")
            }
            Self::NonFiniteInnovation { minute, node } => write!(
                f,
                "Nonfinite room innovation at minute {minute}, node {node}"
            ),
            Self::NonFiniteOperator => write!(f, "Room interval operator is not finite"),
            Self::InvalidOperatorDimensions => write!(
                f,
                "Room interval operator dimensions do not match its nodes"
            ),
            Self::InvalidEndpointStructure => write!(
                f,
                "Stored-heat endpoint is not local to its own heat and power"
            ),
        }
    }
}
impl std::error::Error for RoomIntervalError {}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AffineRoomInterval {
    nodes: usize,
    // Row-major maps from [temperature, stored heat, watts] to endpoints/means.
    #[serde(with = "crate::packed_f64")]
    endpoint: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    mean: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    endpoint_offset: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    mean_offset: Vec<f64>,
}

/// Exact endpoint-only transport derived from the authoritative affine interval.
/// Stored heat is local to its own previous heat and electrical input, so the
/// lower endpoint block needs two diagonal vectors instead of three dense maps.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AffineRoomEndpoint {
    nodes: usize,
    #[serde(with = "crate::packed_f64")]
    temperature: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    heat_carry: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    heat_gain: Vec<f64>,
    #[serde(with = "crate::packed_f64")]
    offset: Vec<f64>,
}

impl AffineRoomEndpoint {
    pub fn dimension(&self) -> usize {
        self.nodes
    }
    pub fn state_dimension(&self) -> usize {
        2 * self.nodes
    }
    pub fn payload_bytes(&self) -> usize {
        (self.temperature.len() + self.heat_carry.len() + self.heat_gain.len() + self.offset.len())
            * 8
    }
    pub fn validate(&self) -> Result<(), RoomIntervalError> {
        let n = self.nodes;
        let dense = n
            .checked_mul(n)
            .and_then(|v| v.checked_mul(3))
            .ok_or(RoomIntervalError::InvalidOperatorDimensions)?;
        let state = n
            .checked_mul(2)
            .ok_or(RoomIntervalError::InvalidOperatorDimensions)?;
        if self.temperature.len() != dense
            || self.heat_carry.len() != n
            || self.heat_gain.len() != n
            || self.offset.len() != state
        {
            return Err(RoomIntervalError::InvalidOperatorDimensions);
        }
        if self
            .temperature
            .iter()
            .chain(&self.heat_carry)
            .chain(&self.heat_gain)
            .chain(&self.offset)
            .any(|v| !v.is_finite())
        {
            return Err(RoomIntervalError::NonFiniteOperator);
        }
        Ok(())
    }
    pub fn advance(&self, state: &[f64], watts: &[f64]) -> Vec<f64> {
        assert_eq!(state.len(), self.state_dimension());
        assert_eq!(watts.len(), self.nodes);
        let n = self.nodes;
        let width = 3 * n;
        let value: Vec<_> = state.iter().chain(watts).copied().collect();
        let mut endpoint = vec![0.; 2 * n];
        for i in 0..n {
            endpoint[i] = self.offset[i]
                + value
                    .iter()
                    .enumerate()
                    .map(|(j, v)| self.temperature[i * width + j] * v)
                    .sum::<f64>();
            endpoint[n + i] = self.offset[n + i]
                + (self.heat_carry[i] * state[n + i] + self.heat_gain[i] * watts[i]);
        }
        endpoint
    }
    pub fn pullback(&self, end_cost: &[f64]) -> (Vec<f64>, Vec<f64>) {
        assert_eq!(end_cost.len(), self.state_dimension());
        let n = self.nodes;
        let width = 3 * n;
        let mut gradient = vec![0.; width];
        for (row, cost) in end_cost[..n].iter().enumerate() {
            for (column, value) in gradient.iter_mut().enumerate() {
                *value += cost * self.temperature[row * width + column];
            }
        }
        for i in 0..n {
            gradient[n + i] += end_cost[n + i] * self.heat_carry[i];
            gradient[2 * n + i] += end_cost[n + i] * self.heat_gain[i];
        }
        let input = gradient.split_off(2 * n);
        (gradient, input)
    }
}

impl AffineRoomInterval {
    pub fn endpoint_operator(&self) -> Result<AffineRoomEndpoint, RoomIntervalError> {
        let n = self.nodes;
        let width = n
            .checked_mul(3)
            .ok_or(RoomIntervalError::InvalidOperatorDimensions)?;
        let rows = n
            .checked_mul(2)
            .ok_or(RoomIntervalError::InvalidOperatorDimensions)?;
        if self.endpoint.len()
            != rows
                .checked_mul(width)
                .ok_or(RoomIntervalError::InvalidOperatorDimensions)?
            || self.endpoint_offset.len() != rows
        {
            return Err(RoomIntervalError::InvalidOperatorDimensions);
        }
        let mut carry = vec![0.; n];
        let mut gain = vec![0.; n];
        for i in 0..n {
            for column in 0..width {
                let v = self.endpoint[(n + i) * width + column];
                if column == n + i {
                    carry[i] = v;
                } else if column == 2 * n + i {
                    gain[i] = v;
                } else if v != 0. {
                    return Err(RoomIntervalError::InvalidEndpointStructure);
                }
            }
        }
        let result = AffineRoomEndpoint {
            nodes: n,
            temperature: self.endpoint[..n * width].to_vec(),
            heat_carry: carry,
            heat_gain: gain,
            offset: self.endpoint_offset.clone(),
        };
        result.validate()?;
        Ok(result)
    }
    pub fn compile(nodes: &[Node], slot: usize, hours: f64) -> Result<Self, RoomIntervalError> {
        Self::compile_with_innovations(nodes, slot, hours, &[])
    }

    /// Innovations are minute-major temperature increments, applied after each
    /// exact drift and before its final half-trapezoid, as in command replay.
    /// An empty array denotes a path with no thermal innovations.
    pub fn compile_with_innovations(
        nodes: &[Node],
        slot: usize,
        hours: f64,
        minute_noise: &[Vec<f64>],
    ) -> Result<Self, RoomIntervalError> {
        if !hours.is_finite() || hours < 0. || !(hours * 60.).is_finite() {
            return Err(RoomIntervalError::InvalidHours);
        }
        let n = nodes.len();
        let steps = (hours * 60.).ceil() as usize;
        if !minute_noise.is_empty() {
            if minute_noise.len() != steps || minute_noise.iter().any(|noise| noise.len() != n) {
                return Err(RoomIntervalError::InvalidInnovationDimensions);
            }
            for (minute, noise) in minute_noise.iter().enumerate() {
                if let Some(node) = noise.iter().position(|value| !value.is_finite()) {
                    return Err(RoomIntervalError::NonFiniteInnovation { minute, node });
                }
            }
        }
        if steps == 0 {
            let mut endpoint = vec![0.; 2 * n * 3 * n];
            let mut mean = vec![0.; n * 3 * n];
            for i in 0..2 * n {
                endpoint[i * 3 * n + i] = 1.;
            }
            for i in 0..n {
                mean[i * 3 * n + i] = 1.;
            }
            return Ok(Self {
                nodes: n,
                endpoint,
                mean,
                endpoint_offset: vec![0.; 2 * n],
                mean_offset: vec![0.; n],
            });
        }
        validate(nodes, slot, steps)?;
        // Only the active interval belongs in compilation. Cloning all nominal
        // minute-rate arrays here would repeatedly copy the entire horizon.
        let local: Vec<_> = nodes
            .iter()
            .map(|node| Node {
                key: node.key.clone(),
                start_c: node.start_c,
                start_stored_heat_c: node.start_stored_heat_c,
                outdoor_per_h: node.outdoor_per_h,
                lag_h: node.lag_h,
                gain_c_per_wh: vec![node.gain_c_per_wh[slot]],
                forcing_c_per_h: vec![node.forcing_c_per_h[slot]],
                incoming: node
                    .incoming
                    .iter()
                    .map(|edge| Edge {
                        node: edge.node,
                        rates: vec![if edge.rates.len() == 1 && edge.rates[0].len() == 1 {
                            edge.rates[0].clone()
                        } else {
                            edge.rates[slot][..steps].to_vec()
                        }],
                    })
                    .collect(),
                legacy_steps: node
                    .legacy_steps
                    .as_ref()
                    .map(|legacy| vec![legacy[slot].clone()]),
            })
            .collect();
        let mut homogeneous = local.clone();
        for node in &mut homogeneous {
            node.forcing_c_per_h.fill(0.);
            if let Some(legacy) = &mut node.legacy_steps {
                for interval in legacy {
                    interval.step.offset_c = 0.;
                }
            }
        }
        let mut kernels = NetworkKernels::default();
        let (endpoint_offset, mean_offset) = replay_with_innovations(
            &local,
            0,
            hours,
            &vec![0.; 3 * n],
            &mut kernels,
            minute_noise,
        );
        let mut result = Self {
            nodes: n,
            endpoint: vec![0.; 2 * n * 3 * n],
            mean: vec![0.; n * 3 * n],
            endpoint_offset,
            mean_offset,
        };
        let mut basis = vec![0.; 3 * n];
        for column in 0..basis.len() {
            basis[column] = 1.;
            let (endpoint, mean) = replay(&homogeneous, 0, hours, &basis, &mut kernels);
            for (row, value) in endpoint.into_iter().enumerate() {
                result.endpoint[row * 3 * n + column] = value;
            }
            for (row, value) in mean.into_iter().enumerate() {
                result.mean[row * 3 * n + column] = value;
            }
            basis[column] = 0.;
        }
        if result
            .endpoint
            .iter()
            .chain(&result.mean)
            .chain(&result.endpoint_offset)
            .chain(&result.mean_offset)
            .any(|v| !v.is_finite())
        {
            return Err(RoomIntervalError::NonFiniteOperator);
        }
        Ok(result)
    }

    /// Number of thermal nodes; state vectors have twice this length.
    pub fn dimension(&self) -> usize {
        self.nodes
    }
    pub fn state_dimension(&self) -> usize {
        2 * self.nodes
    }

    /// Apply constant electrical input through the complete simultaneous network.
    /// Dimensions are an internal invariant established when the problem is parsed.
    pub fn advance(&self, state: &[f64], watts: &[f64]) -> (Vec<f64>, Vec<f64>) {
        assert_eq!(state.len(), self.state_dimension());
        assert_eq!(watts.len(), self.dimension());
        let value: Vec<_> = state.iter().chain(watts).copied().collect();
        (
            self.apply(&self.endpoint, &self.endpoint_offset, &value),
            self.apply(&self.mean, &self.mean_offset, &value),
        )
    }

    /// Exact transpose of the compiled endpoint/mean maps; offsets have no derivative.
    pub fn pullback(&self, end_cost: &[f64], mean_cost: &[f64]) -> (Vec<f64>, Vec<f64>) {
        assert_eq!(end_cost.len(), self.state_dimension());
        assert_eq!(mean_cost.len(), self.dimension());
        let width = 3 * self.nodes;
        let mut gradient = vec![0.; width];
        for (row, cost) in end_cost.iter().enumerate() {
            for (column, value) in gradient.iter_mut().enumerate() {
                *value += cost * self.endpoint[row * width + column];
            }
        }
        for (row, cost) in mean_cost.iter().enumerate() {
            for (column, value) in gradient.iter_mut().enumerate() {
                *value += cost * self.mean[row * width + column];
            }
        }
        let input = gradient.split_off(2 * self.nodes);
        (gradient, input)
    }

    fn apply(&self, matrix: &[f64], offset: &[f64], value: &[f64]) -> Vec<f64> {
        offset
            .iter()
            .enumerate()
            .map(|(row, initial)| {
                initial
                    + value
                        .iter()
                        .enumerate()
                        .map(|(column, v)| matrix[row * value.len() + column] * v)
                        .sum::<f64>()
            })
            .collect()
    }
}

fn validate(nodes: &[Node], slot: usize, steps: usize) -> Result<(), RoomIntervalError> {
    for (i, node) in nodes.iter().enumerate() {
        let error = |field| RoomIntervalError::InvalidNode { node: i, field };
        if !node.outdoor_per_h.is_finite()
            || node.outdoor_per_h < 0.
            || !node.lag_h.is_finite()
            || node.lag_h < 0.
        {
            return Err(error("thermal coefficients"));
        }
        if !node.gain_c_per_wh.get(slot).is_some_and(|v| v.is_finite())
            || !node
                .forcing_c_per_h
                .get(slot)
                .is_some_and(|v| v.is_finite())
        {
            return Err(error("slot forcing/gain"));
        }
        for edge in &node.incoming {
            if edge.node >= nodes.len() {
                return Err(error("peer index"));
            }
            let rates = if edge.rates.len() == 1 && edge.rates[0].len() == 1 {
                &edge.rates[0][..]
            } else {
                let Some(rates) = edge.rates.get(slot) else {
                    return Err(error("slot rates"));
                };
                if rates.len() < steps {
                    return Err(error("minute rates"));
                }
                &rates[..steps]
            };
            if rates.iter().any(|v| !v.is_finite() || *v < 0.) {
                return Err(error("exchange rates"));
            }
        }
        if let Some(legacy) = &node.legacy_steps {
            let Some(interval) = legacy.get(slot) else {
                return Err(error("legacy slot"));
            };
            let t = &interval.step;
            if [
                t.decay,
                t.offset_c,
                t.stored_heat_release,
                t.gain_c_per_w,
                t.stored_heat_gain_c_per_w,
                t.carry,
            ]
            .iter()
            .any(|v| !v.is_finite())
                || interval.memory_scale.is_some_and(|v| !v.is_finite())
            {
                return Err(error("legacy transition"));
            }
        }
    }
    Ok(())
}

fn replay(
    nodes: &[Node],
    slot: usize,
    hours: f64,
    value: &[f64],
    kernels: &mut NetworkKernels,
) -> (Vec<f64>, Vec<f64>) {
    replay_with_innovations(nodes, slot, hours, value, kernels, &[])
}

fn replay_with_innovations(
    nodes: &[Node],
    slot: usize,
    hours: f64,
    value: &[f64],
    kernels: &mut NetworkKernels,
    minute_noise: &[Vec<f64>],
) -> (Vec<f64>, Vec<f64>) {
    let n = nodes.len();
    let mut temperatures = value[..n].to_vec();
    let mut heat = value[n..2 * n].to_vec();
    let watts = &value[2 * n..];
    let steps = (hours * 60.).ceil() as usize;
    let mut means = vec![0.; n];
    for minute in 0..steps {
        let dt = hours / steps as f64;
        for (mean, temperature) in means.iter_mut().zip(&temperatures) {
            *mean += temperature * 0.5 * dt;
        }
        let correction = advance_cached(
            nodes,
            NetworkInterval {
                slot,
                step: minute,
                hours: dt,
            },
            &mut temperatures,
            &mut heat,
            watts,
            kernels,
        );
        for (i, mean) in means.iter_mut().enumerate() {
            if let Some(noise) = minute_noise.get(minute) {
                temperatures[i] += noise[i];
            }
            *mean += temperatures[i] * 0.5 * dt + correction.get(i).copied().unwrap_or(0.);
        }
    }
    if hours > 0. {
        for mean in &mut means {
            *mean /= hours;
        }
    } else {
        means.clone_from(&temperatures);
    }
    temperatures.extend(heat);
    (temperatures, means)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::room::Transition;
    use crate::room_network::{Edge, LegacyStep};

    // Independently synthetic plants; no captured household coefficients/data.
    fn node(index: usize) -> Node {
        Node {
            key: format!("synthetic-{index}"),
            start_c: 0.,
            start_stored_heat_c: 0.,
            outdoor_per_h: 0.,
            lag_h: 0.,
            gain_c_per_wh: vec![0.001],
            forcing_c_per_h: vec![0.],
            incoming: vec![],
            legacy_steps: None,
        }
    }
    fn near(actual: &[f64], expected: &[f64], tolerance: f64) {
        assert_eq!(actual.len(), expected.len());
        for (a, b) in actual.iter().zip(expected) {
            assert!((a - b).abs() <= tolerance, "{a} != {b}");
        }
    }
    #[test]
    fn delayed_heat_matches_closed_endpoint_and_replay_mean_convention() {
        let mut room = node(0);
        room.lag_h = 2.;
        let op = AffineRoomInterval::compile(&[room], 0, 0.25).unwrap();
        let (end, mean) = op.advance(&[20., 0.], &[1000.]);
        let decay = (-0.25_f64 / 2.).exp();
        near(
            &end,
            &[20. + 0.25 - 2. * (1. - decay), 2. * (1. - decay)],
            1e-12,
        );
        let dt = 1. / 60.;
        let trapezoid = dt / 0.25
            * (0.5 * (1. + decay) + (1..15).map(|i| (-(i as f64) * dt / 2.).exp()).sum::<f64>());
        near(&mean, &[20. + 0.125 - 2. + 2. * trapezoid], 1e-12);
    }
    #[test]
    fn heater_to_peer_to_self_return_matches_coupled_closed_solution() {
        let mut rooms = vec![node(0), node(1)];
        for (i, room) in rooms.iter_mut().enumerate() {
            room.incoming = vec![Edge {
                node: 1 - i,
                rates: vec![vec![3.]],
            }];
        }
        let op = AffineRoomInterval::compile(&rooms, 0, 0.25).unwrap();
        let (end, _) = op.advance(&[20., 20., 0., 0.], &[1000., 0.]);
        let difference = -(-1.5_f64).exp_m1() / 6.;
        near(
            &end,
            &[
                20. + (0.25 + difference) / 2.,
                20. + (0.25 - difference) / 2.,
                0.,
                0.,
            ],
            1e-12,
        );
        let frozen_peer = 20. + -(-0.75_f64).exp_m1() / 3.;
        assert!(end[0] > frozen_peer);
        let (_, watts) = op.pullback(&[1., 0., 0., 0.], &[0., 0.]);
        assert!(watts[1] > 0.);
    }
    fn heterogeneous(stiff: bool) -> Vec<Node> {
        (0..3)
            .map(|i| {
                let mut room = node(i);
                room.outdoor_per_h = [0.3, 0.1, 0.2][i];
                room.lag_h = [1e-10, 0.5, 0.][i];
                room.forcing_c_per_h[0] = [-3., 2., -4.][i];
                room.incoming = vec![Edge {
                    node: (i + 1) % 3,
                    rates: vec![(0..15)
                        .map(|m| {
                            (if stiff { 1500. } else { 0.2 })
                                * (1. + i as f64 * 0.1 + m as f64 * 0.01)
                        })
                        .collect()],
                }];
                room
            })
            .collect()
    }
    #[test]
    fn heterogeneous_stiff_operator_matches_authoritative_replay_and_transpose() {
        for stiff in [false, true] {
            let rooms = heterogeneous(stiff);
            let op = AffineRoomInterval::compile(&rooms, 0, 0.25).unwrap();
            let state = [19., 23., 17., 0.01, 0.2, 0.];
            let watts = [700., 300., 100.];
            let mut value = state.to_vec();
            value.extend(watts);
            let expected = replay(&rooms, 0, 0.25, &value, &mut NetworkKernels::default());
            let actual = op.advance(&state, &watts);
            near(&actual.0, &expected.0, 2e-10);
            near(&actual.1, &expected.1, 2e-10);
            let end_cost = [0.7, -0.1, 0.4, 0.2, 0.1, -0.2];
            let mean_cost = [0.3, -0.4, 0.8];
            let (mut gradient, input_gradient) = op.pullback(&end_cost, &mean_cost);
            gradient.extend(input_gradient);
            let objective = |value: &[f64]| {
                let (end, mean) = replay(&rooms, 0, 0.25, value, &mut NetworkKernels::default());
                end.iter().zip(end_cost).map(|(v, c)| v * c).sum::<f64>()
                    + mean.iter().zip(mean_cost).map(|(v, c)| v * c).sum::<f64>()
            };
            for i in 0..value.len() {
                let delta = 1e-3;
                value[i] += delta;
                let plus = objective(&value);
                value[i] -= 2. * delta;
                let minus = objective(&value);
                value[i] += delta;
                assert!((gradient[i] - (plus - minus) / (2. * delta)).abs() < 2e-7);
            }
            let decoded: AffineRoomInterval =
                serde_json::from_str(&serde_json::to_string(&op).unwrap()).unwrap();
            let roundtrip = decoded.advance(&state, &watts);
            near(&roundtrip.0, &actual.0, 1e-12);
            near(&roundtrip.1, &actual.1, 1e-12);
        }
    }

    #[test]
    fn compact_endpoint_preserves_exact_delayed_and_stiff_maps_and_transposes() {
        for stiff in [false, true] {
            let rooms = heterogeneous(stiff);
            let noise: Vec<_> = (0..15).map(|m| vec![0.01 * (m as f64).sin(); 3]).collect();
            let full =
                AffineRoomInterval::compile_with_innovations(&rooms, 0, 0.25, &noise).unwrap();
            let compact = full.endpoint_operator().unwrap();
            let state = [19., 23., 17., 0.01, 0.2, 0.];
            let watts = [700., 300., 100.];
            assert_eq!(
                compact.advance(&state, &watts),
                full.advance(&state, &watts).0
            );
            let cost = [0.7, -0.1, 0.4, 0.2, 0.1, -0.2];
            assert_eq!(compact.pullback(&cost), full.pullback(&cost, &[0.; 3]));
            let decoded: AffineRoomEndpoint =
                serde_json::from_slice(&serde_json::to_vec(&compact).unwrap()).unwrap();
            decoded.validate().unwrap();
            assert_eq!(
                decoded.advance(&state, &watts),
                compact.advance(&state, &watts)
            );
            assert!(compact.payload_bytes() < 9 * 3 * 3 * 8);
            let mut invalid = serde_json::to_value(&compact).unwrap();
            invalid["temperature"] = serde_json::json!("");
            let invalid: AffineRoomEndpoint = serde_json::from_value(invalid).unwrap();
            assert_eq!(
                invalid.validate(),
                Err(RoomIntervalError::InvalidOperatorDimensions)
            );
        }
    }
    #[test]
    fn legacy_offset_and_first_minute_memory_scale_are_preserved() {
        let mut room = node(0);
        room.legacy_steps = Some(vec![LegacyStep {
            step: Transition {
                decay: 0.98,
                offset_c: -0.1,
                stored_heat_release: 0.05,
                gain_c_per_w: 0.0001,
                stored_heat_gain_c_per_w: 0.0002,
                carry: 0.9,
            },
            memory_scale: Some(0.4),
        }]);
        let op = AffineRoomInterval::compile(&[room.clone()], 0, 0.25).unwrap();
        let (mut temperature, mut heat, mut integral) = (21., 0.3, 0.);
        for minute in 0..15 {
            if minute == 0 {
                heat *= 0.4;
            }
            let next = 0.98 * temperature - 0.1 + 0.05 * heat + 0.0001 * 200.;
            heat = 0.9 * heat + 0.0002 * 200.;
            integral += (temperature + next) * 0.5 / 15.;
            temperature = next;
        }
        let (end, mean) = op.advance(&[21., 0.3], &[200.]);
        near(&end, &[temperature, heat], 1e-12);
        near(&mean, &[integral], 1e-12);
        let zero = AffineRoomInterval::compile(&[room], 99, 0.).unwrap();
        let (end, mean) = zero.advance(&[21., 0.3], &[200.]);
        near(&end, &[21., 0.3], 0.);
        near(&mean, &[21.], 0.);
    }
    #[test]
    fn malformed_external_dimensions_fail_with_typed_error() {
        assert_eq!(
            AffineRoomInterval::compile(&[node(0)], 1, 0.25).unwrap_err(),
            RoomIntervalError::InvalidNode {
                node: 0,
                field: "slot forcing/gain"
            }
        );
        assert_eq!(
            AffineRoomInterval::compile(&[node(0)], 0, f64::NAN).unwrap_err(),
            RoomIntervalError::InvalidHours
        );
    }
    #[test]
    fn compilation_selects_only_the_requested_interval() {
        let mut rooms = heterogeneous(false);
        for room in &mut rooms {
            room.gain_c_per_wh.insert(0, 42.);
            room.forcing_c_per_h.insert(0, -999.);
            for edge in &mut room.incoming {
                edge.rates.insert(0, vec![77.; 15]);
            }
        }
        let op = AffineRoomInterval::compile(&rooms, 1, 0.25).unwrap();
        let state = [19., 23., 17., 0.01, 0.2, 0.];
        let watts = [700., 300., 100.];
        let mut value = state.to_vec();
        value.extend(watts);
        let expected = replay(&rooms, 1, 0.25, &value, &mut NetworkKernels::default());
        let actual = op.advance(&state, &watts);
        near(&actual.0, &expected.0, 1e-11);
        near(&actual.1, &expected.1, 1e-11);
    }
    #[test]
    fn stochastic_offsets_match_direct_minute_replay_with_varying_rates() {
        for stiff in [false, true] {
            let rooms = heterogeneous(stiff);
            let noise: Vec<Vec<f64>> = (0..15)
                .map(|minute| {
                    (0..3)
                        .map(|node| 0.007 * ((minute + 2 * node) as f64 * 1.3).sin())
                        .collect()
                })
                .collect();
            let op = AffineRoomInterval::compile_with_innovations(&rooms, 0, 0.25, &noise).unwrap();
            let nominal = AffineRoomInterval::compile(&rooms, 0, 0.25).unwrap();
            let mut temperatures = vec![19., 23., 17.];
            let mut heat = vec![0.01, 0.2, 0.];
            let state: Vec<_> = temperatures.iter().chain(&heat).copied().collect();
            let watts = [700., 300., 100.];
            let mut integral = [0.; 3];
            let mut kernels = NetworkKernels::default();
            for (minute, innovation) in noise.iter().enumerate() {
                let dt = 1. / 60.;
                for i in 0..3 {
                    integral[i] += 0.5 * dt * temperatures[i];
                }
                let correction = advance_cached(
                    &rooms,
                    NetworkInterval {
                        slot: 0,
                        step: minute,
                        hours: dt,
                    },
                    &mut temperatures,
                    &mut heat,
                    &watts,
                    &mut kernels,
                );
                for i in 0..3 {
                    temperatures[i] += innovation[i];
                    integral[i] +=
                        0.5 * dt * temperatures[i] + correction.get(i).copied().unwrap_or(0.);
                }
            }
            temperatures.extend(heat);
            let (end, means) = op.advance(&state, &watts);
            near(&end, &temperatures, 2e-10);
            near(&means, &integral.map(|value| value / 0.25), 2e-10);
            // Exogenous innovations affect offsets, never the path's Jacobian.
            assert_eq!(
                op.pullback(&[1., 2., 3., 4., 5., 6.], &[3., 2., 1.]),
                nominal.pullback(&[1., 2., 3., 4., 5., 6.], &[3., 2., 1.])
            );
        }
    }
    #[test]
    fn innovations_enter_current_mean_and_future_minute_drift() {
        let room = node(0);
        let noise = vec![vec![0.1]; 15];
        let op = AffineRoomInterval::compile_with_innovations(&[room], 0, 0.25, &noise).unwrap();
        let (end, mean) = op.advance(&[20., 0.], &[0.]);
        near(&end, &[21.5, 0.], 1e-12);
        near(&mean, &[20.75], 1e-12);
        assert_eq!(
            AffineRoomInterval::compile_with_innovations(&[node(0)], 0, 0.25, &[vec![0.]])
                .unwrap_err(),
            RoomIntervalError::InvalidInnovationDimensions
        );
        let mut malformed = vec![vec![0.]; 15];
        malformed[7][0] = f64::NAN;
        assert_eq!(
            AffineRoomInterval::compile_with_innovations(&[node(0)], 0, 0.25, &malformed)
                .unwrap_err(),
            RoomIntervalError::NonFiniteInnovation { minute: 7, node: 0 }
        );
    }
    #[test]
    #[ignore = "manual synthetic operator compile CPU measurement"]
    fn measure_fourteen_node_stiff_quarter_compile() {
        let rooms: Vec<_> = (0..14)
            .map(|i| {
                let mut room = node(i);
                room.outdoor_per_h = 0.2;
                room.lag_h = if i % 2 == 0 { 0.001 } else { 0.5 };
                room.incoming = (0..14)
                    .filter(|j| *j != i)
                    .map(|j| Edge {
                        node: j,
                        rates: vec![vec![100.]],
                    })
                    .collect();
                room
            })
            .collect();
        let start = std::time::Instant::now();
        let op = AffineRoomInterval::compile(&rooms, 0, 0.25).unwrap();
        eprintln!(
            "synthetic dense stiff N=14/Q=1 compile: {:?}; encoded bytes {}",
            start.elapsed(),
            serde_json::to_vec(&op).unwrap().len()
        );
    }
}
