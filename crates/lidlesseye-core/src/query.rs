//! The query engine: turn stored samples into flamegraphs, top-N tables and
//! time series.
//!
//! A query asks the store for the aggregated `(stack, value)` pairs of the
//! window, once, and then walks them in memory. DuckDB does the filtering and
//! grouping; the tree building, diffing and bucketing stay here because they
//! are specific to profiling and would be slower as SQL.

use std::collections::HashMap;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tracing::{debug, info};

use crate::error::{Error, Result};
use crate::model::{Frame, ProfileType, Unit};
use crate::selector::Selector;
use crate::store::{ScanQuery, ScanResult, Store};

/// Upper bound on the number of nodes built before pruning, protects the
/// server from a query that would otherwise allocate unbounded memory.
const MAX_NODES: usize = 400_000;

/// A flamegraph in the compact "names / levels / values" form.
///
/// * `names[i]` — display name of node `i`
/// * `levels[i]` — index of the parent node, `-1` for the root
/// * `values[i]` — inclusive value of the node
///
/// Node 0 is always the root. Children are emitted before their siblings in
/// no particular order; the UI sorts by value.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Flamegraph {
    pub names: Vec<String>,
    pub levels: Vec<i64>,
    pub values: Vec<i64>,
    /// Sample rows under each node, parallel to `names`. `values[i] / weight`
    /// is close to this but not equal: a sample can weigh more than one unit,
    /// so the two ratios differ and both are worth showing.
    #[serde(default)]
    pub sample_counts: Vec<i64>,
    /// Total value of the root node.
    pub total: i64,
    /// Unit of `values`.
    pub unit: String,
    /// Number of samples that contributed.
    pub samples: u64,
    /// True when the tree was truncated to `max_nodes`.
    pub truncated: bool,
}

impl Flamegraph {
    pub fn empty(unit: Unit) -> Self {
        Flamegraph {
            names: vec!["root".to_string()],
            levels: vec![-1],
            values: vec![0],
            sample_counts: vec![0],
            total: 0,
            unit: unit.as_str().to_string(),
            samples: 0,
            truncated: false,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.total == 0
    }

    /// Flatten to a tree for the UI: `(name, value, children)`.
    pub fn to_tree(&self) -> Vec<TreeNode> {
        let mut children: Vec<Vec<usize>> = vec![Vec::new(); self.names.len()];
        for (i, &p) in self.levels.iter().enumerate() {
            if p >= 0 {
                children[p as usize].push(i);
            }
        }
        for c in &mut children {
            c.sort_unstable_by(|a, b| self.values[*b].cmp(&self.values[*a]));
        }
        fn build(fg: &Flamegraph, idx: usize, children: &[Vec<usize>]) -> TreeNode {
            TreeNode {
                name: fg.names[idx].clone(),
                value: fg.values[idx],
                children: children[idx]
                    .iter()
                    .map(|&c| build(fg, c, children))
                    .collect(),
            }
        }
        if self.names.is_empty() {
            return Vec::new();
        }
        vec![build(self, 0, &children)]
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeNode {
    pub name: String,
    pub value: i64,
    pub children: Vec<TreeNode>,
}

/// Parameters shared by all query types.
#[derive(Debug, Clone)]
pub struct QueryOptions {
    pub profile_type: ProfileType,
    pub from_ns: u64,
    pub until_ns: u64,
    pub selector: Selector,
    pub max_nodes: usize,
    /// Optional label to split the profile on. Each distinct value becomes a
    /// frame directly under the root, which is how Pyroscope's "group by"
    /// renders.
    pub group_by: Option<String>,
    /// Restrict a CPU profile to stacks that touch an allocator.
    pub allocator: Option<AllocatorKind>,
    /// Count only samples whose *leaf* frame is inside the allocator, i.e. the
    /// allocator's own CPU cost rather than everything that allocated.
    pub allocator_self: bool,
}

impl QueryOptions {
    pub fn new(
        profile_type: impl Into<ProfileType>,
        from_ns: u64,
        until_ns: u64,
        selector: Selector,
    ) -> Self {
        QueryOptions {
            profile_type: profile_type.into(),
            from_ns,
            until_ns,
            selector,
            max_nodes: 1024,
            group_by: None,
            allocator: None,
            allocator_self: false,
        }
    }

    pub fn with_max_nodes(mut self, max_nodes: usize) -> Self {
        self.max_nodes = max_nodes.clamp(16, 50_000);
        self
    }

    pub fn with_group_by(mut self, label: Option<String>) -> Self {
        self.group_by = label.filter(|label| !label.trim().is_empty());
        self
    }

    /// Restrict the profile to stacks that touch `allocator`. `self_only` keeps
    /// just the samples taken inside the allocator itself.
    pub fn with_allocator(mut self, allocator: Option<AllocatorKind>, self_only: bool) -> Self {
        self.allocator = allocator;
        self.allocator_self = self_only;
        self
    }

    fn validate(&self) -> Result<()> {
        if self.until_ns <= self.from_ns {
            return Err(Error::InvalidRange {
                from: self.from_ns,
                until: self.until_ns,
            });
        }
        Ok(())
    }
}

/// Which allocator the caller wants a CPU profile restricted to.
///
/// This is a *view* over the CPU profile that is already stored: the collector
/// keeps leaf IPs and stacks for every process, and the allocator frames are
/// ordinary frames in those stacks. Filtering here means the answer is available
/// for every window that was ever collected, without a second collection path
/// and without touching the target process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllocatorKind {
    /// Any of the allocators below, plus the C++ allocation wrappers.
    Any,
    Glibc,
    Jemalloc,
    Tcmalloc,
    Mimalloc,
}

impl AllocatorKind {
    pub fn parse(value: &str) -> Option<Self> {
        let value = value.trim();
        if value.eq_ignore_ascii_case("any") || value.eq_ignore_ascii_case("all") {
            return Some(AllocatorKind::Any);
        }
        if value.eq_ignore_ascii_case("glibc") || value.eq_ignore_ascii_case("libc") {
            return Some(AllocatorKind::Glibc);
        }
        if value.eq_ignore_ascii_case("jemalloc") {
            return Some(AllocatorKind::Jemalloc);
        }
        if value.eq_ignore_ascii_case("tcmalloc") {
            return Some(AllocatorKind::Tcmalloc);
        }
        if value.eq_ignore_ascii_case("mimalloc") {
            return Some(AllocatorKind::Mimalloc);
        }
        None
    }

    pub fn as_str(self) -> &'static str {
        match self {
            AllocatorKind::Any => "any",
            AllocatorKind::Glibc => "glibc",
            AllocatorKind::Jemalloc => "jemalloc",
            AllocatorKind::Tcmalloc => "tcmalloc",
            AllocatorKind::Mimalloc => "mimalloc",
        }
    }

    /// True when `frame` is a function inside this allocator.
    ///
    /// The module decides first, because the same symbol name (`malloc`) exists
    /// in every allocator and in the application's own wrappers. Symbols are
    /// then matched against the allocator's internal entry points as well as its
    /// exported ones: for glibc the time is spent in `_int_malloc`, not in the
    /// `malloc` the caller sees.
    pub fn matches(self, frame: &Frame) -> bool {
        match self {
            AllocatorKind::Any => {
                AllocatorKind::Glibc.matches(frame)
                    || AllocatorKind::Jemalloc.matches(frame)
                    || AllocatorKind::Tcmalloc.matches(frame)
                    || AllocatorKind::Mimalloc.matches(frame)
                    || is_cxx_allocator_wrapper(frame)
            }
            AllocatorKind::Glibc => {
                (contains_ci(&frame.module, "libc.so") || contains_ci(&frame.module, "libc-"))
                    && is_glibc_allocator_symbol(&frame.symbol)
            }
            AllocatorKind::Jemalloc => {
                (contains_ci(&frame.module, "jemalloc") || frame.symbol.starts_with("je_"))
                    && is_named_allocator_symbol(&frame.symbol)
            }
            AllocatorKind::Tcmalloc => {
                (contains_ci(&frame.module, "tcmalloc") || frame.symbol.starts_with("tc_"))
                    && is_named_allocator_symbol(&frame.symbol)
            }
            AllocatorKind::Mimalloc => {
                (contains_ci(&frame.module, "mimalloc") || frame.symbol.starts_with("mi_"))
                    && is_named_allocator_symbol(&frame.symbol)
            }
        }
    }
}

/// ASCII-case-insensitive substring test that does not allocate: this runs once
/// per distinct frame in a query, and lowercasing a module name per frame is
/// exactly the kind of allocation that showed up as milliseconds before.
fn contains_ci(haystack: &str, needle: &str) -> bool {
    let hay = haystack.as_bytes();
    let needle = needle.as_bytes();
    if needle.is_empty() || hay.len() < needle.len() {
        return false;
    }
    hay.windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle))
}

