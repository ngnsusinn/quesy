FROM python:3.13-slim-bookworm

ARG TARGETARCH
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl fontconfig fonts-cmu; \
    rm -rf /var/lib/apt/lists/*; \
    case "$TARGETARCH" in \
      amd64) arch=x86_64; checksum=8533d07f9ccbd7a65824b9e0459041bca34af1eb33daba48f59215593753a3b7 ;; \
      arm64) arch=aarch64; checksum=b10954a95404f3ab2328d2fa59a5ebab8e657f893fab096f98be8db7c0c979b8 ;; \
      *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-${arch}-unknown-linux-musl.tar.gz" -o /tmp/tectonic.tar.gz; \
    echo "$checksum  /tmp/tectonic.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/tectonic.tar.gz -C /usr/local/bin tectonic; \
    rm /tmp/tectonic.tar.gz; \
    tectonic --version; \
    mkdir /var/cache/tectonic; \
    chown 10001:10001 /var/cache/tectonic

ENV TECTONIC_CACHE_DIR=/var/cache/tectonic \
    TECTONIC_UNTRUSTED_MODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /opt/tectonic
COPY backend/templates/ex_test.sty tectonic/smoke.tex tectonic/server.py ./

USER 10001:10001
RUN set -eux; \
    tectonic --outdir /tmp smoke.tex; \
    rm /tmp/smoke.pdf

EXPOSE 8090
CMD ["python", "server.py"]
