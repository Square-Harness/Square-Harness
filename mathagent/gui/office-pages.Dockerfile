# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

# Optional viewer only. The server sends one validated document on stdin.
FROM python:3.12.13-slim-trixie@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    libreoffice-writer-nogui libreoffice-calc-nogui fonts-liberation fonts-crosextra-carlito \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --user-group --no-create-home --home-dir /tmp --shell /usr/sbin/nologin viewer
LABEL org.squareharness.office-pages="1"
USER 10001:10001
WORKDIR /tmp
ENV HOME=/tmp
ENTRYPOINT ["sh", "-ec", "cat > document.$1 && timeout -k 2 $2 soffice --headless --norestore -env:UserInstallation=file:///tmp/profile --convert-to pdf document.$1 >/dev/null && cat document.pdf", "office-pages"]