/// glibc's allocation entry points and the internal functions that do the work.
fn is_glibc_allocator_symbol(symbol: &str) -> bool {
    matches!(
        symbol,
        "malloc"
            | "free"
            | "calloc"
            | "realloc"
            | "memalign"
            | "posix_memalign"
            | "aligned_alloc"
            | "valloc"
            | "pvalloc"
            | "__libc_malloc"
            | "__libc_free"
            | "__libc_calloc"
            | "__libc_realloc"
            | "__libc_memalign"
            | "__libc_valloc"
            | "__libc_pvalloc"
            | "_int_malloc"
            | "_int_free"
            | "_int_realloc"
            | "malloc_consolidate"
            | "tcache_init"
    )
}

/// A symbol that names an allocation or a release, for the allocators whose
/// module already told us which one it is.
fn is_named_allocator_symbol(symbol: &str) -> bool {
    contains_ci(symbol, "alloc") || contains_ci(symbol, "free") || contains_ci(symbol, "new")
}

/// `operator new`/`delete` live in the C++ runtime, not in the allocator.
fn is_cxx_allocator_wrapper(frame: &Frame) -> bool {
    (contains_ci(&frame.module, "libstdc++") || contains_ci(&frame.module, "libc++"))
        && (frame.symbol.starts_with("operator new")
            || frame.symbol.starts_with("operator delete")
            || frame.symbol.starts_with("_Znwm")
            || frame.symbol.starts_with("_ZdlPv"))
}

/// Interns frames across batches so identical functions collapse.
struct FrameDict {
    frames: Vec<Frame>,
    /// Content hash -> the dictionary ids carrying it. Almost always one, but
    /// kept as a bucket so a hash collision can never merge two functions.
    ///
    /// Hashing instead of keeping the three strings as the key is what makes
    /// this cheap: a wide window interns every frame a stack references, and
    /// cloning three `String`s per *lookup* — not just per miss — was
    /// megabytes of allocator traffic per query.
    index: HashMap<u64, Vec<u32>>,
}

fn frame_hash(module: &str, symbol: &str, file: &str, line: u32) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    module.hash(&mut hasher);
    symbol.hash(&mut hasher);
    file.hash(&mut hasher);
    line.hash(&mut hasher);
    hasher.finish()
}

