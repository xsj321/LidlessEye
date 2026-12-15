//! One live query per (client, panel).
//!
//! Dragging the time axis issues a new request for every pixel. The browser
//! cancels the ones it no longer wants, but a cancelled fetch only closes the
//! socket: the query behind it is a `spawn_blocking` call into DuckDB and runs
//! to completion, holding its hash tables and sort buffers until it does. A few
//! seconds of dragging stacks enough of those on a 4 GiB `memory_limit` to kill
//! the process, which is what a user sees as "the dashboard OOMs when I move the
//! time axis".
//!
//! So the newest request for a slot takes the slot: [`Registry::register`]
//! returns the id of the query it displaced, and the caller interrupts exactly
//! that one. The key is (client, path) rather than client alone, because a
//! dashboard legitimately loads the map, the histogram and the flamegraph at
//! once — cancelling those against each other is the bug that made
//! `INTERRUPT Error: Interrupted!` show up in a panel that had done nothing.
//! Routes whose answer is about one object add that object to the key (see
//! [`identity`]): a panel fetching six neighbours must not have those six
//! cancel one another.

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;

// The (client, panel) a request belongs to, for the length of that request.
//
// A task-local is the right scope: the handler and everything it awaits see
// the same value, and a request that spawns work of its own (none do today)
// would have to opt in explicitly rather than inherit a key by accident.
tokio::task_local! {
    pub static SLOT: String;
}

/// Latest query id per slot.
#[derive(Default)]
pub struct Registry {
    live: Mutex<HashMap<String, u64>>,
    /// Queries stopped because a newer one took their panel.
    ///
    /// Exported as a metric because "did the drag stack up on the server" is
    /// not visible any other way: the answer for the stopped query goes to a
    /// browser that has already moved on, so nobody is watching that request.
    superseded: std::sync::atomic::AtomicU64,
}

