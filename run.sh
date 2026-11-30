#!/bin/sh
# Run TVBox Web from source, without Docker, on Debian/Ubuntu-like Linux or Termux (Android).
# Mirrors docker/entrypoint.sh: web (PORT), jar spider runtime (SPIDER_PORT), headless sniffer (SNIFFER_PORT).
#
#   ./run.sh start | stop | restart | status
#   ./run.sh logs [web|spider|sniffer]      last 100 lines
#
# Env: DATA_DIR (default <repo>/data, git-ignored), PORT 8686, FONGMI_PORT 9978, SPIDER_PORT 9966,
#      SNIFFER_PORT 9980, ENABLE_SPIDER/ENABLE_SNIFFER (0 disables), CHROMIUM_PATH, JAVA_XMX (512m),
#      ADMIN_PASSWORD (initial admin password, first start only).
set -e
ROOT=$(cd "$(dirname "$0")" && pwd)
DATA=${DATA_DIR:-$ROOT/data}
mkdir -p "$DATA" && DATA=$(cd "$DATA" && pwd) # absolute: launch() changes directory before writing pid files
RUN=$DATA/run
PORT=${PORT:-8686}
SPIDER_PORT=${SPIDER_PORT:-9966}
SNIFFER_PORT=${SNIFFER_PORT:-9980}
case "${PREFIX:-}" in *com.termux*) TERMUX=1 ;; *) TERMUX= ;; esac

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Check the cmdline too: a stale pid may now belong to an unrelated process.
alive() {
  [ -f "$RUN/$1.pid" ] || return 1
  pid=$(cat "$RUN/$1.pid")
  case $1 in web) want=server/index.js ;; spider) want=tvbox.runtime.Main ;; *) want=sniffer.js ;; esac
  if kill -0 "$pid" 2>/dev/null && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "$want"; then return 0; fi
  rm -f "$RUN/$1.pid"; return 1
}

hint() {
  if [ -n "$TERMUX" ]; then say "  install: pkg install $1"; else say "  install: sudo apt-get install -y --no-install-recommends $2"; fi
}

check_node() {
  command -v node >/dev/null || { say "node not found"; hint nodejs nodejs; exit 1; }
  # node:sqlite (server/db.js) needs Node 22.5+
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)' \
    || die "Node $(node -v) is too old; need 22.5 or newer"
}