impl FrameDict {
    fn new() -> Self {
        FrameDict {
            frames: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn intern(&mut self, frame: &Frame) -> u32 {
        let key = frame_hash(&frame.module, &frame.symbol, &frame.file, frame.line);
        if let Some(ids) = self.index.get(&key) {
            for &id in ids {
                let existing = &self.frames[id as usize];
                if existing.line == frame.line
                    && existing.module == frame.module
                    && existing.symbol == frame.symbol
                    && existing.file == frame.file
                {
                    return id;
                }
            }
        }
        let id = self.frames.len() as u32;
        self.frames.push(frame.clone());
        self.index.entry(key).or_default().push(id);
        id
    }

    fn name(&self, id: u32) -> &str {
        self.frames
            .get(id as usize)
            .map(Frame::display_name_ref)
            .unwrap_or("<unknown>")
    }
}

impl Frame {
    fn display_name_ref(&self) -> &str {
        if !self.symbol.is_empty() {
            &self.symbol
        } else if !self.module.is_empty() {
            &self.module
        } else {
            "<unknown>"
        }
    }
}

/// Intern every frame a scan references, returning `frame_id -> dict id`.
///
/// The scan only loads the frames that some stack actually points at, so one
/// pass is enough and no per-sample lookup is needed afterwards.
fn intern_scan(scan: &ScanResult, dict: &mut FrameDict) -> HashMap<u32, u32> {
    let mut remap = HashMap::with_capacity(scan.frames.len());
    for (&frame_id, frame) in &scan.frames {
        remap.insert(frame_id, dict.intern(frame));
    }
    remap
}

/// Translate one stack's frame ids into dictionary ids.
fn map_stack(stack: &[u32], remap: &HashMap<u32, u32>, out: &mut Vec<u32>) {
    out.clear();
    for &frame_id in stack {
        out.push(remap.get(&frame_id).copied().unwrap_or(u32::MAX));
    }
}

/// Incrementally built flamegraph tree.
struct TreeBuilder {
    dict: FrameDict,
    /// frame id per node, `u32::MAX` for the synthetic truncation node
    node_frame: Vec<u32>,
    parent: Vec<i32>,
    self_value: Vec<u64>,
    /// Sample rows attributed to each node, before the inclusive pass. Kept
    /// apart from `self_value` because the two are not proportional: one
    /// sample weighs a fixed amount, so a frame can hold 10% of the time in
    /// 2% of the samples, and that gap is what a reader wants to see.
    self_samples: Vec<u64>,
    /// `(parent << 32) | frame` -> child node.
    ///
    /// One flat map rather than a `HashMap` per node: a wide window allocates
    /// up to [`MAX_NODES`] nodes, and a heap-allocated map for each of them was
    /// several hundred thousand allocator round-trips per query — seconds of
    /// wall time spent in `malloc`, not in the fold.
    children: HashMap<u64, u32>,
    truncated_node: Option<usize>,
    truncated: bool,
    /// Nodes whose display name is not derived from a frame (group-by nodes).
    overrides: HashMap<usize, String>,
    /// Group label value -> node directly under the root.
    group_nodes: HashMap<String, usize>,
}

impl TreeBuilder {
    fn new() -> Self {
        TreeBuilder {
            dict: FrameDict::new(),
            node_frame: vec![u32::MAX],
            parent: vec![-1],
            self_value: vec![0],
            self_samples: vec![0],
            children: HashMap::new(),
            truncated_node: None,
            truncated: false,
            overrides: HashMap::new(),
            group_nodes: HashMap::new(),
        }
    }

    /// Node directly under the root holding the given group label value.
    fn group_node(&mut self, group: &str) -> usize {
        if let Some(&idx) = self.group_nodes.get(group) {
            return idx;
        }
        let idx = self.new_node(u32::MAX, 0);
        self.overrides.insert(idx, group.to_string());
        self.group_nodes.insert(group.to_string(), idx);
        idx
    }

    fn new_node(&mut self, frame: u32, parent: usize) -> usize {
        let idx = self.node_frame.len();
        self.node_frame.push(frame);
        self.parent.push(parent as i32);
        self.self_value.push(0);
        self.self_samples.push(0);
        if frame != u32::MAX {
            self.children
                .insert(((parent as u64) << 32) | frame as u64, idx as u32);
        }
        idx
    }

    fn add_stack(&mut self, group: Option<&str>, frames: &[u32], value: u64, samples: u64) {
        let mut node = match group {
            Some(group) => self.group_node(group),
            None => 0usize,
        };
        self.self_samples[node] = self.self_samples[node].saturating_add(samples);
        // Stacks are stored leaf-first; the tree is built root-first.
        for &frame in frames.iter().rev() {
            if frame == u32::MAX {
                continue;
            }
            let existing = self
                .children
                .get(&(((node as u64) << 32) | frame as u64))
                .copied();
            node = match existing {
                Some(child) => child as usize,
                None => {
                    if self.node_frame.len() >= MAX_NODES {
                        self.truncated = true;
                        match self.truncated_node {
                            Some(idx) => idx,
                            None => {
                                let idx = self.new_node(u32::MAX, 0);
                                self.overrides.insert(idx, "(truncated)".to_string());
                                self.truncated_node = Some(idx);
                                idx
                            }
                        }
                    } else {
                        self.new_node(frame, node)
                    }
                }
            };
            self.self_samples[node] = self.self_samples[node].saturating_add(samples);
        }
        self.self_value[node] = self.self_value[node].saturating_add(value);
    }

    fn finish(self, max_nodes: usize) -> Flamegraph {
        // Inclusive values: children always have a larger index than their
        // parent, so one reverse pass is enough.
        let mut value = self.self_value.clone();
        // `self_samples` is already inclusive: `add_stack` adds a row's count
        // to every node on its path, so an ancestor's count is the number of
        // rows under it. Running the inclusive pass over it too would count
        // each row once per level. Still `mut`: pruning has to subtract a
        // dropped subtree from its parent.
        let mut samples = self.self_samples.clone();
        for i in (1..value.len()).rev() {
            let p = self.parent[i];
            if p >= 0 {
                value[p as usize] = value[p as usize].saturating_add(value[i]);
            }
        }

        let total = value[0];
        // ---- prune -------------------------------------------------------
        let max_nodes = max_nodes.max(2);
        let mut alive = vec![true; value.len()];
        let mut alive_children = vec![0u32; value.len()];
        for i in 1..value.len() {
            alive_children[self.parent[i] as usize] += 1;
        }
        let mut alive_count = value.len();
        let mut heap = std::collections::BinaryHeap::new();
        for i in 1..value.len() {
            if alive_children[i] == 0 {
                heap.push(std::cmp::Reverse((value[i], i)));
            }
        }
        while alive_count > max_nodes {
            let Some(std::cmp::Reverse((v, idx))) = heap.pop() else {
                break;
            };
            if !alive[idx] {
                continue;
            }
            alive[idx] = false;
            alive_count -= 1;
            let p = self.parent[idx] as usize;
            alive_children[p] = alive_children[p].saturating_sub(1);
            value[p] = value[p].saturating_sub(v);
            samples[p] = samples[p].saturating_sub(samples[idx]);
            if alive_children[p] == 0 && p != 0 {
                heap.push(std::cmp::Reverse((value[p], p)));
            }
        }
        let was_pruned = alive_count < value.len();

        // ---- emit --------------------------------------------------------
        // Children as a linked list over two flat arrays: `vec![Vec::new();
        // n]` also allocated one `Vec` per node, which on a wide window is a
        // few hundred thousand allocations to build a tree we are about to
        // prune down to `max_nodes` anyway.
        let mut first_child = vec![u32::MAX; value.len()];
        let mut next_sibling = vec![u32::MAX; value.len()];
        for i in (1..value.len()).rev() {
            if alive[i] {
                let parent = self.parent[i] as usize;
                next_sibling[i] = first_child[parent];
                first_child[parent] = i as u32;
            }
        }

        let mut names = Vec::with_capacity(alive_count);
        let mut levels = Vec::with_capacity(alive_count);
        let mut values = Vec::with_capacity(alive_count);
        let mut sample_counts = Vec::with_capacity(alive_count);
        let mut index_map = vec![u32::MAX; value.len()];

        // Iterative DFS, children sorted by value descending.
        let mut stack: Vec<(usize, i64)> = vec![(0, -1)];
        let mut kids: Vec<usize> = Vec::new();
        while let Some((node, parent_new)) = stack.pop() {
            let new_idx = names.len();
            index_map[node] = new_idx as u32;
            let name = if node == 0 {
                "root".to_string()
            } else if let Some(name) = self.overrides.get(&node) {
                name.clone()
            } else if self.node_frame[node] == u32::MAX {
                "(truncated)".to_string()
            } else {
                self.dict.name(self.node_frame[node]).to_string()
            };
            names.push(name);
            levels.push(parent_new);
            values.push(value[node] as i64);
            sample_counts.push(samples[node] as i64);

            kids.clear();
            let mut child = first_child[node];
            while child != u32::MAX {
                kids.push(child as usize);
                child = next_sibling[child as usize];
            }
            kids.sort_unstable_by(|a, b| value[*b].cmp(&value[*a]));
            for &child in kids.iter().rev() {
                stack.push((child, new_idx as i64));
            }
        }

        // The root carries every sample exactly once, which is what the UI
        // reports as the window's sample count.
        let total_samples = sample_counts.first().copied().unwrap_or(0).max(0) as u64;
        Flamegraph {
            names,
            levels,
            values,
            sample_counts,
            total: total as i64,
            unit: Unit::Nanoseconds.as_str().to_string(),
            samples: total_samples,
            truncated: was_pruned || self.truncated,
        }
    }
}

/// Whether one stack should survive the allocator filter.
fn stack_touches(stack: &[u32], matched: &std::collections::HashSet<u32>, self_only: bool) -> bool {
    if self_only {
        stack.first().is_some_and(|id| matched.contains(id))
    } else {
        stack.iter().any(|id| matched.contains(id))
    }
}

/// Build a flamegraph from every stored sample matching `opts`.
///
/// The scan is consumed one Arrow record batch at a time: each batch resolves
/// only its own dictionary entries and folds straight into the tree, so the
/// full sample row vector, stack dictionary and frame dictionary are never
/// materialized together.
pub fn flamegraph(store: &Store, opts: &QueryOptions) -> Result<Flamegraph> {
    opts.validate()?;
    let query = ScanQuery::new(
        &opts.profile_type,
        opts.from_ns,
        opts.until_ns,
        &opts.selector,
    )
    .with_group_by(opts.group_by.as_deref());
    let fold_started = Instant::now();
    let mut retried = false;
    let (fg, rows_seen, stacks_seen, frames_seen, truncated) = loop {
        let mut builder = TreeBuilder::new();
        let mut remap: HashMap<u32, u32> = HashMap::new();
        let mut rows_seen = 0usize;
        let mut stacks_seen = 0usize;
        let mut frames_seen = 0usize;
        let mut stack_buf: Vec<u32> = Vec::with_capacity(160);
        let result = store.scan_batches(&query, |batch| {
            rows_seen += batch.rows.len();
            stacks_seen += batch.stacks.len();
            frames_seen += batch.frames.len();
            for (&frame_id, frame) in &batch.frames {
                if let std::collections::hash_map::Entry::Vacant(entry) = remap.entry(frame_id) {
                    let dict_id = builder.dict.intern(frame);
                    entry.insert(dict_id);
                }
            }
            let allocator_keep = opts.allocator.map(|kind| {
                batch
                    .frames
                    .iter()
                    .filter(|(_, frame)| kind.matches(frame))
                    .map(|(&id, _)| id)
                    .collect::<std::collections::HashSet<u32>>()
            });
            for row in &batch.rows {
                let Some(stack) = batch.stacks.get(&row.stack_id) else {
                    continue;
                };
                if let Some(keep) = allocator_keep.as_ref()
                    && !stack_touches(stack, keep, opts.allocator_self)
                {
                    continue;
                }
                map_stack(stack, &remap, &mut stack_buf);
                builder.add_stack(row.group.as_deref(), &stack_buf, row.value, row.samples);
            }
            Ok(())
        });
        match result {
            Ok(truncated) => {
                break (
                    builder.finish(opts.max_nodes),
                    rows_seen,
                    stacks_seen,
                    frames_seen,
                    truncated,
                );
            }
            Err(err) if crate::store::is_retired_file(&err) && !retried => {
                retried = true;
                debug!(error = %err, "a Parquet file was retired mid-query; retrying");
            }
            Err(err) => return Err(err),
        }
    };
    let mut fg = fg;
    fg.unit = opts.profile_type.unit().as_str().to_string();
    fg.truncated |= truncated;
    let fold_ms = fold_started.elapsed().as_millis() as u64;
    if fold_ms >= 200 {
        info!(
            stage = "fold",
            kind = "flamegraph",
            rows = rows_seen,
            stacks = stacks_seen,
            frames_in = frames_seen,
            nodes = fg.names.len(),
            fold_ms,
            "slow fold"
        );
    }
    Ok(fg)
}

/// One row of the "top functions" table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopEntry {
    pub name: String,
    pub module: String,
    pub file: String,
    pub line: u32,
    /// Value where this function is the leaf frame.
    pub self_value: i64,
    /// Value of every stack containing this function.
    pub total_value: i64,
}

/// The result of [`top`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopResult {
    pub items: Vec<TopEntry>,
    /// Value of every stack in the selection, i.e. the denominator for the
    /// "share of total" of each row. It is *not* the sum of `items`, which is
    /// truncated to the requested limit.
    pub total_value: i64,
}

