#!/usr/bin/env bash
# 影像效能量測 runner，由 tools/performance.mjs video 呼叫；環境與 M3 真實影像驗收相同，不調低任何正式限制。
# 官方受控端以指定解析度啟動，console 由待測來源建置並使用專屬映像標籤，不覆寫其他測試的映像。
set +x
set -euo pipefail
unset DEBUG PWDEBUG
: "${RDWEB_PERF_RESULT:?}" "${RDWEB_PERF_SOURCE:?}" "${RDWEB_PERF_RESOLUTION:?}"
work=$(dirname "$RDWEB_PERF_RESULT")
official=(docker compose -f frontend/e2e/docker/docker-compose.rustdesk-test.yml)
console=(docker compose -f "$RDWEB_PERF_SOURCE/deploy/dev/docker-compose.spikes.yml"
  -f frontend/e2e/docker/docker-compose.browser-login-test.yml
  -f frontend/e2e/docker/docker-compose.reconnect-test.yml -f "$work/images.json")
owned=0
console_owned=0
suite_pid=''
# 只清本 runner 啟動的 stack，保留 volumes 與宿主 RustDesk。
cleanup() {
  if [[ "$console_owned" == 1 ]]; then "${console[@]}" down; fi
  if [[ "$owned" == 1 ]]; then "${official[@]}" down; fi
}
# 先讓測試寫完部分結果並關閉瀏覽器，再由 EXIT 清理容器。
stop() {
  trap '' INT TERM
  if [[ -n "$suite_pid" ]]; then
    # Playwright 只對 SIGINT 做完整收尾。
    kill -INT "$suite_pid" 2>/dev/null || true
    wait "$suite_pid" || true
  fi
  exit 130
}
trap cleanup EXIT
trap stop INT TERM

revision=$(git -C "$RDWEB_PERF_SOURCE" rev-parse --short=12 HEAD)
printf '{"services":{"backend":{"image":"rdweb-perf-dev-api:%s"},"web":{"image":"rdweb-perf-dev-web:%s"},"ingress":{"image":"rdweb-perf-dev-web:%s"}}}' \
  "$revision" "$revision" "$revision" > "$work/images.json"
# 受控端畫面大小必須由本次啟動決定，因此不沿用任何既有 stack。
if [[ -n "$("${console[@]}" ps --all --quiet)" || -n "$("${official[@]}" ps --all --quiet)" ]]; then
  echo '測試 stack 已存在，請先確認並停止後再量測。' >&2
  exit 2
fi
export RDWEB_TARGET_SCREEN=$RDWEB_PERF_RESOLUTION
owned=1
"${official[@]}" build hbbs target
"${official[@]}" up -d --wait --wait-timeout 90 hbbs hbbr target
node frontend/e2e/scripts/wait-rustdesk-online.mjs
node frontend/e2e/scripts/test-rustdesk-clock.mjs
# 右半部播放固定的公開動畫，提供持續變化的畫面；大小隨解析度等比增加，不遮住判定用時鐘。
width=${RDWEB_PERF_RESOLUTION%x*}
height=${RDWEB_PERF_RESOLUTION#*x}
animation="$((width / 2 - 20))x$((height - 440))+$((width / 2))+400"
"${official[@]}" exec -T -d target ico -geometry "$animation" -size "$((height / 3))x$((height / 3))" \
  -faces -noedges -sleep 0.033
"${official[@]}" exec -T target sh -c 'sleep 1; pgrep -x ico > /dev/null'

RDWEB_RUSTDESK_PUBLIC_KEY=$("${official[@]}" exec -T hbbs cat /public-key/id_ed25519.pub)
RDWEB_RUSTDESK_TARGET_ID=$("${official[@]}" exec -T target rustdesk --get-id)
RDWEB_RUSTDESK_PASSWORD=$("${official[@]}" exec -T target cat /test-state/password)
RDWEB_PERF_PEER=$("${official[@]}" exec -T target rustdesk --version | tr -cd '0-9.')
SECRET_KEY=$(node -p "require('node:crypto').randomBytes(32).toString('base64')")
VAULT_KEY=$(node -p "require('node:crypto').randomBytes(32).toString('base64')")
RDWEB_E2E_USERNAME=e2e-admin
RDWEB_E2E_PASSWORD=$(node -p "require('node:crypto').randomBytes(24).toString('base64')")
BOOTSTRAP_ADMIN_USERNAME=$RDWEB_E2E_USERNAME
BOOTSTRAP_ADMIN_PASSWORD=$RDWEB_E2E_PASSWORD
APP_BASE_PATH=/rdweb
PREFIX_MODE=preserve
# 所有情境都經量測代理的 18080，未節流時只轉送，讓有無延遲的對照走相同路徑。
RDWEB_DEV_PORT=18081
export RDWEB_RUSTDESK_PUBLIC_KEY RDWEB_RUSTDESK_TARGET_ID RDWEB_RUSTDESK_PASSWORD RDWEB_PERF_PEER SECRET_KEY VAULT_KEY
export RDWEB_E2E_USERNAME RDWEB_E2E_PASSWORD BOOTSTRAP_ADMIN_USERNAME BOOTSTRAP_ADMIN_PASSWORD APP_BASE_PATH PREFIX_MODE RDWEB_DEV_PORT
console_owned=1
"${console[@]}" build
"${console[@]}" up -d --wait --wait-timeout 90
RDWEB_PERF_BACKEND=$("${console[@]}" ps --quiet backend)
RDWEB_PERF_WEB=$("${console[@]}" ps --quiet web)
RDWEB_PERF_TARGET=$("${official[@]}" ps --quiet target)
export RDWEB_PERF_BACKEND RDWEB_PERF_WEB RDWEB_PERF_TARGET
# 直接執行 Playwright CLI，終止訊號不經 corepack／pnpm 多層轉送。
(cd frontend && exec node node_modules/@playwright/test/cli.js test --config e2e/config/playwright.performance.config.ts) &
suite_pid=$!
wait "$suite_pid"
suite_pid=''
