# Go heap profiling

LidlessEye reads the heap profiles that Go programs keep for themselves.
Nothing is injected into the target and no Go code has to be recompiled: the
reader walks `/proc`, finds Go processes, and asks each one for its own
`runtime/mbuckets` heap sample.

This is the **only** live-memory reader in 0.4.x. The JVM/JFR reader and the
native (malloc/bpftime) allocator reader were removed because they cost far
more than they returned.

## It is off until you switch it on

Reading a heap stops that process's scheduler for a few milliseconds, so it is
a per-workload decision:

1. Open **Service map**, click a workload card.
2. In the drawer header press **Go heap**. The first press explains the cost.
3. Wait one flush (10 s) plus one directive poll (30 s).

The switch is stored server-side in `profiling-directives.json`
(`go_heap` is the only kind; older files that named `jvm` or `alloc` are
dropped on load and rewritten).

Same thing over HTTP:

```bash
kubectl -n disk port-forward svc/le-disk-lidlesseye 4040:4040
# body has to be a file: PowerShell mangles inline JSON
printf %s '{"workload":"kube-system/coredns","kind":"go_heap","enabled":true}' > dir.json
curl -s -X PUT http://127.0.0.1:4040/api/v1/profiling/directives \
     -H 'Content-Type: application/json' --data-binary @dir.json
curl -s http://127.0.0.1:4040/api/v1/profiling/directives
```

`workloads` lists what is switched on, `readers.go_heap` explains the cost,
`readers.unsupported` names the readers that no longer exist.

## What you get

Two profile types, keyed by `service_name` and tagged
`profile_source=go-runtime`, `runtime=go`, `temporality=cumulative`:

| type | meaning | how to read it |
|---|---|---|
| `inuse_space` | bytes live in the heap now | a gauge: use the last value, never sum |
| `alloc_space` | bytes allocated since start | a counter: compare stacks, not totals |

```bash
# heap in use per Go workload, last hour
curl -s "http://127.0.0.1:4040/api/v1/memory/coverage?range=1h" | jq '.workloads[] | {workload, runtime, inuse_bytes}'
# where the live bytes sit
curl -s "http://127.0.0.1:4040/api/v1/flamegraph?type=inuse_space&range=1h" | jq '.total'
```

The Memory page shows the same numbers under `Language = Go` with an
`In use` column; expand a row for the window trend and the process table.

## Why a switch can be on and still show nothing

The reader reports every reason it left a target out, so check the agent log
before assuming the switch did not work:

| log line | meaning | fix |
|---|---|---|
| `Go heap binary rejected reason="stripped"` | no `.symtab` at all | ship symbols, or build without `-s -w` |
| `Go heap binary rejected reason="no buckets"` | symbols exist, `runtime.mbuckets` does not | not a Go program, or its linker dropped the profiler |
| `Go heap sample is not switched on` | the group did not match the allow list | switch on the name the service map shows |
| `read the Go heap ... buckets=0` | read fine, heap empty | the process has not allocated yet |
| `Go heap targets left out skipped={"stripped": N}` | the count of such targets this scan | see above |

Verified on a real cluster in 0.4.10: one node-exporter binary that had been
reported as `stripped` was in fact readable — the first version required
`runtime.MemProfileRate`, which that build does not publish. With that made
optional the reader walks 1174 buckets and reports `inuse_space` /
`alloc_space` again.

## Known boundary: stripped binaries

The reader locates the Go heap through the binary's own symbols
(`runtime.mbuckets`), which live in `.symtab`. A Go image whose symbol table was
stripped (`-ldflags="-s -w"`, or `strip` after the build) keeps `.gopclntab`, and
that names functions only — it cannot give a variable's address. Such a binary is
skipped, with the count in `skipped={"stripped": N}`.

The reader does **not** try to guess the address from `runtime.moduledata` or
`g`: those describe the module layout and the current goroutine, not the
location of one global, and any offset that works for one Go version breaks on
the next. Two things are planned instead:

- debug-symbol artifacts matched by ELF build id: read
  `/proc/<pid>/exe`'s build id, find the separately published symbol file, take
  `runtime.mbuckets` from it, and apply the target's load bias. The production
  image stays stripped, and nothing is injected into the target.

What has been built: the agent now reports `reason=binary_stripped` through
`POST /api/v1/capabilities` for a workload whose switch is on and whose scan
produced **no** heap data, and clears that row once data flows again. A workload
where some processes are readable and others are not keeps its `active` state:
marking it degraded would paint a working reader red, which is the failure mode
this project has been avoiding since the first dashboard. Measured on 0.4.14:
`{"reader":"go_heap","state":"degraded","reason":"binary_stripped","pods_reported":2}`
for the node-exporter switch, while its `alloc_space` series kept arriving every
30 s.

## Demonstration, end to end

```bash
# 1. a Go workload that keeps its symbols
kubectl -n default get pods -l app.kubernetes.io/name=prometheus-node-exporter

# 2. switch it on
printf %s '{"workload":"default/kube-prometheus-stack-prometheus-node-exporter","kind":"go_heap","enabled":true}' > dir.json
curl -s -X PUT http://127.0.0.1:4040/api/v1/profiling/directives -H 'Content-Type: application/json' --data-binary @dir.json

# 3. wait one flush, then look
sleep 45
curl -s "http://127.0.0.1:4040/api/v1/series?range=10m" | jq '.series[] | select(.profile_source=="go-runtime") | {service_name, profile_type, total_value}'

# 4. switch it back off, and watch the type stop growing
curl -s -X PUT http://127.0.0.1:4040/api/v1/profiling/directives -H 'Content-Type: application/json' -d '{"workload":"...","kind":"go_heap","enabled":false}'
```

## Memory budget

DuckDB runs with `memory_limit = 4GB` by default (`duckdb_memory_limit()` in
`crates/lidlesseye-core/src/store.rs`). That is a ceiling, not a reservation:
an idle service sits near 150 MB. The limit is high because a small one evicts
the frame dictionary and every flamegraph re-reads it (124 ms per query instead
of 4 ms).
