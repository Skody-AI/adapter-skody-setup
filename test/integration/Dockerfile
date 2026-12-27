FROM ubuntu:24.04 AS standalone

# Check the executable before adding any packages to Ubuntu.
COPY fixture/setup /setup
RUN ["/setup", "--help"]
RUN ["/setup", "--version"]

FROM ubuntu:24.04

# A minimal VM baseline. Docker, Compose, cron, Node and Bun are deliberately absent.
# D-Bus provides the standard systemd interface used by timedatectl on Ubuntu Server.
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends systemd-sysv dbus \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

ENV container=docker
COPY fixture/ /fixture/
COPY --from=standalone /setup /fixture/setup
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