find_chromium() {
  for c in "${CHROMIUM_PATH:-}" chromium-headless-shell chromium chromium-browser; do
    [ -n "$c" ] || continue
    p=$(command -v "$c" 2>/dev/null) && [ -x "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}

# bionic names for jar NDK libraries on glibc, as in the Dockerfile; not needed on Termux.
android_libs() {
  d=/lib/$(uname -m)-linux-gnu
  [ -e "$d/libc.so.6" ] || d=/usr/lib/$(uname -m)-linux-gnu
  [ -e "$d/libc.so.6" ] || return 0
  mkdir -p "$RUN/android-libs" && cd "$RUN/android-libs"
  ln -sf "$d/libc.so.6" libc.so; ln -sf "$d/libm.so.6" libm.so; ln -sf "$d/libdl.so.2" libdl.so
  for l in liblog libandroid libstdc++ libc++_shared libjnigraphics libOpenSLES libEGL libGLESv2; do [ -e $l.so ] || ln -sf "$d/libdl.so.2" $l.so; done
  if [ -e "$d/libz.so.1" ]; then ln -sf "$d/libz.so.1" libz.so; fi
  a=$(uname -m)
  # rm first: cp onto the symlink would overwrite the system glibc when run as root.
  for f in liblog.so libc.so; do
    if [ -f "$ROOT/spider-runtime/android-shim/$a/$f" ]; then rm -f "$f"; cp "$ROOT/spider-runtime/android-shim/$a/$f" "$f"; fi
  done
  cd "$ROOT"
}

# The tracked jar is upstream's build; with a JDK, build ours from spider-runtime/src (rebuilt when the source is newer).
runtime_jar() {
  src=$ROOT/spider-runtime; out=$RUN/runtime; jar=$out/build/spider-runtime.jar
  if ! command -v javac >/dev/null; then
    say "javac not found: using the prebuilt runtime jar, which may lack fixes in spider-runtime/src" >&2; hint openjdk-17 openjdk-17-jdk-headless >&2
    echo "$src/build/spider-runtime.jar"; return
  fi
  if [ ! -f "$jar" ] || [ -n "$(find "$src/src" "$src/lib" "$src/build.sh" -newer "$jar" | head -n 1)" ]; then
    # build.sh compiles next to itself; copy it with src, link lib (find does not descend a symlinked src)
    rm -rf "$out" && mkdir -p "$out" && cp -R "$src/src" "$src/build.sh" "$out/" && ln -s "$src/lib" "$out/lib"
    sh "$out/build.sh" >&2
  fi
  echo "$jar"
}

# `cd; cmd &`, not `cd && cmd &`: the latter makes $! a subshell.
launch() { # name dir command...
  name=$1; dir=$2; shift 2
  if alive "$name"; then say "$name already running (pid $(cat "$RUN/$name.pid"))"; return 0; fi
  cd "$dir"
  nohup "$@" >>"$RUN/$name.log" 2>&1 &
  echo $! > "$RUN/$name.pid"
  cd "$ROOT"
}

start() {
  check_node
  mkdir -p "$RUN" "$DATA/spider"
  # Runtime and sniffer listen on all interfaces; without a token any LAN host could run jars through them.
  if [ ! -s "$RUN/token" ]; then (umask 077; od -An -tx1 -N16 /dev/urandom | tr -d ' \n' > "$RUN/token"); fi
  token=$(cat "$RUN/token")
  export LANG=C.UTF-8 LC_ALL=C.UTF-8 NODE_ENV=production TZ=${TZ:-Asia/Shanghai} NODE_TLS_REJECT_UNAUTHORIZED=0
  export DATA_DIR=$DATA PORT JS_WORKERS=${JS_WORKERS:-2} SEARCH_CONCURRENCY=${SEARCH_CONCURRENCY:-5}
  export IDLE_UNLOAD_MIN=${IDLE_UNLOAD_MIN:-10} CALL_TIMEOUT_S=${CALL_TIMEOUT_S:-40} IDLE_CLOSE_S=${IDLE_CLOSE_S:-120} MAX_PAGES=${MAX_PAGES:-2}
  export SPIDER_RUNTIME_TOKEN=$token SNIFFER_TOKEN=$token

  SPIDER_RUNTIME=; SNIFFER_URL=
  if [ "${ENABLE_SPIDER:-1}" != 0 ]; then
    if command -v java >/dev/null; then
      libpath=
      if [ -z "$TERMUX" ]; then
        android_libs; libpath=$RUN/android-libs
        [ -e /system/bin/sh ] || say "note: some spiders exec /system/bin/sh; create it with: sudo mkdir -p /system/bin && sudo ln -sf /bin/sh /system/bin/sh"
      fi
      jar=$(runtime_jar)
      # no OpenJ9-only flags from the Dockerfile: this is HotSpot
      launch spider "$ROOT/spider-runtime" env LD_LIBRARY_PATH="$libpath" DATA_DIR="$DATA/spider" PORT="$SPIDER_PORT" RUNTIME_TOKEN="$token" \
        java -Xmx"${JAVA_XMX:-512m}" -Dfile.encoding=UTF-8 -cp "$jar:lib/*" tvbox.runtime.Main
      SPIDER_RUNTIME=http://127.0.0.1:$SPIDER_PORT
    else
      say "java not found: jar spiders disabled"; hint openjdk-17 openjdk-17-jdk-headless
    fi
  fi
  if [ "${ENABLE_SNIFFER:-1}" != 0 ]; then
    if chrome=$(find_chromium); then
      [ -d "$ROOT/sniffer/node_modules" ] || (cd "$ROOT/sniffer" && npm ci --omit=dev --no-audit --no-fund) # npm ci keeps the pinned lockfile
      launch sniffer "$ROOT/sniffer" env PORT="$SNIFFER_PORT" CHROMIUM_PATH="$chrome" node sniffer.js
      SNIFFER_URL=http://127.0.0.1:$SNIFFER_PORT
    else
      say "no Chromium found: browser sniffer disabled"
      [ -n "$TERMUX" ] || hint chromium chromium-headless-shell
    fi
  fi
  export SPIDER_RUNTIME SNIFFER_URL
  logged=$(wc -c 2>/dev/null < "$RUN/web.log" || echo 0)
  launch web "$ROOT" node --no-warnings server/index.js
  # Android suspends a backgrounded Termux otherwise
  if [ -n "$TERMUX" ] && command -v termux-wake-lock >/dev/null; then termux-wake-lock || true; fi
  sleep 2
  status
  # only this start's log lines: an older password line may be stale
  tail -c +$((logged + 1)) "$RUN/web.log" 2>/dev/null | grep "Initial admin account" || true
}

stop() {
  for n in web sniffer spider; do
    if alive "$n"; then kill "$(cat "$RUN/$n.pid")" 2>/dev/null || true; fi
  done
  i=0; while [ $i -lt 10 ]; do
    left=; for n in web sniffer spider; do if alive "$n"; then left=1; fi; done
    [ -z "$left" ] && break; sleep 0.5; i=$((i + 1))
  done
  for n in web sniffer spider; do
    if alive "$n"; then kill -9 "$(cat "$RUN/$n.pid")" 2>/dev/null || true; fi
    rm -f "$RUN/$n.pid"
  done
  if [ -n "$TERMUX" ] && command -v termux-wake-unlock >/dev/null; then termux-wake-unlock || true; fi
  say stopped
}

status() {
  for n in web spider sniffer; do
    if alive "$n"; then say "$n: running (pid $(cat "$RUN/$n.pid"))"; else say "$n: stopped"; fi
  done
  alive web || return 0
  node -e 'fetch(process.argv[1]).then(r=>console.log("web: http://<this host>:"+process.argv[2]+" health "+r.status),e=>console.log("web: not answering yet ("+e.message+")"))' \
    "http://127.0.0.1:$PORT/healthz" "$PORT"
}

cd "$ROOT"
case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  logs) tail -n 100 "$RUN/${2:-web}.log" ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