/// Aggregate the most expensive functions, by self value.
pub fn top(store: &Store, opts: &QueryOptions, limit: usize) -> Result<TopResult> {
    opts.validate()?;
    let limit = limit.clamp(1, 1000);
    let query = ScanQuery::new(
        &opts.profile_type,
        opts.from_ns,
        opts.until_ns,
        &opts.selector,
    );
    let fold_started = Instant::now();
    let mut retried = false;
    let (dict, self_values, total_values, total_value, rows_seen, stacks_seen) = loop {
        let mut dict = FrameDict::new();
        let mut remap: HashMap<u32, u32> = HashMap::new();
        let mut self_values: Vec<u64> = Vec::new();
        let mut total_values: Vec<u64> = Vec::new();
        let mut total_value = 0u64;
        let mut rows_seen = 0usize;
        let mut stacks_seen = 0usize;
        let mut stack_buf: Vec<u32> = Vec::with_capacity(160);
        let result = store.scan_batches(&query, |batch| {
            rows_seen += batch.rows.len();
            stacks_seen += batch.stacks.len();
            for (&frame_id, frame) in &batch.frames {
                if let std::collections::hash_map::Entry::Vacant(entry) = remap.entry(frame_id) {
                    let dict_id = dict.intern(frame);
                    entry.insert(dict_id);
                }
            }
            if dict.frames.len() > self_values.len() {
                self_values.resize(dict.frames.len(), 0);
                total_values.resize(dict.frames.len(), 0);
            }
            let allocator_keep = opts.allocator.map(|kind| {
                batch
                    .frames
                    .iter()
                    .filter(|(_, frame)| kind.matches(frame))
                    .map(|(&id, _)| id)
                    .collect::<std::collections::HashSet<u32>>()
            });
            for row in &batch.rows {
                let Some(stack) = batch.stacks.get(&row.stack_id) else {
                    continue;
                };
                if let Some(keep) = allocator_keep.as_ref()
                    && !stack_touches(stack, keep, opts.allocator_self)
                {
                    continue;
                }
                map_stack(stack, &remap, &mut stack_buf);
                for (pos, &frame) in stack_buf.iter().enumerate() {
                    if frame == u32::MAX {
                        continue;
                    }
                    let frame = frame as usize;
                    if frame >= total_values.len() {
                        self_values.resize(frame + 1, 0);
                        total_values.resize(frame + 1, 0);
                    }
                    total_values[frame] = total_values[frame].saturating_add(row.value);
                    if pos == 0 {
                        self_values[frame] = self_values[frame].saturating_add(row.value);
                    }
                }
                total_value = total_value.saturating_add(row.value);
            }
            Ok(())
        });
        match result {
            Ok(_) => {
                break (
                    dict,
                    self_values,
                    total_values,
                    total_value,
                    rows_seen,
                    stacks_seen,
                );
            }
            Err(err) if crate::store::is_retired_file(&err) && !retried => {
                retried = true;
                debug!(error = %err, "a Parquet file was retired mid-query; retrying");
            }
            Err(err) => return Err(err),
        }
    };
    let mut rows: Vec<TopEntry> = dict
        .frames
        .iter()
        .enumerate()
        .map(|(i, frame)| TopEntry {
            name: frame.display_name(),
            module: frame.module.clone(),
            file: frame.file.clone(),
            line: frame.line,
            self_value: self_values.get(i).copied().unwrap_or(0) as i64,
            total_value: total_values.get(i).copied().unwrap_or(0) as i64,
        })
        .filter(|row| row.total_value > 0)
        .collect();
    rows.sort_unstable_by(|a, b| {
        b.self_value
            .cmp(&a.self_value)
            .then_with(|| b.total_value.cmp(&a.total_value))
            .then_with(|| a.name.cmp(&b.name))
    });
    rows.truncate(limit);
    let fold_ms = fold_started.elapsed().as_millis() as u64;
    if fold_ms >= 200 {
        info!(
            stage = "fold",
            kind = "top",
            rows = rows_seen,
            stacks = stacks_seen,
            frames = dict.frames.len(),
            fold_ms,
            "slow fold"
        );
    }
    Ok(TopResult {
        items: rows,
        total_value: total_value as i64,
    })
}

