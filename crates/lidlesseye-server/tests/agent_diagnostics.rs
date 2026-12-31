mod support;

use axum::http::StatusCode;
use serde_json::json;
use support::{call, router};

#[tokio::test]
async fn agent_diagnostics_report_probe_errors_only_to_the_reporting_tenant() {
    let directory = tempfile::tempdir().unwrap();
    let app = router(directory.path()).await;
    let path = "/api/v1/debug/agents";
    let (status, body) = call(&app, "POST", path, Some(json!({
        "id": "agent-001", "node": "worker-01", "version": "test", "state": "running",
        "dropped_reports": 2, "dropped_maps": 3, "probes": [
            { "kind": "kprobe", "name": "tcp_sendmsg", "state": "attached", "attached": 1 },
            { "kind": "uprobe", "name": "OpenSsl", "state": "error", "attached": 0, "error": "no compatible attachment" }
        ]
    })), &[("x-tenant-id", "team-a")]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = call(&app, "GET", path, None, &[("x-tenant-id", "team-a")]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agents"][0]["node"], "worker-01");
    assert_eq!(body["agents"][0]["stale"], false);
    assert_eq!(
        body["agents"][0]["probes"][1]["error"],
        "no compatible attachment"
    );
    let (status, body) = call(&app, "GET", path, None, &[("x-tenant-id", "team-b")]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agents"], json!([]));
}
