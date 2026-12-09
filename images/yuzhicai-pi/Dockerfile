ARG BASE_IMAGE=fc-e2b-registry.cn-beijing.cr.aliyuncs.com/runtime/base:v0.0.52
FROM ${BASE_IMAGE}

ARG PROXY
ARG NO_PROXY
ARG no_proxy

RUN export HTTP_PROXY="${PROXY:-}" HTTPS_PROXY="${PROXY:-}" \
           http_proxy="${PROXY:-}" https_proxy="${PROXY:-}" \
 && apt-get \
      -o Acquire::http::Proxy="${PROXY:-}" \
      -o Acquire::https::Proxy="${PROXY:-}" \
      update \
 && DEBIAN_FRONTEND=noninteractive apt-get \
      -o Acquire::http::Proxy="${PROXY:-}" \
      -o Acquire::https::Proxy="${PROXY:-}" \
      install -y --no-install-recommends \
      ca-certificates curl docker.io docker-cli docker-compose extrepo iptables \
 && extrepo enable mise \
 && apt-get \
      -o Acquire::http::Proxy="${PROXY:-}" \
      -o Acquire::https::Proxy="${PROXY:-}" \
      update \
 && DEBIAN_FRONTEND=noninteractive apt-get \
      -o Acquire::http::Proxy="${PROXY:-}" \
      -o Acquire::https::Proxy="${PROXY:-}" \
      install -y --no-install-recommends mise \
 && usermod -aG docker user \
 && rm -rf /var/lib/apt/lists/*

ENV PATH="/home/user/.local/share/mise/shims:${PATH}"

RUN sudo -u user -H env \
      HTTP_PROXY="${PROXY:-}" HTTPS_PROXY="${PROXY:-}" \
      http_proxy="${PROXY:-}" https_proxy="${PROXY:-}" \
      NO_PROXY="${NO_PROXY:-}" no_proxy="${no_proxy:-${NO_PROXY:-}}" \
      /usr/bin/mise use -g fd@latest rg@latest pi@latest