/// Parameters for [`timeseries`].
#[derive(Debug, Clone)]
pub struct TimeSeriesOptions {
    pub profile_type: ProfileType,
    pub from_ns: u64,
    pub until_ns: u64,
    pub selector: Selector,
    /// Width of a bucket in nanoseconds.
    pub step_ns: u64,
    /// Split each service into one series per value of this label.
    pub group_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeriesPoints {
    pub service_name: String,
    pub labels: std::collections::BTreeMap<String, String>,
    /// Value of the group-by label, when the query asked for one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub points: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimeSeries {
    pub from_ns: u64,
    pub until_ns: u64,
    pub step_ns: u64,
    pub series: Vec<SeriesPoints>,
}

/// Aggregate values into fixed-width buckets, splitting a batch's total
/// proportionally over the buckets it overlaps.
pub fn timeseries(store: &Store, opts: &TimeSeriesOptions) -> Result<TimeSeries> {
    if opts.until_ns <= opts.from_ns {
        return Err(Error::InvalidRange {
            from: opts.from_ns,
            until: opts.until_ns,
        });
    }
    let step_ns = opts.step_ns.max(1);
    let buckets = ((opts.until_ns - opts.from_ns) / step_ns).max(1) as usize;
    let buckets = buckets.min(10_000);

    let metas = store.select(
        &opts.profile_type,
        opts.from_ns,
        opts.until_ns,
        &opts.selector,
    )?;
    type Key = (
        Option<String>,
        String,
        std::collections::BTreeMap<String, String>,
    );
    let mut map: HashMap<Key, SeriesPoints> = HashMap::new();

    for meta in &metas {
        // `label=value`, matching the group frame in the flamegraph.
        let group_name = match &opts.group_by {
            Some(label) => meta.label(label).map(|value| format!("{label}={value}")),
            None => None,
        };
        let key: Key = match &opts.group_by {
            Some(_) => (
                group_name.clone(),
                String::new(),
                std::collections::BTreeMap::new(),
            ),
            None => (None, meta.service_name.clone(), meta.labels.clone()),
        };
        let grouped = opts.group_by.is_some();
        let series = map.entry(key).or_insert_with(|| SeriesPoints {
            // The bare label value stays available as a display name.
            service_name: if grouped {
                opts.group_by
                    .as_deref()
                    .and_then(|label| meta.label(label))
                    .unwrap_or("(none)")
                    .to_string()
            } else {
                meta.service_name.clone()
            },
            labels: if grouped {
                std::collections::BTreeMap::new()
            } else {
                meta.labels.clone()
            },
            group: group_name,
            points: vec![0; buckets],
        });

        let seg_start = meta.start_ns.max(opts.from_ns);
        let seg_end = meta.end_ns.min(opts.until_ns);
        if seg_end <= seg_start {
            continue;
        }
        let seg_len = (seg_end - seg_start) as u128;
        let mut pos = seg_start;
        while pos < seg_end {
            let bucket = ((pos - opts.from_ns) / step_ns) as usize;
            if bucket >= buckets {
                break;
            }
            let bucket_end = opts.from_ns + (bucket as u64 + 1) * step_ns;
            let chunk_end = bucket_end.min(seg_end);
            let chunk = (chunk_end - pos) as u128;
            let weighted = (meta.total_value as u128 * chunk) / seg_len;
            series.points[bucket] = series.points[bucket].saturating_add(weighted as i64);
            pos = chunk_end;
        }
    }

    let mut series: Vec<SeriesPoints> = map.into_values().collect();
    series.sort_unstable_by(|a, b| {
        let sa: i64 = a.points.iter().sum();
        let sb: i64 = b.points.iter().sum();
        sb.cmp(&sa)
            .then_with(|| a.service_name.cmp(&b.service_name))
    });

    Ok(TimeSeries {
        from_ns: opts.from_ns,
        until_ns: opts.until_ns,
        step_ns,
        series,
    })
}

/// Options for a baseline-versus-comparison diff.
#[derive(Debug, Clone)]
pub struct DiffOptions {
    pub profile_type: ProfileType,
    /// Start of the "before" window.
    pub baseline_from_ns: u64,
    /// End of the "before" window.
    pub baseline_until_ns: u64,
    /// Start of the "after" window.
    pub from_ns: u64,
    /// End of the "after" window.
    pub until_ns: u64,
    pub selector: Selector,
    pub max_nodes: usize,
}

/// A flamegraph annotated with two windows, Pyroscope's "comparison view".
///
/// `left` is the baseline, `right` the comparison, and `diff` is
/// `right - left`, so a positive value is a regression and a negative value an
/// improvement.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DiffFlamegraph {
    pub names: Vec<String>,
    pub levels: Vec<i64>,
    pub left: Vec<i64>,
    pub right: Vec<i64>,
    pub diff: Vec<i64>,
    pub total_left: i64,
    pub total_right: i64,
    pub unit: String,
    pub truncated: bool,
}

