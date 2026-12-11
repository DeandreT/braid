# Braid runtime images. Build from the repository root with the classic builder or BuildKit:
#   docker build -f deploy/container/Dockerfile --target braid -t braid:local .
#   docker build -f deploy/container/Dockerfile --target edge -t braid-edge:local .
#   docker build -f deploy/container/Dockerfile --target braid-worker -t braid-worker:local .
#   docker build -f deploy/container/Dockerfile --target braid-mapping-endpoint -t braid-mapping-endpoint:local .
# See docs/runtime-packaging.md. Every base image is pinned by digest.

ARG BUN_IMAGE=docker.io/oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
ARG ASPNET_IMAGE=mcr.microsoft.com/dotnet/aspnet:10.0.12-noble@sha256:222759b391a1aaf241166672c8f99b2d4ada452e7b5319f3c6e8f265a37b5ad4
ARG CADDY_IMAGE=docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
ARG DOCKER_CLI_IMAGE=docker.io/library/docker:29.8.1-cli@sha256:018edbc908e08fcc9dbf029c812c34251e9b4719e6f71ca0e5eae2a987d014ca

# Same-replica edge for the trustedProxyOneHop host transport.
FROM ${CADDY_IMAGE} AS edge
COPY LICENSE /usr/share/doc/braid/LICENSE
# File capabilities would make exec fail once every capability is dropped; port 8080 needs none.
RUN setcap -r /usr/bin/caddy
COPY deploy/container/Caddyfile /etc/braid/Caddyfile
ENV XDG_CONFIG_HOME=/tmp/caddy/config XDG_DATA_HOME=/tmp/caddy/data
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/usr/bin/caddy", "run", "--config", "/etc/braid/Caddyfile", "--adapter", "caddyfile"]

FROM ubuntu@sha256:f610ab94648195aa356059f5b41d6085c9d4d903c072430cdd1af7bdb646106b AS edit-assets
ENV CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup CARGO_TARGET_DIR=/opt/braid-target \
    CARGO_BUILD_JOBS=2 CARGO_INCREMENTAL=0 RUSTUP_USE_CURL=1 PATH=/opt/cargo/bin:$PATH CARGO_NET_GIT_FETCH_WITH_CLI=true
RUN apt-get update && apt-get install --no-install-recommends -y build-essential ca-certificates curl git python3 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /work
COPY engines/ferrule-host engines/ferrule-host
COPY engines/ferrule-edit-wasm engines/ferrule-edit-wasm
COPY tools/edit-core tools/edit-core
RUN python3 tools/edit-core/build.py --install --destination /package/edit --manifest /package/edit-assets.generated.ts
RUN cp "$(rustc +1.98.1 --print sysroot)/share/doc/rust/COPYRIGHT-library.html" /package/edit/third-party/rust-std-COPYRIGHT.html

FROM ${BUN_IMAGE} AS web
ARG BRAID_VERSION=""
ARG BRAID_SOURCE_ARCHIVE=""
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NG_BUILD_MAX_WORKERS=2
WORKDIR /src
COPY .bun-version package.json bun.lock bunfig.toml ./
COPY apps/web/package.json apps/web/package.json
RUN test "$(bun --version)" = "$(cat .bun-version)" && bun install --frozen-lockfile
COPY apps/web apps/web
COPY LICENSE LICENSE
COPY --from=edit-assets /package/edit apps/web/public/edit
COPY --from=edit-assets /package/edit-assets.generated.ts apps/web/src/edit/edit-assets.generated.ts
RUN bun run build && bun apps/web/tools/package-notices.mjs "$BRAID_VERSION" "$BRAID_SOURCE_ARCHIVE"

FROM ${ASPNET_IMAGE} AS build
# The pinned SDK band is published as an archive, not as an SDK image.
ARG DOTNET_SDK_VERSION=10.0.112
ARG DOTNET_SDK_SHA512=1ac949dfd3929855e3a102a5b12f843967a784ad2d911dfcfff6abdf81a2e78bccf25ddc055547de02b36133bf792aaf97fcba8db8aa6b52ac2e018b86935d05
USER root
RUN apt-get update \
    && apt-get install --yes --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl --fail --silent --show-error --location --retry 3 --output /tmp/dotnet-sdk.tar.gz \
        "https://builds.dotnet.microsoft.com/dotnet/Sdk/${DOTNET_SDK_VERSION}/dotnet-sdk-${DOTNET_SDK_VERSION}-linux-x64.tar.gz" \
    && echo "${DOTNET_SDK_SHA512}  /tmp/dotnet-sdk.tar.gz" | sha512sum --check --status \
    && tar --extract --gzip --file /tmp/dotnet-sdk.tar.gz --directory /usr/share/dotnet \
    && rm /tmp/dotnet-sdk.tar.gz
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 DOTNET_ADD_GLOBAL_TOOLS_TO_PATH=false DOTNET_PROCESSOR_COUNT=2
WORKDIR /src
COPY global.json ./
COPY migrations migrations
# Self-authored native examples are embedded in the API assembly.
COPY engines/ferrule-host/tests/fixtures engines/ferrule-host/tests/fixtures
COPY dotnet dotnet
COPY docs/user-guide docs/user-guide
RUN dotnet restore dotnet/apps/Braid.Server/Braid.Server.csproj --locked-mode \
    && for tool in DatabaseTool StorageTool MaintenanceTool SessionKeyTool; do \
        dotnet restore "dotnet/tools/Braid.$tool/Braid.$tool.csproj" --locked-mode || exit 1; done
