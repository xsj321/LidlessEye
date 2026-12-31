//! The service map: ingest, window aggregation and the join with profiles.

mod support;

use axum::http::StatusCode;
use serde_json::{Value, json};
use support::{call, router};

fn batch(start: u64, checkout_connections: u64) -> Value {
    json!({
        "start_ns": start,
        "end_ns": start + 10_000_000_000u64,
        "node": "node-a",
        "nodes": [
            {
                "id": "shop/checkout",
                "namespace": "shop",
                "workload": "checkout",
                "service": "checkout",
                "kind": "workload",
                "rx_bytes": 1000,
                "tx_bytes": 2000,
                "connections": checkout_connections,
                "retransmits": 1
            },
            {
                "id": "shop/payments",
                "namespace": "shop",
                "workload": "payments",
                "service": "payments",
                "kind": "workload",
                "connections": 0
            }
        ],
        "edges": [{
            "client": "shop/checkout",
            "server": "shop/payments",
            "protocol": "postgres",
            "connections": checkout_connections,
            "retransmits": 1
        }]
    })
}

#[tokio::test]
async fn histogram_keeps_the_end_of_a_window_with_uneven_buckets() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let start = lidlesseye_core::now_ns() - 60_000_000_000;
    let (status, body) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({ "batches": [batch(start, 7)] })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let path = format!(
        "/api/v1/servicemap/histogram?from={start}ns&until={}ns&buckets=3",
        start + 10_000_000_000
    );
    let (status, body) = call(&app, "GET", &path, None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["step_ns"], 3_333_333_334u64);
    assert_eq!(body["points"], json!([2, 2, 3]));
}

