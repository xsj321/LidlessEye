# Dashboard stage.
#
# The UI is embedded into the binary at compile time and is not committed, so it
# has to exist before `cargo build` runs. Building it in its own stage keeps
# Node out of the Rust image and lets the npm layer cache independently of the
# Rust sources; `sync` writes the static export into `web/dist`, which
# `lidlesseye-server`'s build script mirrors into the crate's `ui/` for
# `rust-embed`.
FROM node:22-bookworm-slim AS ui

WORKDIR /ui
COPY web/package.json web/package-lock.json ./
# `npm ci` from a lockfile generated on Windows leaves the native lightningcss
# binary out of the tree: the platform packages are optional dependencies, and
# the lock records the win32 one as resolved. On a cold cache that surfaces as
# `Cannot find module '../lightningcss.linux-x64-gnu.node'` from tailwind's
# postcss plugin, so the Linux package is installed explicitly and copied where
# lightningcss looks for it before the build runs.
RUN npm ci --no-audit --no-fund \
    && npm install --no-save --no-audit --no-fund lightningcss-linux-x64-gnu@1.33.0 \
    && cp node_modules/lightningcss-linux-x64-gnu/lightningcss.linux-x64-gnu.node \
        node_modules/lightningcss/lightningcss.linux-x64-gnu.node
COPY web ./
RUN npm run build && npm run sync

# Build stage.
#
# The eBPF object is compiled here, so the builder needs clang/llvm even though
# the runtime image does not. `cargo build` also downloads the prebuilt
# `libduckdb.so` into target/release/build/.../out; copy it to a fixed path so
# the runtime stage can install it next to the binary.
FROM rust:1.98-bookworm AS builder

# The default mirror is the official one; a build arg lets a network that
# struggles with Fastly use a regional mirror instead.
ARG APT_MIRROR=deb.debian.org

RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        clang \
        llvm \
        libelf-dev \
        libzstd-dev \
        pkg-config \
        ca-certificates \
        git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY web ./web
# The dashboard comes from the Node stage; the copies above carry the sources
# only, because `.dockerignore` drops any local `web/dist` and `ui/`.
# Seed `ui/` from the same export as `web/dist`: rust-embed expands `ui/` while
# build.rs runs, and having build.rs copy a fresh export over a stale `ui/`
# mid-compile can make the folder vanish from under it. Seeded from identical
# bytes, mirror() is a no-op and the folder stays stable at expansion time.
COPY --from=ui /ui/dist ./web/dist
RUN rm -rf crates/lidlesseye-server/ui && cp -a web/dist crates/lidlesseye-server/ui
# A dummy `main` keeps the dependency layer cacheable when only sources change.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    LIDLESSEYE_BUILD_BPF=1 cargo build --release -p lidlesseye \
    && cp target/release/lidlesseye /usr/local/bin/lidlesseye \
    && cp "$(find target/release/build -name libduckdb.so -type f -print -quit)" \
          /usr/local/lib/libduckdb.so

# Runtime stage.
#
# Debian bookworm: the same distro the binary is built on. Nothing else is
# needed at run time — the allocator reader was removed with the userspace
# eBPF runtime, so there is no libelf/libstdc++/glibc-2.38 dependency left.
FROM debian:bookworm-slim

ARG APT_MIRROR=deb.debian.org

LABEL org.opencontainers.image.title="LidlessEye" \
      org.opencontainers.image.description="Continuous eBPF profiling server and agent" \
      org.opencontainers.image.licenses="Apache-2.0"

RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates tini libelf1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/local/bin/lidlesseye /usr/local/bin/lidlesseye
COPY --from=builder /usr/local/lib/libduckdb.so /usr/local/lib/libduckdb.so
# libduckdb.so is a C++ library; /usr/local/lib is in Debian's default
# loader path once ldconfig has refreshed the cache.
RUN ldconfig

# The default data directory; mount a volume here in production.
VOLUME ["/var/lib/lidlesseye"]

# The agent DaemonSet runs with `hostPID`, so PID 1 inside the container is the
# node's init rather than tini. Registering tini as a child subreaper keeps it
# reaping the collector's children there too (and silences its warning).
ENV RUST_LOG=lidlesseye=info,lidlesseye_core=info \
    LD_LIBRARY_PATH=/usr/local/lib \
    TINI_SUBREAPER=1
EXPOSE 4040

# `tini` reaps the zombie processes the eBPF collector can inherit in a
# container PID namespace.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/lidlesseye"]
CMD ["serve", "--data-dir", "/var/lib/lidlesseye", "--listen", "0.0.0.0:4040"]