COPY --from=web /src/apps/web/dist/braid/browser apps/web/dist/braid/browser
RUN dotnet publish dotnet/apps/Braid.Server/Braid.Server.csproj --configuration Release --no-restore \
        --output /out/app/server -p:UseAppHost=false -p:OpenApiGenerateDocuments=false \
    && test -f /out/app/server/wwwroot/index.html \
    && for tool in database:DatabaseTool storage:StorageTool maintenance:MaintenanceTool session-keys:SessionKeyTool; do \
        dotnet publish "dotnet/tools/Braid.${tool#*:}/Braid.${tool#*:}.csproj" --configuration Release --no-restore \
            --output "/out/app/tools/${tool%%:*}" -p:UseAppHost=false || exit 1; done \
    && install -d -m 0700 /out/state/braid/storage /out/state/braid/keys /out/state/run/secrets

# Server and one-shot operator commands share one image and one dependency closure.
FROM ${ASPNET_IMAGE} AS braid
COPY LICENSE /usr/share/doc/braid/LICENSE
COPY --from=build /out/app /app
COPY deploy/container/braid-entrypoint.sh /app/bin/braid-entrypoint
COPY --from=build --chown=1654:1654 /out/state/braid /var/lib/braid
COPY --from=build --chown=1654:1654 /out/state/run /run/braid
USER 1654:1654
WORKDIR /app
ENTRYPOINT ["/app/bin/braid-entrypoint"]
CMD ["server"]

FROM ${DOCKER_CLI_IMAGE} AS docker-cli

# Hosted inspection worker: Braid.Worker with the Docker CLI. It runs the Ferrule image through a
# Docker daemon for the Session server, which reaches it only over the pinned inspection transport.
# These stages come last so the classic builder does not build them for the other targets.
FROM build AS worker-build
RUN dotnet restore dotnet/apps/Braid.Worker/Braid.Worker.csproj --locked-mode \
    && dotnet publish dotnet/apps/Braid.Worker/Braid.Worker.csproj --configuration Release --no-restore \
        --output /out/worker -p:UseAppHost=false

FROM ${ASPNET_IMAGE} AS braid-worker
COPY LICENSE /usr/share/doc/braid/LICENSE
COPY --from=worker-build /out/worker /app/worker
COPY deploy/container/braid-entrypoint.sh /app/bin/braid-entrypoint
COPY --from=docker-cli /usr/local/bin/docker /usr/bin/docker
COPY --from=build --chown=1654:1654 /out/state/run /run/braid
USER 1654:1654
WORKDIR /app
ENTRYPOINT ["/app/bin/braid-entrypoint"]
CMD ["worker"]

# Machine-facing mapping endpoint for one registered target, with the release operator tool that qualifies
# builds and activates releases for it. No Docker CLI, curl or package manager: health is the host's own
# HTTP probe of /v1/health/live and /v1/health/ready.
FROM build AS endpoint-build
RUN dotnet restore dotnet/apps/Braid.MachineEndpoint/Braid.MachineEndpoint.csproj --locked-mode \
    && dotnet restore dotnet/tools/Braid.ReleaseTool/Braid.ReleaseTool.csproj --locked-mode \
    && dotnet publish dotnet/apps/Braid.MachineEndpoint/Braid.MachineEndpoint.csproj --configuration Release --no-restore \
        --output /out/endpoint -p:UseAppHost=false -p:OpenApiGenerateDocuments=false \
    && dotnet publish dotnet/tools/Braid.ReleaseTool/Braid.ReleaseTool.csproj --configuration Release --no-restore \
        --output /out/tools/release -p:UseAppHost=false -p:OpenApiGenerateDocuments=false

FROM ${ASPNET_IMAGE} AS braid-mapping-endpoint
COPY LICENSE /usr/share/doc/braid/LICENSE
COPY --from=endpoint-build /out/endpoint /app/endpoint
COPY --from=endpoint-build /out/tools /app/tools
COPY deploy/container/braid-entrypoint.sh /app/bin/braid-entrypoint
COPY --from=build --chown=1654:1654 /out/state/run /run/braid
USER 1654:1654
WORKDIR /app
EXPOSE 8080
ENTRYPOINT ["/app/bin/braid-entrypoint"]
CMD ["endpoint"]

# Local profile only: the Docker compiled runtime drives the host Docker daemon, which is equivalent to host root.
FROM braid-mapping-endpoint AS braid-mapping-endpoint-local-docker
COPY --from=docker-cli /usr/local/bin/docker /usr/bin/docker