#[tokio::test]
async fn service_map_round_trips_and_sums_windows() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let now = lidlesseye_core::now_ns();
    let start = now - 60_000_000_000;

    for offset in [0u64, 10_000_000_000] {
        let (status, body) = call(
            &app,
            "POST",
            "/api/v1/servicemap/ingest",
            Some(json!({ "batches": [batch(start + offset, 3)] })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["accepted"], 1);
    }

    let (status, body) = call(&app, "GET", "/api/v1/servicemap?from=now-5m", None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let nodes = body["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 2, "{body}");
    let checkout = nodes
        .iter()
        .find(|node| node["id"] == "shop/checkout")
        .unwrap();
    assert_eq!(checkout["connections"], 6, "windows are summed");
    assert_eq!(checkout["tx_bytes"], 4000);
    assert_eq!(checkout["kind"], "workload");

    let edges = body["edges"].as_array().unwrap();
    assert_eq!(edges.len(), 1);
    assert_eq!(edges[0]["client"], "shop/checkout");
    assert_eq!(edges[0]["protocol"], "postgres");
    assert_eq!(edges[0]["connections"], 6);
}

#[tokio::test]
async fn service_map_payload_keeps_its_documented_shape() {
    // The dashboard's canonical layer reads these fields by name. Adding a
    // field is fine; renaming or dropping one silently degrades the map, so
    // this test pins the response the frontend was written against.
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let now = lidlesseye_core::now_ns();
    let start = now - 60_000_000_000;

    let mut report = batch(start, 2);
    report["nodes"][0]["pods"] = json!(2);
    report["nodes"][0]["ready"] = json!(1);
    report["nodes"][0]["instances"] = json!([
        { "name": "checkout-1", "uid": "uid-1", "node": "node-a", "ready": true, "phase": "Running" },
        { "name": "checkout-2", "uid": "uid-2", "node": "node-a", "ready": false, "phase": "Pending" }
    ]);
    report["nodes"][0]["containers"] = json!(["checkout", "istio-proxy"]);
    report["edges"][0]["client_pod"] = json!("uid-1");
    report["edges"][0]["server_pod"] = json!("uid-9");
    report["edges"][0]["client_container"] = json!("istio-proxy");
    report["edges"][0]["server_container"] = json!("payments");

    let (status, body) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({ "batches": [report] })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = call(&app, "GET", "/api/v1/servicemap?from=now-5m", None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for key in ["from_ns", "until_ns", "nodes", "edges", "truncated"] {
        assert!(body.get(key).is_some(), "response lost `{key}`: {body}");
    }
    assert!(
        body["truncated"].is_boolean(),
        "truncated is a flag: {body}"
    );

    let node = body["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["id"] == "shop/checkout")
        .unwrap();
    for key in [
        "id",
        "namespace",
        "workload",
        "service",
        "kind",
        "rx_bytes",
        "tx_bytes",
        "connections",
        "retransmits",
        "cpu_ns",
        "pods",
        "ready",
        "instances",
        "containers",
        "runtime",
    ] {
        assert!(node.get(key).is_some(), "node lost `{key}`: {body}");
    }
    assert_eq!(node["pods"], 2);
    assert_eq!(node["ready"], 1);
    // The map payload intentionally carries no replica detail (it would be
    // repeated for every card); the history endpoint answers it.
    assert!(node["instances"].is_array(), "{body}");
    assert!(node["containers"].is_array(), "{body}");
    assert!(
        node["runtime"].is_null() || node["runtime"].is_string(),
        "{body}"
    );

    let (status, detail) = call(
        &app,
        "GET",
        "/api/v1/servicemap/history?node=shop/checkout&from=now-5m",
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    for key in ["instances", "containers"] {
        assert!(detail.get(key).is_some(), "history lost `{key}`: {detail}");
    }
    assert_eq!(detail["instances"][1]["uid"], "uid-2", "{detail}");
    assert_eq!(detail["instances"][0]["ready"], true, "{detail}");
    assert_eq!(detail["containers"][1], "istio-proxy", "{detail}");

    let edge = &body["edges"][0];
    for key in [
        "client",
        "server",
        "protocol",
        "client_container",
        "server_container",
        "client_pod",
        "server_pod",
        "connections",
        "retransmits",
        "tx_bytes",
        "rx_bytes",
        "rtt_us",
        "rtt_samples",
        "host",
        "sql",
    ] {
        assert!(edge.get(key).is_some(), "edge lost `{key}`: {body}");
    }
    assert_eq!(edge["client_pod"], "uid-1", "{body}");
    assert_eq!(edge["server_pod"], "uid-9", "{body}");
    assert_eq!(edge["client_container"], "istio-proxy", "{body}");
    assert_eq!(edge["server_container"], "payments", "{body}");
}

#[tokio::test]
async fn service_map_ignores_windows_outside_the_range() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let now = lidlesseye_core::now_ns();
    // Two hours old: outside the default one-hour range.
    let start = now - 2 * 3_600_000_000_000;

    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({ "batches": [batch(start, 1)] })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = call(&app, "GET", "/api/v1/servicemap", None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["nodes"].as_array().unwrap().is_empty(), "{body}");

    let (status, body) = call(
        &app,
        "GET",
        "/api/v1/servicemap?from=now-3h&until=now-90m",
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["nodes"].as_array().unwrap().len(), 2, "{body}");
}

#[tokio::test]
async fn nodes_carry_the_cpu_of_the_profiles_behind_them() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let now = lidlesseye_core::now_ns();

    let report = json!({
        "service_name": "checkout",
        "labels": { "k8s_namespace": "shop", "k8s_workload": "checkout" },
        "profile_type": "cpu",
        "start_ns": now - 60_000_000_000u64,
        "end_ns": now - 50_000_000_000u64,
        "strings": ["/bin/checkout", "main", ""],
        "stacks": [{ "frames": [[0, 1, 2, 0]], "value": 2_000_000_000u64 }]
    });
    let (status, body) = call(&app, "POST", "/ingest", Some(report), &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, _) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({ "batches": [batch(now - 60_000_000_000, 1)] })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = call(&app, "GET", "/api/v1/servicemap?from=now-5m", None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let checkout = body["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["id"] == "shop/checkout")
        .unwrap();
    assert_eq!(
        checkout["cpu_ns"], 2_000_000_000u64,
        "the workload label is the join key: {body}"
    );
}

#[tokio::test]
async fn sql_insights_are_ingested_and_returned_by_window() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let now = lidlesseye_core::now_ns();
    let start = now - 60_000_000_000;

    let mut payload = batch(start, 1);
    payload["sql_events"] = json!([{
        "sql": "SELECT * FROM orders WHERE id = 1",
        "fingerprint": "select * from orders where id = ?",
        "protocol": "mysql",
        "client": "shop/checkout",
        "server": "shop/payments",
        "client_container": "checkout",
        "server_container": "payments",
        "client_pod": "uid-1",
        "server_pod": "uid-9",
        "calls": 2
    }]);
    let (status, body) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({ "batches": [payload.clone(), payload] })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["accepted"], 2, "{body}");
    assert_eq!(body["sql"], 2, "{body}");

    let (status, body) = call(
        &app,
        "GET",
        "/api/v1/sql?from=now-5m&buckets=10&limit=5",
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["summary"]["statements"], 1, "{body}");
    assert_eq!(body["summary"]["calls"], 4, "{body}");
    assert_eq!(body["summary"]["clients"], 1, "{body}");
    assert_eq!(body["summary"]["servers"], 1, "{body}");
    assert_eq!(body["buckets"].as_array().unwrap().len(), 10, "{body}");
    let hot = &body["hot"][0];
    assert_eq!(hot["fingerprint"], "select * from orders where id = ?");
    assert_eq!(hot["calls"], 4);
    assert_eq!(hot["share"], 1.0);
    assert_eq!(hot["series"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(
        body["stack"][0]["fingerprint"],
        "select * from orders where id = ?"
    );
    let recent = &body["recent"][0];
    assert_eq!(recent["client"], "shop/checkout");
    assert_eq!(recent["server"], "shop/payments");
    assert_eq!(recent["sql"], "SELECT * FROM orders WHERE id = 1");
}

#[tokio::test]
async fn sql_with_unknown_server_counts_calls_without_counting_a_server() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let start = lidlesseye_core::now_ns() - 60_000_000_000;
    let (status, body) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({
            "start_ns": start,
            "end_ns": start + 10_000_000_000u64,
            "sql_events": [{
                "sql": "SELECT 1",
                "fingerprint": "select ?",
                "protocol": "postgres",
                "client": "shop/checkout",
                "calls": 3
            }]
        })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = call(&app, "GET", "/api/v1/sql?from=now-5m", None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["summary"]["calls"], 3, "{body}");
    assert_eq!(body["summary"]["clients"], 1, "{body}");
    assert_eq!(body["summary"]["servers"], 0, "{body}");
    assert_eq!(body["hot"][0]["servers"], 0, "{body}");
    assert_eq!(body["recent"][0]["server"], "", "{body}");
    assert_eq!(body["facets"]["servers"], json!([]), "{body}");
}

#[tokio::test]
async fn sql_insights_can_be_filtered_by_statement_protocol_and_endpoints() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(dir.path()).await;
    let now = lidlesseye_core::now_ns();
    let start = now - 60_000_000_000;

    let mut payload = batch(start, 1);
    payload["sql_events"] = json!([
        {
            "sql": "SELECT * FROM orders WHERE id = 1",
            "fingerprint": "select * from orders where id = ?",
            "protocol": "mysql",
            "client": "shop/checkout",
            "server": "shop/payments",
            "calls": 2
        },
        {
            "sql": "SELECT * FROM events WHERE kind = 'click'",
            "fingerprint": "select * from events where kind = ?",
            "protocol": "postgres",
            "client": "shop/reporting",
            "server": "shop/analytics",
            "calls": 5
        }
    ]);
    let (status, body) = call(
        &app,
        "POST",
        "/api/v1/servicemap/ingest",
        Some(json!({ "batches": [payload] })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = call(
        &app,
        "GET",
        "/api/v1/sql?from=now-5m&buckets=10&limit=5&q=EVENTS&protocol=POSTGRES&client=shop%2Freporting&server=shop%2Fanalytics",
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["summary"]["statements"], 1, "{body}");
    assert_eq!(body["summary"]["calls"], 5, "{body}");
    assert_eq!(body["hot"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(body["hot"][0]["protocol"], "postgres", "{body}");
    assert_eq!(body["recent"][0]["client"], "shop/reporting", "{body}");
    assert_eq!(body["stack"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(
        body["facets"]["protocols"],
        json!(["mysql", "postgres"]),
        "{body}"
    );

    let (status, body) = call(
        &app,
        "GET",
        "/api/v1/sql?from=now-5m&buckets=10&q=DELETE%20FROM%20nothing",
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["summary"]["calls"], 0, "{body}");
    assert!(body["hot"].as_array().unwrap().is_empty(), "{body}");
    assert!(body["recent"].as_array().unwrap().is_empty(), "{body}");
    assert_eq!(
        body["facets"]["clients"],
        json!(["shop/checkout", "shop/reporting"]),
        "{body}"
    );
}
