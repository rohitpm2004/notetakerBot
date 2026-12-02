#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
export CHROME_USER_DATA_DIR="${CHROME_USER_DATA_DIR:-/tmp/chrome-profile}"
export CHROME_REMOTE_DEBUGGING_ADDRESS="${CHROME_REMOTE_DEBUGGING_ADDRESS:-127.0.0.1}"
export CHROME_REMOTE_DEBUGGING_PORT="${CHROME_REMOTE_DEBUGGING_PORT:-9222}"
export CHROME_CDP_PROXY_ADDRESS="${CHROME_CDP_PROXY_ADDRESS:-0.0.0.0}"
export CHROME_CDP_PROXY_PORT="${CHROME_CDP_PROXY_PORT:-9223}"
export CHROME_WINDOW_SIZE="${CHROME_WINDOW_SIZE:-1280,800}"
export CHROME_URL="${CHROME_URL:-about:blank}"
CHROME_WINDOW_SIZE_FOR_CHROME="${CHROME_WINDOW_SIZE/x/,}"
XVFB_SCREEN_SIZE="${CHROME_WINDOW_SIZE/,/x}"

mkdir -p "$CHROME_USER_DATA_DIR" /tmp/.X11-unix /run/user/1001
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 || true

Xvfb "$DISPLAY" -screen 0 "${XVFB_SCREEN_SIZE}x24" -ac +extension RANDR >/tmp/xvfb.log 2>&1 &
xvfb_pid="$!"

# Wait for Xvfb to be ready
for i in $(seq 1 10); do
  if [ -e "/tmp/.X11-unix/X${DISPLAY#*:}" ]; then
    break
  fi
  sleep 0.2
done

if command -v pulseaudio >/dev/null 2>&1; then
  pulseaudio -D --exit-idle-time=-1 --disallow-exit --log-target=stderr 2>/dev/null || true
  sleep 0.5
  export PULSE_SERVER=unix:/run/user/1001/pulse/native
  pactl unload-module module-suspend-on-idle 2>/dev/null || true
  pactl load-module module-null-sink sink_name=virtual_output sink_properties=device.description="Virtual_Output" 2>/dev/null || true
  pactl load-module module-virtual-source source_name=virtual_source master=virtual_output.monitor 2>/dev/null || true
  pactl load-module module-native-protocol-tcp auth-anonymous=1 port=4713 2>/dev/null || true
  pactl set-default-sink virtual_output 2>/dev/null || true
  pactl set-default-source virtual_source 2>/dev/null || true
fi

cat >/tmp/chrome-cdp-nginx.conf <<EOF
pid /tmp/nginx.pid;
error_log /dev/stderr warn;

events {}

http {
  access_log off;
  client_body_temp_path /tmp/nginx-client-body;
  proxy_temp_path /tmp/nginx-proxy;
  fastcgi_temp_path /tmp/nginx-fastcgi;
  uwsgi_temp_path /tmp/nginx-uwsgi;
  scgi_temp_path /tmp/nginx-scgi;

  server {
    listen ${CHROME_CDP_PROXY_ADDRESS}:${CHROME_CDP_PROXY_PORT};

    location / {
      proxy_http_version 1.1;
      proxy_set_header Host 127.0.0.1:${CHROME_REMOTE_DEBUGGING_PORT};
      proxy_set_header Upgrade \$http_upgrade;
      proxy_set_header Connection "upgrade";
      # Chrome reports its DevTools socket using the (rewritten) Host header, so
      # /json* responses contain ws://127.0.0.1:${CHROME_REMOTE_DEBUGGING_PORT}/...
      # which a remote client (e.g. the bot in another container) can't reach.
      # Rewrite it back to the address the client used so connectOverCDP's second
      # hop comes through this proxy. Disable upstream compression so sub_filter
      # can see the body.
      proxy_set_header Accept-Encoding "";
      sub_filter_types application/json;
      sub_filter_once off;
      sub_filter "127.0.0.1:${CHROME_REMOTE_DEBUGGING_PORT}" "\$http_host";
      proxy_pass http://127.0.0.1:${CHROME_REMOTE_DEBUGGING_PORT};
    }
  }
}
EOF

nginx -c /tmp/chrome-cdp-nginx.conf -g 'daemon off;' &
nginx_pid="$!"

cleanup() {
  kill "$nginx_pid" >/dev/null 2>&1 || true
  if [ -n "${chrome_pid:-}" ]; then
    kill "$chrome_pid" >/dev/null 2>&1 || true
  fi
  kill "$xvfb_pid" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

google-chrome-stable \
  --remote-debugging-address="$CHROME_REMOTE_DEBUGGING_ADDRESS" \
  --remote-debugging-port="$CHROME_REMOTE_DEBUGGING_PORT" \
  --remote-allow-origins='*' \
  --user-data-dir="$CHROME_USER_DATA_DIR" \
  --window-size="$CHROME_WINDOW_SIZE_FOR_CHROME" \
  --window-position=0,0 \
  --force-device-scale-factor=1 \
  --auto-accept-this-tab-capture \
  --enable-usermedia-screen-capturing \
  --allow-http-screen-capture \
  --auto-select-desktop-capture-source="Entire screen" \
  --autoplay-policy=no-user-gesture-required \
  --use-fake-ui-for-media-stream \
  --no-first-run \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --disable-background-timer-throttling \
  --disable-backgrounding-occluded-windows \
  --disable-renderer-backgrounding \
  --alsa-output-device=pulse \
  --audio-output-channels=2 \
  --enable-features=PulseaudioLoopbackForScreenShare,MediaRecorder \
  --no-sandbox \
  "$CHROME_URL" &
chrome_pid="$!"

wait -n "$nginx_pid" "$chrome_pid"
