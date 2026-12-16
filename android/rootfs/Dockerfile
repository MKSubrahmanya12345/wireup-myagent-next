# The Linux environment that ships inside the WireUp Android APK.
#
# Built natively on the target architecture (arm64 for phones, amd64 for the
# x86_64 emulator build) by android/scripts/build-rootfs.sh, then exported as
# a plain tarball. On the phone it runs under proot, like Termux's
# proot-distro, so opencode, Python, Node and arduino-cli get a normal glibc
# Linux userland.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1

# Runtime for the app (python3, nodejs) plus the everyday shell tools a
# Termux-like environment is expected to have. build-essential lets pip build
# any wheel that has no prebuilt binary for this architecture.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates curl wget git openssh-client less nano vim-tiny \
      procps psmisc iproute2 iputils-ping dnsutils file unzip zip xz-utils bzip2 \
      tzdata locales sudo tmux htop jq ripgrep \
      python3 python3-venv python3-pip python3-dev build-essential pkg-config \
      libffi-dev libssl-dev \
      nodejs npm \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /usr/share/man/* /usr/share/info/* \
 && find /usr/share/doc -type f ! -name copyright -delete

COPY opt/wireup /opt/wireup

# One venv for the backend and the local agent, like the desktop installer.
RUN python3 -m venv /opt/wireup/venv \
 && /opt/wireup/venv/bin/pip install --upgrade pip wheel setuptools \
 && /opt/wireup/venv/bin/pip install \
      -r /opt/wireup/python/backend/requirements.txt \
      -r /opt/wireup/python/langgraph-agent/requirements.txt \
 && /opt/wireup/venv/bin/python -c "import backend.app" \
 && /opt/wireup/venv/bin/python -c "import lgraph_agent" \
 && find /opt/wireup -type d -name __pycache__ -prune -exec rm -rf {} + \
 && /opt/wireup/venv/bin/python -m compileall -q /opt/wireup/python /opt/wireup/venv/lib >/dev/null || true
ENV PYTHONPATH=/opt/wireup/python:/opt/wireup/python/langgraph-agent

# arduino:avr and the default libraries are baked in (small); rp2040 and
# esp32 download in the background on the phone (android/rootfs/arduino-extra.sh).
RUN chmod 0755 /opt/wireup/bin/* /opt/wireup/android/*.sh \
 && ln -sf /opt/wireup/bin/opencode /usr/local/bin/opencode \
 && ln -sf /opt/wireup/bin/arduino-cli /usr/local/bin/arduino-cli \
 && ARDUINO_DIRECTORIES_DATA=/opt/wireup/arduino15-seed \
    ARDUINO_DIRECTORIES_DOWNLOADS=/opt/wireup/arduino15-seed/staging \
    ARDUINO_DIRECTORIES_USER=/opt/wireup/arduino-user-seed \
    sh -c 'arduino-cli core update-index \
      && arduino-cli core install arduino:avr \
      && arduino-cli lib install "Adafruit BusIO" "Adafruit GFX Library" "Adafruit SSD1306" "ArduinoJson" \
      && rm -rf /opt/wireup/arduino15-seed/staging' \
 && opencode --version \
 && node --version

# proot runs everything as a fake root; make the shell feel like home.
RUN printf '%s\n' \
      'export PATH=/opt/wireup/bin:/opt/wireup/venv/bin:$PATH' \
      'export ARDUINO_DIRECTORIES_DATA=/root/.arduino15' \
      'export ARDUINO_DIRECTORIES_USER=/root/Arduino' \
      'export PYTHONPATH=/opt/wireup/python:/opt/wireup/python/langgraph-agent' \
      > /etc/profile.d/wireup.sh \
 && printf 'nameserver 8.8.8.8\nnameserver 1.1.1.1\n' > /etc/resolv.conf.wireup
