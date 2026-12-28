<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { runtimeBase, withBase } from '../utils/basePath'
import { formatTimestamp } from '../utils/dateTime'
import { usePreferencesStore } from '../stores/preferences'
interface Health {
  status: 'ok' | 'unavailable'
  version: string
  timestamp: string
  database: 'ok' | 'unavailable'
  kv: 'ok' | 'unavailable'
}
const HEALTH_TIMEOUT = 15000
const { t } = useI18n()
const preferences = usePreferencesStore()
const status = ref('checking')
const health = ref<Health | null>(null)
const timestamp = ref<string | null>(null)
let controller: AbortController | null = null
const formatted = computed(() =>
  formatTimestamp(timestamp.value, preferences.timeZone, preferences.locale),
)
// 沒有目前的回應時一律未知，不沿用上一次的正常。
function part(value: 'ok' | 'unavailable' | undefined): string {
  if (!value) return t('healthPartUnknown')
  return t(value === 'ok' ? 'healthPartOk' : 'healthPartUnavailable')
}
// 健康端點不使用登入憑證。後端未就緒時以 503 回傳相同格式的分項，因此不走會捨棄錯誤內容的 HttpClient；
// 代理或逾時造成的其他回應沒有分項，視為無法連線，只保留上次取得回應的時間。
async function loadHealth(): Promise<void> {
  controller?.abort()
  const request = new AbortController()
  controller = request
  status.value = 'checking'
  const timer = setTimeout(() => request.abort(), HEALTH_TIMEOUT)
  try {
    const response = await fetch(withBase('api/v1/health'), {
      credentials: 'omit',
      cache: 'no-store',
      signal: request.signal,
    })
    const value = (await response.json()) as Health
    if (value?.status !== 'ok' && value?.status !== 'unavailable') throw new Error('invalid_health')
    if (controller !== request) return
    health.value = value
    timestamp.value = value.timestamp
    status.value = value.status === 'ok' ? 'healthOk' : 'healthUnavailable'
  } catch {
    if (controller !== request) return
    health.value = null
    status.value = 'healthOffline'
  } finally {
    clearTimeout(timer)
  }
}
onMounted(loadHealth)
// 離頁取消並作廢查詢，晚到回應不更新。
onBeforeUnmount(() => {
  const request = controller
  controller = null
  request?.abort()
})
</script>
<template>
  <section class="card health-card">
    <div class="card-header">
      <h2>{{ t('healthTitle') }}</h2>
      <span
        class="status-pill"
        :class="
          status === 'healthOk'
            ? 'status-pill--success'
            : status === 'checking'
              ? 'status-pill--neutral'
              : 'status-pill--warning'
        "
        data-testid="health-status"
        >{{ t(status) }}</span
      >
    </div>
    <div class="card-body">
      <dl class="details">
        <dt>{{ t('basePath') }}</dt>
        <dd>{{ runtimeBase() || '/' }}</dd>
        <dt>{{ t('healthDatabase') }}</dt>
        <dd>{{ part(health?.database) }}</dd>
        <dt>{{ t('healthKv') }}</dt>
        <dd>{{ part(health?.kv) }}</dd>
        <dt>{{ t('healthVersion') }}</dt>
        <dd>{{ health?.version ?? t('healthPartUnknown') }}</dd>
        <dt>{{ t(status === 'healthOffline' ? 'healthLastResponse' : 'checkedAt') }}</dt>
        <dd data-testid="timestamp">{{ formatted }}</dd>
      </dl>
      <button class="secondary" type="button" @click="loadHealth">{{ t('checkAgain') }}</button>
    </div>
  </section>
</template>
