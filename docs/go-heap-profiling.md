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

## Known boundary: stripped binaries

The reader locates the Go heap through the binary's own symbols
(`runtime.mbuckets` and friends). **A Go binary built with `-ldflags="-s -w"`
or stripped in the image cannot be read**, and the agent says so:

```
DEBUG Go binary has no heap symbols (stripped?)
DEBUG Go heap targets left out skipped={"no symbols": 160}
```

On a stock Kubernetes node that is most Go binaries, so expect the switch to
produce nothing for them. Workarounds today:

- ship the image with symbols (`go build` without `-s -w`, or
  `strip --strip-debug` instead of full strip);
- keep the debug sidecar of that image;
- prefer per-process runtime endpoints (pprof) for those workloads.

A symbol-free reader (struct offsets from the module data) is not implemented.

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
