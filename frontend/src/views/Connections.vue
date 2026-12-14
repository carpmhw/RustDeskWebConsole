<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { usePreferencesStore } from '../stores/preferences'
import { formatTimestamp } from '../utils/dateTime'
import { AutoRefresh } from '../utils/autoRefresh'
import { HttpError } from '../api/client'
import type { ActiveConnection } from '../api/management'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import ConnectionSettings from '../components/ConnectionSettings.vue'
defineOptions({ name: 'ConnectionsView' })

const { t, te } = useI18n()
const auth = useAuthStore()
const preferences = usePreferencesStore()
const rows = ref<ActiveConnection[]>([])
const busy = ref(false)
const error = ref<string | null>(null)
const done = ref(false)
// 首次查詢完成前不顯示空狀態，避免載入中誤判為沒有連線。
const loaded = ref(false)
// 已連線時間以每秒更新的「現在」計算，不另發 API。
const now = ref(Date.now())
const confirmDialog = ref<InstanceType<typeof ConfirmDialog> | null>(null)
// 最後一次成功取得資料的時間；本機計時持續走，但這個值只在成功時更新。
const lastUpdated = ref<number | null>(null)
// 暫時網路錯誤保留舊資料並標示可能過期；授權失效則清空並停止自動更新。
const stale = ref(false)
const authLost = ref(false)
const autoEnabled = ref(false)
const refreshing = ref(false)
const confirming = ref(false)
const controller = new AbortController()
let ticker: ReturnType<typeof setInterval> | null = null
let revision = 0
let alive = true
// 背景更新只在頁面可見、沒有刷新、確認或中斷操作時啟動，不與手動操作重疊。
const autoRefresh = new AutoRefresh(
  () => background(),
  () =>
    document.visibilityState !== 'hidden' && !busy.value && !refreshing.value && !confirming.value,
)
const errorText = computed(() =>
  error.value === 'connection_ended'
    ? t('connectionsUI.alreadyEnded')
    : t(te('errors.' + error.value) ? 'errors.' + error.value : 'errors.service_unavailable'),
)
const updatedText = computed(() =>
  lastUpdated.value === null
    ? ''
    : formatTimestamp(
        new Date(lastUpdated.value).toISOString(),
        preferences.timeZone,
        preferences.locale,
      ),
)