impl DiffFlamegraph {
    pub fn is_empty(&self) -> bool {
        self.total_left == 0 && self.total_right == 0
    }

    /// Relative change of the whole profile, in percent.
    pub fn total_ratio(&self) -> f64 {
        if self.total_left == 0 {
            if self.total_right == 0 {
                0.0
            } else {
                f64::INFINITY
            }
        } else {
            (self.total_right - self.total_left) as f64 / self.total_left as f64 * 100.0
        }
    }
}

struct DiffTree {
    dict: FrameDict,
    node_frame: Vec<u32>,
    parent: Vec<i32>,
    left_self: Vec<u64>,
    right_self: Vec<u64>,
    /// `(parent << 32) | frame` -> child node; flat for the same reason as
    /// [`TreeBuilder`]'s map.
    children: HashMap<u64, u32>,
}

impl DiffTree {
    fn new() -> Self {
        DiffTree {
            dict: FrameDict::new(),
            node_frame: vec![u32::MAX],
            parent: vec![-1],
            left_self: vec![0],
            right_self: vec![0],
            children: HashMap::new(),
        }
    }

    fn add_stack(&mut self, frames: &[u32], left: u64, right: u64) {
        let mut node = 0usize;
        for &frame in frames.iter().rev() {
            if frame == u32::MAX {
                continue;
            }
            let existing = self
                .children
                .get(&(((node as u64) << 32) | frame as u64))
                .copied();
            node = match existing {
                Some(child) => child as usize,
                None => {
                    if self.node_frame.len() >= MAX_NODES {
                        // Stop growing the tree; the value still lands on the
                        // deepest node we already have, so totals stay exact.
                        break;
                    }
                    let idx = self.node_frame.len();
                    self.node_frame.push(frame);
                    self.parent.push(node as i32);
                    self.left_self.push(0);
                    self.right_self.push(0);
                    self.children
                        .insert(((node as u64) << 32) | frame as u64, idx as u32);
                    idx
                }
            };
        }
        self.left_self[node] = self.left_self[node].saturating_add(left);
        self.right_self[node] = self.right_self[node].saturating_add(right);
    }

    fn finish(self, max_nodes: usize) -> DiffFlamegraph {
        let mut left = self.left_self.clone();
        let mut right = self.right_self.clone();
        for i in (1..left.len()).rev() {
            let p = self.parent[i] as usize;
            left[p] = left[p].saturating_add(left[i]);
            right[p] = right[p].saturating_add(right[i]);
        }
        let total_left = left[0];
        let total_right = right[0];

        // Prune the smallest leaves until the tree fits, measuring importance
        // by the sum of both windows so a node that only exists on one side
        // still survives when it matters.
        let max_nodes = max_nodes.max(2);
        let mut alive = vec![true; left.len()];
        let mut alive_children = vec![0u32; left.len()];
        for i in 1..left.len() {
            alive_children[self.parent[i] as usize] += 1;
        }
        let mut alive_count = left.len();
        let mut heap = std::collections::BinaryHeap::new();
        for i in 1..left.len() {
            if alive_children[i] == 0 {
                heap.push(std::cmp::Reverse((left[i].saturating_add(right[i]), i)));
            }
        }
        while alive_count > max_nodes {
            let Some(std::cmp::Reverse((_, idx))) = heap.pop() else {
                break;
            };
            if !alive[idx] {
                continue;
            }
            alive[idx] = false;
            alive_count -= 1;
            let p = self.parent[idx] as usize;
            alive_children[p] = alive_children[p].saturating_sub(1);
            if alive_children[p] == 0 && p != 0 {
                heap.push(std::cmp::Reverse((left[p].saturating_add(right[p]), p)));
            }
        }

        // Linked-list children, as in `TreeBuilder::finish`.
        let mut first_child = vec![u32::MAX; left.len()];
        let mut next_sibling = vec![u32::MAX; left.len()];
        for i in (1..left.len()).rev() {
            if alive[i] {
                let parent = self.parent[i] as usize;
                next_sibling[i] = first_child[parent];
                first_child[parent] = i as u32;
            }
        }
        let mut names = Vec::with_capacity(alive_count);
        let mut levels = Vec::with_capacity(alive_count);
        let mut left_out = Vec::with_capacity(alive_count);
        let mut right_out = Vec::with_capacity(alive_count);
        let mut stack: Vec<(usize, i64)> = vec![(0, -1)];
        let mut kids: Vec<usize> = Vec::new();
        while let Some((node, parent_new)) = stack.pop() {
            let new_idx = names.len();
            names.push(if node == 0 {
                "root".to_string()
            } else {
                self.dict.name(self.node_frame[node]).to_string()
            });
            levels.push(parent_new);
            left_out.push(left[node] as i64);
            right_out.push(right[node] as i64);
            kids.clear();
            let mut child = first_child[node];
            while child != u32::MAX {
                kids.push(child as usize);
                child = next_sibling[child as usize];
            }
            kids.sort_unstable_by(|a, b| (left[*b] + right[*b]).cmp(&(left[*a] + right[*a])));
            for &child in kids.iter().rev() {
                stack.push((child, new_idx as i64));
            }
        }
        let diff = left_out
            .iter()
            .zip(right_out.iter())
            .map(|(l, r)| r.saturating_sub(*l))
            .collect();
        DiffFlamegraph {
            names,
            levels,
            left: left_out,
            right: right_out,
            diff,
            total_left: total_left as i64,
            total_right: total_right as i64,
            unit: Unit::Nanoseconds.as_str().to_string(),
            truncated: self.left_self.len() > alive_count,
        }
    }
}