impl Registry {
    /// Claim the slot for `id`, returning the id it displaced.
    ///
    /// `None` means the slot was free, so there is nothing to stop.
    pub fn register(&self, slot: &str, id: u64) -> Option<u64> {
        let displaced = self.live.lock().insert(slot.to_string(), id);
        if displaced.is_some() {
            self.superseded
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        displaced
    }

    /// Queries replaced by a newer request for the same panel, since start.
    pub fn superseded(&self) -> u64 {
        self.superseded.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Release the slot, but only if `id` still owns it.
    ///
    /// A superseded query finishes after its successor started; without the
    /// check it would delete the newcomer's entry and the next request would
    /// find the slot free and stop nothing.
    pub fn release(&self, slot: &str, id: u64) {
        let mut live = self.live.lock();
        if live.get(slot) == Some(&id) {
            live.remove(slot);
        }
    }

    /// How many slots are live, for `/metrics` and for tests.
    pub fn len(&self) -> usize {
        self.live.lock().len()
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

pub type Shared = Arc<Registry>;

pub fn shared() -> Shared {
    Arc::new(Registry::default())
}

/// Name the (client, panel) a request belongs to.
///
/// Runs inside the router so it sees the routed path. A request with no
/// `X-Client-Id` gets no slot and therefore no supersede: an API integration
/// that issues concurrent queries on one tenant must not have them cancelled by
/// each other, and only our own dashboard identifies itself.
/// The query parameters that name a sub-panel of a route.
///
/// `/servicemap/history` answers about one node, but the panel behind a click
/// asks for the selected node and all of its neighbours at once. Sharing the
/// panel with the bare path made those answers cancel each other: every node
/// that lost that race came back `499`, so the neighbour cards and the
/// profile selector stayed empty. The window (`from`/`until`) is deliberately
/// not part of the identity, so dragging the time axis still supersedes the
/// previous answer for the same node.
fn identity(path: &str, query: Option<&str>) -> String {
    let wanted: &[&str] = if path.ends_with("/servicemap/history") {
        &["node", "protocol"]
    } else if path.ends_with("/memory/processes") {
        &["workload"]
    } else if path.ends_with("/top") {
        // The panel warms one ranking per profile type; those are separate
        // answers, not reloads of the same panel.
        &["profile_type"]
    } else if path.ends_with("/sql") {
        // A node's SQL tab asks for statements sent by the node and statements
        // received by it in parallel; a different filter is a different
        // answer. The window stays out so polling replaces the previous answer.
        &["client", "server", "q", "protocol"]
    } else {
        &[]
    };
    if wanted.is_empty() {
        return String::new();
    }
    let Some(query) = query else {
        return String::new();
    };
    let mut parts = Vec::new();
    for pair in query.split('&') {
        let (key, value) = match pair.split_once('=') {
            Some((key, value)) => (key, value),
            None => (pair, ""),
        };
        if wanted.contains(&key) {
            parts.push(format!("{key}={value}"));
        }
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("?{}", parts.join("&"))
    }
}

pub async fn layer(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let slot = request
        .headers()
        .get("x-client-id")
        .and_then(|value| value.to_str().ok())
        .map(|client| {
            format!(
                "{client}|{}{}",
                request.uri().path(),
                identity(request.uri().path(), request.uri().query())
            )
        });
    match slot {
        Some(slot) => SLOT.scope(slot, next.run(request)).await,
        None => next.run(request).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_superseded_query_cannot_release_its_successor() {
        let registry = Registry::default();
        assert_eq!(registry.register("tab:flamegraph", 1), None);
        // A second request for the same panel displaces the first.
        assert_eq!(registry.register("tab:flamegraph", 2), Some(1));
        // The first finishing later must not take the slot from the second.
        registry.release("tab:flamegraph", 1);
        assert_eq!(registry.len(), 1);
        registry.release("tab:flamegraph", 2);
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn panels_of_one_client_do_not_displace_each_other() {
        let registry = Registry::default();
        registry.register("tab:map", 1);
        registry.register("tab:histogram", 2);
        registry.register("tab:flamegraph", 3);
        assert_eq!(registry.len(), 3);
    }

    #[test]
    fn a_node_is_its_own_panel_and_the_window_is_not() {
        let path = "/api/v1/servicemap/history";
        // Two neighbours of one panel are two panels.
        assert_eq!(
            identity(path, Some("from=a&until=b&node=default%2Fkubernetes")),
            "?node=default%2Fkubernetes"
        );
        assert_ne!(
            identity(path, Some("node=default%2Fkubernetes")),
            identity(path, Some("node=lidlesseye%2Flidlesseye-agent"))
        );
        // Dragging the time axis keeps the identity, so the older answer is
        // still superseded for the same node.
        assert_eq!(
            identity(
                path,
                Some("from=later&until=later&node=default%2Fkubernetes")
            ),
            "?node=default%2Fkubernetes"
        );
        assert_eq!(
            identity(path, Some("node=default%2Fkubernetes&protocol=dns")),
            "?node=default%2Fkubernetes&protocol=dns"
        );
        // Other routes keep the plain path identity.
        assert_eq!(identity("/api/v1/timeseries", Some("node=x")), "");
        assert_eq!(
            identity("/api/v1/memory/processes", Some("workload=a%2Fb&limit=8")),
            "?workload=a%2Fb"
        );
        // The prefetch loop asks for one ranking per type at once.
        assert_eq!(
            identity("/api/v1/top", Some("profile_type=alloc_space&limit=12")),
            "?profile_type=alloc_space"
        );
    }

    #[test]
    fn sql_directions_and_filters_are_separate_panels() {
        let path = "/api/v1/sql";
        // A node's SQL tab issues the sent and received queries together.
        assert_ne!(
            identity(path, Some("from=now-1h&until=now&client=default%2Fshop")),
            identity(path, Some("from=now-1h&until=now&server=default%2Fshop"))
        );
        // Filters name separate answers; the time window does not.
        assert_ne!(
            identity(path, Some("client=default%2Fshop&q=select")),
            identity(path, Some("client=default%2Fshop"))
        );
        assert_eq!(
            identity(
                path,
                Some("from=old&until=old&client=default%2Fshop&q=select")
            ),
            identity(
                path,
                Some("from=new&until=new&client=default%2Fshop&q=select")
            )
        );
    }
}