// 成功結果整批替換並記錄更新時間，清除過期與授權失效標記。
function adopt(items: ActiveConnection[]): void {
  rows.value = items
  loaded.value = true
  lastUpdated.value = Date.now()
  stale.value = false
  authLost.value = false
}
// 授權失效清空受限資料並停止自動更新；其他失敗保留舊資料、標示可能過期。
function failed(failure: unknown): void {
  if (failure instanceof HttpError && (failure.status === 401 || failure.status === 403)) {
    autoRefresh.setEnabled(false)
    autoEnabled.value = false
    rows.value = []
    loaded.value = false
    lastUpdated.value = null
    stale.value = false
    authLost.value = true
  } else if (loaded.value) stale.value = true
}
// 使用者明確讀取作用中連線（可依一般流程續期）；離頁後晚到的回應不更新畫面。
async function load(): Promise<void> {
  const current = ++revision
  busy.value = true
  error.value = null
  try {
    const value = await auth.request<{ items: ActiveConnection[] }>(
      'api/v1/connections',
      'GET',
      undefined,
      controller.signal,
    )
    if (!alive || current !== revision) return
    adopt(value.items)
  } catch (failure) {
    if (!alive || current !== revision) return
    error.value = auth.errorCode(failure)
    failed(failure)
  } finally {
    if (alive && current === revision) busy.value = false
  }
}
// 背景更新不續期：401 不 refresh，只停止並提示手動恢復；不顯示頁首錯誤以免每 30 秒打斷。
async function background(): Promise<void> {
  const current = ++revision
  refreshing.value = true
  try {
    const value = await auth.backgroundRequest<{ items: ActiveConnection[] }>(
      'api/v1/connections',
      controller.signal,
    )
    if (alive && current === revision) adopt(value.items)
  } catch (failure) {
    if (alive && current === revision && auth.errorCode(failure) !== 'cancelled') failed(failure)
  } finally {
    if (alive) refreshing.value = false
  }
}
// 開關自動更新；只存在本頁記憶體，預設關閉。
function toggleAuto(event: Event): void {
  autoEnabled.value = (event.target as HTMLInputElement).checked
  autoRefresh.setEnabled(autoEnabled.value)
}
// 手動重新整理，並清除前一次的中斷結果訊息。
function refresh(): void {
  done.value = false
  void load()
}
// 經確認對話框同意後才強制中斷，完成後重新讀取列表。
async function terminate(row: ActiveConnection): Promise<void> {
  const text = t('connectionsUI.confirmText', {
    user: row.user_name ?? '—',
    target: row.target_name ?? '—',
  })
  // 確認期間暫停背景更新；確認對象鎖定為點擊時的連線識別，不因列表更新改選其他列。
  if (busy.value) return
  confirming.value = true
  const confirmed = await confirmDialog.value?.ask(text)
  confirming.value = false
  if (!confirmed || !alive) return
  busy.value = true
  error.value = null
  done.value = false
  let outcome: string | null = null
  try {
    await auth.request('api/v1/connections/' + row.id + '/terminate', 'POST', {}, controller.signal)
    if (!alive) return
    done.value = true
  } catch (failure) {
    // 連線已自行結束時只提示並重新載入，絕不改中斷其他列。
    outcome =
      failure instanceof HttpError && failure.status === 404
        ? 'connection_ended'
        : auth.errorCode(failure)
  } finally {
    if (alive) busy.value = false
  }
  if (!alive) return
  // 重新載入會清除錯誤訊息，因此中斷結果在載入之後才顯示。
  await load()
  if (alive && outcome) error.value = outcome
}
// 依顯示偏好時區呈現開始時間。
function started(row: ActiveConnection): string {
  return formatTimestamp(row.started_at, preferences.timeZone, preferences.locale)
}
// 已連線時間：時、分、秒。
function elapsed(row: ActiveConnection): string {
  const seconds = Math.max(0, Math.floor((now.value - Date.parse(row.started_at)) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return t('connectionsUI.elapsed', { hours, minutes, seconds: seconds % 60 })
}
// 以 1024 進位呈現位元組。
function bytes(value: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${unit ? size.toFixed(1) : size} ${units[unit]}`
}
onMounted(() => {
  ticker = setInterval(() => {
    now.value = Date.now()
  }, 1000)
  void load()
})
// 離頁取消請求並停止計時與自動更新排程。
onBeforeUnmount(() => {
  alive = false
  autoRefresh.dispose()
  controller.abort()
  if (ticker !== null) clearInterval(ticker)
})
</script>

<template>
  <main class="app-main">
    <div class="page-intro">
      <div>
        <h1>{{ t('connectionsUI.title') }}</h1>
        <p>{{ t('connectionsUI.hint') }}</p>
      </div>
      <button type="button" class="secondary" :disabled="busy || refreshing" @click="refresh">
        {{ t('connectionsUI.refresh') }}
      </button>
    </div>
    <div class="page-stack">
      <p v-if="error" class="error-message" role="alert">{{ errorText }}</p>
      <div class="connections-freshness" data-testid="connections-freshness">
        <p v-if="lastUpdated !== null" data-testid="connections-updated">
          {{ t('connectionsUI.lastUpdated', { time: updatedText }) }}
        </p>
        <label class="check-label"
          ><input
            type="checkbox"
            data-testid="connections-auto"
            :checked="autoEnabled"
            :disabled="authLost"
            @change="toggleAuto"
          />{{ t('connectionsUI.autoRefresh') }}</label
        >
      </div>
      <p v-if="stale" class="notice" role="status" data-testid="connections-stale">
        {{ t('connectionsUI.stale') }}
        <button type="button" class="text-button" :disabled="busy || refreshing" @click="refresh">
          {{ t('connectionsUI.retry') }}
        </button>
      </p>
      <p v-if="authLost" class="notice" role="alert" data-testid="connections-auth-lost">
        {{ t('connectionsUI.authLost') }}
        <button type="button" class="text-button" :disabled="busy" @click="refresh">
          {{ t('connectionsUI.refresh') }}</button
        ><RouterLink :to="{ name: 'overview' }">{{ t('connectionsUI.backToOverview') }}</RouterLink>
      </p>
      <p v-if="done" class="success-message" role="status">{{ t('connectionsUI.terminated') }}</p>
      <section class="card">
        <div class="table-scroll" tabindex="0" role="region" :aria-label="t('connectionsUI.title')">
          <table class="management-table audit-table">
            <thead>
              <tr>
                <th>{{ t('user') }}</th>
                <th>{{ t('connectionsUI.target') }}</th>
                <th>{{ t('connectionsUI.started') }}</th>
                <th>{{ t('connectionsUI.duration') }}</th>
                <th>{{ t('auditUI.source') }}</th>
                <th>{{ t('connectionsUI.traffic') }}</th>
                <th>{{ t('manage.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.id">
                <th scope="row">{{ row.user_name ?? t('auditUI.deleted') }}</th>
                <td>{{ row.target_name ?? t('auditUI.deleted') }}</td>
                <td>{{ started(row) }}</td>
                <td>{{ elapsed(row) }}</td>
                <td>{{ row.source_ip ?? '—' }}</td>
                <td>
                  {{
                    t('auditUI.transfer', {
                      sent: bytes(row.bytes_sent),
                      received: bytes(row.bytes_received),
                    })
                  }}
                </td>
                <td>
                  <button type="button" class="danger" :disabled="busy" @click="terminate(row)">
                    {{ t('connectionsUI.terminate') }}
                  </button>
                </td>
              </tr>
              <tr v-if="loaded && !rows.length">
                <td colspan="7" class="empty-row">{{ t('connectionsUI.empty') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <ConnectionSettings />
    </div>
    <ConfirmDialog
      ref="confirmDialog"
      :title="t('connectionsUI.confirmTitle')"
      :confirm-label="t('connectionsUI.terminate')"
    />
  </main>
</template>