/// Compare two time windows and return the merged, annotated flamegraph.
pub fn diff(store: &Store, opts: &DiffOptions) -> Result<DiffFlamegraph> {
    if opts.until_ns <= opts.from_ns {
        return Err(Error::InvalidRange {
            from: opts.from_ns,
            until: opts.until_ns,
        });
    }
    if opts.baseline_until_ns <= opts.baseline_from_ns {
        return Err(Error::InvalidRange {
            from: opts.baseline_from_ns,
            until: opts.baseline_until_ns,
        });
    }
    let baseline = store.scan(&ScanQuery::new(
        &opts.profile_type,
        opts.baseline_from_ns,
        opts.baseline_until_ns,
        &opts.selector,
    ))?;
    let comparison = store.scan(&ScanQuery::new(
        &opts.profile_type,
        opts.from_ns,
        opts.until_ns,
        &opts.selector,
    ))?;

    let mut tree = DiffTree::new();
    let mut stack_buf: Vec<u32> = Vec::with_capacity(160);
    for (scan, is_baseline) in [(&baseline, true), (&comparison, false)] {
        let remap = intern_scan(scan, &mut tree.dict);
        for row in &scan.rows {
            let Some(stack) = scan.stacks.get(&row.stack_id) else {
                continue;
            };
            map_stack(stack, &remap, &mut stack_buf);
            let (left, right) = if is_baseline {
                (row.value, 0)
            } else {
                (0, row.value)
            };
            tree.add_stack(&stack_buf, left, right);
        }
    }

    let mut result = tree.finish(opts.max_nodes);
    result.unit = opts.profile_type.unit().as_str().to_string();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ReportBuilder;
    use crate::store::{Store, StoreConfig};

    fn store_with_data(name: &str) -> (Store, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("lidlesseye-q-{name}-{}", uuid::Uuid::new_v4()));
        let store = Store::open(StoreConfig::new(&dir)).unwrap();
        let mut b = ReportBuilder::new("checkout", "cpu", 1_000, 2_000).label("pod", "p1");
        b.add_stack(
            [
                Frame::new("/bin/app", "handle"),
                Frame::new("/bin/app", "serve"),
                Frame::new("/bin/app", "main"),
            ],
            500,
        );
        b.add_stack(
            [
                Frame::new("/bin/app", "encode"),
                Frame::new("/bin/app", "serve"),
                Frame::new("/bin/app", "main"),
            ],
            300,
        );
        b.add_stack(
            [
                Frame::new("/bin/app", "idle"),
                Frame::new("/bin/app", "main"),
            ],
            200,
        );
        store.append(&b.finish()).unwrap();
        (store, dir)
    }

    #[test]
    fn every_node_reports_how_many_samples_it_holds() {
        let (store, dir) = store_with_data("fg-samples");
        let opts = QueryOptions::new("cpu", 0, 10_000, Selector::default());
        let fg = flamegraph(&store, &opts).unwrap();
        assert_eq!(fg.sample_counts.len(), fg.names.len());

        // Three add_stack calls above, so the root sees three sample rows.
        assert_eq!(fg.samples, 3);
        assert_eq!(fg.sample_counts[0], 3);

        let at = |name: &str| fg.names.iter().position(|n| n == name).unwrap();
        // `serve` is on two of the three stacks and `main` on all three.
        assert_eq!(fg.sample_counts[at("serve")], 2);
        assert_eq!(fg.sample_counts[at("main")], 3);
        // A leaf keeps its own single sample, and its value stays 500: the two
        // numbers are independent, which is why both are reported.
        assert_eq!(fg.sample_counts[at("handle")], 1);
        assert_eq!(fg.values[at("handle")], 500);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn flamegraph_is_a_tree_with_inclusive_values() {
        let (store, dir) = store_with_data("fg");
        let opts = QueryOptions::new("cpu", 0, 10_000, Selector::default());
        let fg = flamegraph(&store, &opts).unwrap();
        assert_eq!(fg.total, 1000);
        assert_eq!(fg.names[0], "root");
        assert_eq!(fg.levels[0], -1);
        // main is an ancestor of everything and must sum to 1000
        let main_idx = fg.names.iter().position(|n| n == "main").unwrap();
        assert_eq!(fg.values[main_idx], 1000);
        // serve sums to 800
        let serve_idx = fg.names.iter().position(|n| n == "serve").unwrap();
        assert_eq!(fg.values[serve_idx], 800);
        // handle is a leaf with 500
        let handle_idx = fg.names.iter().position(|n| n == "handle").unwrap();
        assert_eq!(fg.values[handle_idx], 500);
        assert_eq!(fg.levels[handle_idx], serve_idx as i64);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn flamegraph_merges_batches_and_filters_labels() {
        let (store, dir) = store_with_data("merge");
        let mut b = ReportBuilder::new("checkout", "cpu", 3_000, 4_000).label("pod", "p2");
        b.add_stack(
            [
                Frame::new("/bin/app", "handle"),
                Frame::new("/bin/app", "serve"),
                Frame::new("/bin/app", "main"),
            ],
            100,
        );
        store.append(&b.finish()).unwrap();

        let all = flamegraph(
            &store,
            &QueryOptions::new("cpu", 0, 10_000, Selector::default()),
        )
        .unwrap();
        assert_eq!(all.total, 1100);

        let filtered = flamegraph(
            &store,
            &QueryOptions::new("cpu", 0, 10_000, Selector::parse(r#"{pod="p2"}"#).unwrap()),
        )
        .unwrap();
        assert_eq!(filtered.total, 100);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn top_sorts_by_self_value() {
        let (store, dir) = store_with_data("top");
        let result = top(
            &store,
            &QueryOptions::new("cpu", 0, 10_000, Selector::default()),
            10,
        )
        .unwrap();
        let rows = &result.items;
        assert_eq!(result.total_value, 1000);
        assert_eq!(rows[0].name, "handle");
        assert_eq!(rows[0].self_value, 500);
        assert_eq!(rows[0].total_value, 500);
        let main = rows.iter().find(|r| r.name == "main").unwrap();
        assert_eq!(main.self_value, 0);
        assert_eq!(main.total_value, 1000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pruning_keeps_the_tree_bounded() {
        let (store, dir) = store_with_data("prune");
        let fg = flamegraph(
            &store,
            &QueryOptions::new("cpu", 0, 10_000, Selector::default()).with_max_nodes(16),
        )
        .unwrap();
        assert!(fg.names.len() <= 16);
        assert_eq!(fg.total, 1000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wall_merges_cpu_and_off_cpu() {
        let (store, dir) = store_with_data("wall");
        let mut b = ReportBuilder::new("checkout", "off_cpu", 1_000, 2_000);
        b.add_stack(
            [
                Frame::new("/bin/app", "wait_io"),
                Frame::new("/bin/app", "main"),
            ],
            4000,
        );
        store.append(&b.finish()).unwrap();

        let fg = flamegraph(
            &store,
            &QueryOptions::new("wall", 0, 10_000, Selector::default()),
        )
        .unwrap();
        assert_eq!(fg.total, 5000);
        let wait = fg.names.iter().position(|n| n == "wait_io").unwrap();
        assert_eq!(fg.values[wait], 4000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn timeseries_distributes_batches() {
        let (store, dir) = store_with_data("ts");
        let ts = timeseries(
            &store,
            &TimeSeriesOptions {
                profile_type: ProfileType::cpu(),
                from_ns: 0,
                until_ns: 10_000,
                selector: Selector::default(),
                step_ns: 1_000,
                group_by: None,
            },
        )
        .unwrap();
        assert_eq!(ts.step_ns, 1_000);
        assert_eq!(ts.series.len(), 1);
        assert_eq!(ts.series[0].points.iter().sum::<i64>(), 1000);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn empty_store_returns_empty_flamegraph() {
        let dir = std::env::temp_dir().join(format!("lidlesseyeq-empty-{}", uuid::Uuid::new_v4()));
        let store = Store::open(StoreConfig::new(&dir)).unwrap();
        let fg = flamegraph(
            &store,
            &QueryOptions::new("cpu", 0, 10, Selector::default()),
        )
        .unwrap();
        assert!(fg.is_empty());
        assert_eq!(fg.names, vec!["root"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn group_by_adds_a_frame_per_label_value() {
        let (store, dir) = store_with_data("group");
        let mut b = ReportBuilder::new("checkout", "cpu", 3_000, 4_000).label("pod", "p2");
        b.add_stack([Frame::new("/bin/app", "main")], 250);
        store.append(&b.finish()).unwrap();

        let fg = flamegraph(
            &store,
            &QueryOptions::new("cpu", 0, 10_000, Selector::default())
                .with_group_by(Some("pod".to_string())),
        )
        .unwrap();
        assert_eq!(fg.total, 1250);
        // Root's children are the two pods.
        let groups: Vec<&str> = fg
            .levels
            .iter()
            .enumerate()
            .filter(|(_, level)| **level == 0)
            .map(|(i, _)| fg.names[i].as_str())
            .collect();
        assert_eq!(groups.len(), 2);
        assert!(groups.contains(&"pod=p1"), "{groups:?}");
        assert!(groups.contains(&"pod=p2"), "{groups:?}");

        // service_name works as a group-by key too.
        let by_service = flamegraph(
            &store,
            &QueryOptions::new("cpu", 0, 10_000, Selector::default())
                .with_group_by(Some("service_name".to_string())),
        )
        .unwrap();
        assert_eq!(
            by_service
                .levels
                .iter()
                .filter(|level| **level == 0)
                .count(),
            1
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn diff_reports_both_windows() {
        let (store, dir) = store_with_data("diff");
        // A second window where handle got twice as expensive and idle halved.
        let mut b = ReportBuilder::new("checkout", "cpu", 5_000, 6_000).label("pod", "p1");
        b.add_stack(
            [
                Frame::new("/bin/app", "handle"),
                Frame::new("/bin/app", "serve"),
                Frame::new("/bin/app", "main"),
            ],
            1_000,
        );
        b.add_stack(
            [
                Frame::new("/bin/app", "idle"),
                Frame::new("/bin/app", "main"),
            ],
            100,
        );
        store.append(&b.finish()).unwrap();

        let result = diff(
            &store,
            &DiffOptions {
                profile_type: ProfileType::cpu(),
                baseline_from_ns: 0,
                baseline_until_ns: 2_000,
                from_ns: 4_000,
                until_ns: 7_000,
                selector: Selector::default(),
                max_nodes: 1000,
            },
        )
        .unwrap();
        assert_eq!(result.total_left, 1000);
        assert_eq!(result.total_right, 1100);
        assert_eq!(result.diff[0], 100);
        let handle = result.names.iter().position(|n| n == "handle").unwrap();
        assert_eq!(result.left[handle], 500);
        assert_eq!(result.right[handle], 1000);
        assert_eq!(result.diff[handle], 500);
        let idle = result.names.iter().position(|n| n == "idle").unwrap();
        assert_eq!(result.diff[idle], -100);
        assert!((result.total_ratio() - 10.0).abs() < 1e-9);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A comparison against itself must be exactly zero, with no rounding or
    /// frame-dictionary drift. The UI can only promise that if both windows
    /// arrive identical; this test pins the other half of the contract.
    #[test]
    fn diff_of_identical_windows_is_zero() {
        let (store, dir) = store_with_data("diff-same");
        let result = diff(
            &store,
            &DiffOptions {
                profile_type: ProfileType::cpu(),
                baseline_from_ns: 0,
                baseline_until_ns: 7_000,
                from_ns: 0,
                until_ns: 7_000,
                selector: Selector::default(),
                max_nodes: 1000,
            },
        )
        .unwrap();
        assert_eq!(result.total_left, result.total_right);
        assert!(
            result.diff.iter().all(|delta| *delta == 0),
            "identical windows produced a delta: {:?}",
            result.diff
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn timeseries_group_by_splits_series() {
        let (store, dir) = store_with_data("ts-group");
        let mut b = ReportBuilder::new("checkout", "cpu", 3_000, 4_000).label("pod", "p2");
        b.add_stack([Frame::new("/bin/app", "main")], 100);
        store.append(&b.finish()).unwrap();

        let ts = timeseries(
            &store,
            &TimeSeriesOptions {
                profile_type: ProfileType::cpu(),
                from_ns: 0,
                until_ns: 10_000,
                selector: Selector::default(),
                step_ns: 1_000,
                group_by: Some("pod".to_string()),
            },
        )
        .unwrap();
        assert_eq!(ts.series.len(), 2);
        let groups: Vec<&str> = ts
            .series
            .iter()
            .map(|s| s.group.as_deref().unwrap_or(""))
            .collect();
        assert!(groups.contains(&"pod=p1"), "{groups:?}");
        assert!(groups.contains(&"pod=p2"), "{groups:?}");
        // The bare value stays available as the series display name.
        let names: Vec<&str> = ts.series.iter().map(|s| s.service_name.as_str()).collect();
        assert!(names.contains(&"p1"), "{names:?}");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
