# lakespace-gateway: the LakeSpace engine's Flight SQL gateway (engine/crates/lakespace-gateway),
# the HTTP front door, lakespace-server (engine/crates/lakespace-server), and the
# distributed scheduler/executor, lakespace-worker (engine/crates/lakespace-worker).
# Built from the engine workspace with its pinned toolchain and lockfile;
# the runtime image holds the binary only and runs as an unprivileged user.

FROM rust:1.95.0-bookworm@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1 AS build
# aws-lc-sys (TLS) builds with CMake.
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY engine/ ./
# Parallel rustc jobs; empty means one per CPU. A builder with little memory
# (prod-local on an 8 GiB Docker VM) passes 1: two of the largest crates
# compiling at once are killed for memory there.
ARG LAKESPACE_CARGO_JOBS=
RUN cargo build --locked --release ${LAKESPACE_CARGO_JOBS:+--jobs "$LAKESPACE_CARGO_JOBS"} \
      -p lakespace-gateway --bin lakespace-gateway \
      -p lakespace-server --bin lakespace-server \
      -p lakespace-worker --bin lakespace-worker

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10010 --no-create-home lakespace-gateway
COPY --from=build /src/target/release/lakespace-gateway /usr/local/bin/lakespace-gateway
COPY --from=build /src/target/release/lakespace-server /usr/local/bin/lakespace-server
COPY --from=build /src/target/release/lakespace-worker /usr/local/bin/lakespace-worker
USER lakespace-gateway
ENTRYPOINT ["/usr/local/bin/lakespace-gateway"]
