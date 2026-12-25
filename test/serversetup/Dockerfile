# Test image for serversetup.sh: Debian with the packages it installs, and
# stand-ins for systemctl/systemd-run/apt-get (no systemd in a container).
FROM debian:bookworm-slim
RUN apt-get update -q && apt-get install -y -q --no-install-recommends \
      wireguard-tools nftables openssh-server openssh-client sudo iproute2 procps \
      passwd netbase ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY stubs/ /usr/local/bin/
RUN chmod 755 /usr/local/bin/* && mkdir -p /run/sshd
CMD ["sleep", "infinity"]
