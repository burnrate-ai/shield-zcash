# Builds zcash-devtool (https://github.com/zcash/zcash-devtool), the official
# librustzcash-based CLI wallet that Shield for Zcash drives on testnet.
# Pinned to a known commit so the build is reproducible.
FROM rust:1-bookworm AS build
ARG DEVTOOL_REV=8bb1378341765f2f0c88499a0b35581f24c905c1
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler clang && rm -rf /var/lib/apt/lists/*
RUN git clone https://github.com/zcash/zcash-devtool.git /src && cd /src && git checkout ${DEVTOOL_REV}
WORKDIR /src
# At this commit `pczt sign` signs Orchard, Sapling and transparent spends but not Ironwood
# (NU8) spends, so a PCZT spending testnet Ironwood notes fails extraction with
# MissingSpendAuthSig. Patch 0001 (written for Shield) adds Ironwood signing.
# Patch 0002 (written for Shield) adds `pczt facts`, a JSON description of a PCZT checked
# against the wallet's own full viewing key (raw recipients, note commitments, change by
# key, memo recovered with the outgoing viewing key, expiry height), and lets `pczt create`
# take a ZIP 321 request with several payments.
COPY patches/ /patches/
RUN git apply /patches/0001-pczt-sign-ironwood.patch /patches/0002-pczt-facts-and-zip321-create.patch
RUN cargo build --release --locked && strip target/release/zcash-devtool

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/zcash-devtool /usr/local/bin/zcash-devtool
WORKDIR /wallet
ENTRYPOINT ["zcash-devtool"]
