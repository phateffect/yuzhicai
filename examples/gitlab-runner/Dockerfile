# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:24-bookworm-slim
ARG BUILD_IMAGE=node:24-bookworm
ARG GITLAB_RUNNER_VERSION=18.9.0
ARG GITLAB_RUNNER_ARCH=amd64

FROM ${BUILD_IMAGE} AS build
WORKDIR /src
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM ${BUILD_IMAGE} AS prod-deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM ${NODE_IMAGE} AS runtime
ARG GITLAB_RUNNER_VERSION
ARG GITLAB_RUNNER_ARCH
ARG GITLAB_RUNNER_SHA256=

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/*

# The host binary, the guest template and runner.toml runnerVersion must match.
RUN set -eux; \
    url="https://gitlab-runner-downloads.s3.amazonaws.com/v${GITLAB_RUNNER_VERSION}/binaries/gitlab-runner-linux-${GITLAB_RUNNER_ARCH}"; \
    curl --fail --show-error --silent --location --retry 3 --output /usr/local/bin/gitlab-runner "$url"; \
    if [ -n "${GITLAB_RUNNER_SHA256}" ]; then \
      echo "${GITLAB_RUNNER_SHA256}  /usr/local/bin/gitlab-runner" | sha256sum --check --status; \
    fi; \
    chmod 755 /usr/local/bin/gitlab-runner

RUN groupadd --system --gid 10001 yzc \
 && useradd --system --uid 10001 --gid 10001 --home-dir /var/lib/yzc --shell /bin/bash --no-create-home yzc \
 && install -d -o yzc -g yzc -m 700 \
      /var/lib/yzc \
      /data \
      /data/yuzhicai \
      /data/runner \
      /builds \
      /cache/gitlab \
      /etc/gitlab-runner \
      /config

COPY examples/gitlab-runner/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /src/dist ./dist
COPY migrations ./migrations

RUN chmod 755 /usr/local/bin/docker-entrypoint.sh /app/dist/cli/main.js /app/dist/runner/main.js \
 && ln -sf /app/dist/runner/main.js /usr/local/bin/yzc-runner \
 && ln -sf /app/dist/cli/main.js /usr/local/bin/yzc

ENV HOME=/var/lib/yzc \
    XDG_CONFIG_HOME=/config \
    XDG_DATA_HOME=/data \
    NODE_ENV=production \
    PATH=/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /var/lib/yzc
USER yzc

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["gitlab-runner", "run", "--config", "/etc/gitlab-runner/config.toml", "--working-directory", "/data/runner"]
