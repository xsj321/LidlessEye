use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeState {
    Attached,
    Partial,
    Error,
    Waiting,
    Disabled,
    Fallback,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ProbeStatus {
    pub kind: String,
    pub name: String,
    pub state: ProbeState,
    pub attached: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AgentReport {
    pub id: String,
    pub node: String,
    pub version: String,
    pub state: String,
    pub probes: Vec<ProbeStatus>,
    pub dropped_reports: u64,
    pub dropped_maps: u64,
}
