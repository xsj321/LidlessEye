# Dashboard feature walkthrough

[中文](demo.zh-CN.md) · [Dashboard guide](USAGE.md) · [README](../README.md)

The Crystal screenshots show the production dashboard connected to a local development cluster. The protocol screenshot uses the synthetic `shop-demo` dataset. Values and resource names reflect the selected tenant and time range.

## Start the demo

From the repository root, run `./scripts/demo.sh` with Docker available. Open the printed address. The script creates a disposable container and seeds profiles. For the larger service-map example, run `node scripts/seed-ecommerce.mjs --hours 1 --window 600 --no-verify` against the server and select the `shop-demo` tenant. Stop the demo with `./scripts/demo.sh --stop`.

## Explore the service map

Choose a time range, then use **Find a node** to locate a workload. Scroll to zoom, drag to pan, and use **Fit to view** to restore the full topology. Select a node or open its neighbourhood to inspect peers and available SLO, instance, CPU, memory, network, DNS, SQL and profiling tabs. Available data depends on the collector and selected interval.

Open **Show chart** to select a narrower window. Drag across the plot to make a selection, drag either handle to resize it, or drag inside to move it. Use **Full** to restore the whole range.

![Crystal service map with the Liquid Glass time selection](images/crystal-service-map.png)

## Inspect a connection

Hover over a connection to see its protocol, endpoint resource types, observed new connections per second and RTT when available. The current palette highlights the active connection. A missing protocol is shown as TCP.

![Protocol hover with endpoint types and connection metrics](images/map-protocol.png)

## Explore the overview and profiles

Open **Overview** to review ingestion and agent status. Use **Flamegraph** to search frames and zoom into a stack, or **Top functions** and **Time series** to explore aggregate activity. **SQL** shows observed statements when SQL capture data is available.

![Crystal Overview with ingestion metrics and the Liquid Glass auto-refresh switch](images/crystal-overview.png)

Under **Settings**, choose Ocean Blue, Mint Green, Rose Pink or Graphite Amber. The display mode can follow the system or use Light or Dark.

For filters, time selection and profiling controls, see the [dashboard guide](USAGE.md).
