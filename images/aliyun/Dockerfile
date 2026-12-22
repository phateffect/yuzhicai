ARG BASE_IMAGE=fc-e2b-registry.cn-beijing.cr.aliyuncs.com/runtime/base:v0.0.52
FROM ${BASE_IMAGE}

ARG MISE_DEFAULT_TOOLS="fd@latest rg@latest"
ARG BUILD_HTTP_PROXY
ARG BUILD_HTTPS_PROXY
ARG BUILD_NO_PROXY

RUN export HTTP_PROXY="${BUILD_HTTP_PROXY:-}" HTTPS_PROXY="${BUILD_HTTPS_PROXY:-}" \
           http_proxy="${BUILD_HTTP_PROXY:-}" https_proxy="${BUILD_HTTPS_PROXY:-}" \
           NO_PROXY="${BUILD_NO_PROXY:-}" no_proxy="${BUILD_NO_PROXY:-}" \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl docker.io docker-cli docker-compose extrepo iptables \
      gcc libc6-dev zlib1g-dev binutils \
 && extrepo enable mise \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mise \
 && usermod -aG docker user \
 && rm -rf /var/lib/apt/lists/*

ENV PATH="/home/user/.local/share/mise/shims:${PATH}"

RUN sudo -u user -H env \
      HTTP_PROXY="${BUILD_HTTP_PROXY:-}" HTTPS_PROXY="${BUILD_HTTPS_PROXY:-}" \
      http_proxy="${BUILD_HTTP_PROXY:-}" https_proxy="${BUILD_HTTPS_PROXY:-}" \
      NO_PROXY="${BUILD_NO_PROXY:-}" no_proxy="${BUILD_NO_PROXY:-}" \
      /usr/bin/mise use -g ${MISE_DEFAULT_TOOLS}
