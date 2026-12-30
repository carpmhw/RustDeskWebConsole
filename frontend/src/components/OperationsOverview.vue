<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { usePreferencesStore } from '../stores/preferences'
import { formatTimestamp } from '../utils/dateTime'
import type { OperationsSummary } from '../api/management'
const { t, te } = useI18n()
const auth = useAuthStore()
const preferences = usePreferencesStore()
const summary = ref<OperationsSummary | null>(null)
const error = ref<string | null>(null)
const loading = ref(true)
let controller: AbortController | null = null
let alive = true
// 最近的區間排在最前，第一列即近 24 小時。
const trend = computed(() => [...(summary.value?.buckets ?? [])].reverse())
// 錯誤碼只對應已翻譯分類，未知碼一律顯示服務不可用。
const errorText = computed(() =>
  t(te('errors.' + error.value) ? 'errors.' + error.value : 'errors.service_unavailable'),
)
// 時間依使用者選定的時區與語系呈現，原值維持 UTC。
function when(value: string): string {
  return formatTimestamp(value, preferences.timeZone, preferences.locale)
}
// 只有最新請求可更新畫面。暫時失敗保留舊值並標明時間；權限失效則清空，不留下管理資料。
async function load(): Promise<void> {
  controller?.abort()
  const request = new AbortController()
  controller = request
  loading.value = true
  try {
    const value = await auth.request<OperationsSummary>(
      'api/v1/admin/operations/summary',
      'GET',
      undefined,
      request.signal,
    )
    if (!alive || controller !== request) return
    summary.value = value
    error.value = null
  } catch (failure) {
    if (!alive || controller !== request) return
    error.value = auth.errorCode(failure)
    if (error.value === 'forbidden' || error.value === 'unauthorized') summary.value = null
  }
  loading.value = false
}
// 首次載入由總覽排在個人工作區之後觸發，避免同時送出而用盡後端並發額度；之後可獨立重新整理。
defineExpose({ load })
// 登出、換帳號或離頁即取消，晚到回應不更新。
onBeforeUnmount(() => {
  alive = false
  controller?.abort()
})
</script>
<template>
  <section class="card" data-testid="operations-overview" :aria-busy="loading">
    <div class="card-header">
      <h2>{{ t('operationsUI.title') }}</h2>
      <button type="button" class="secondary" :disabled="loading" @click="load">
        {{ t('operationsUI.refresh') }}
      </button>
    </div>
    <div class="card-body">
      <p v-if="error" class="error-message" role="alert">
        {{ errorText }}
        <template v-if="summary">{{ t('operationsUI.stale') }}</template>
      </p>
      <p v-if="summary" class="field-hint" data-testid="operations-as-of">
        {{ t('operationsUI.asOf', { time: when(summary.as_of) }) }}
      </p>
      <p v-else-if="loading" class="muted" role="status">{{ t('operationsUI.loading') }}</p>
    </div>
    <template v-if="summary">
      <dl class="workspace-summary card-body">
        <div>
          <dt>{{ t('operationsUI.users') }}</dt>
          <dd>{{ summary.user_count }}</dd>
        </div>
        <div>
          <dt>{{ t('operationsUI.targets') }}</dt>
          <dd>{{ summary.target_count }}</dd>
        </div>
        <div>
          <dt>{{ t('operationsUI.active') }}</dt>
          <dd>{{ summary.active_count }}</dd>
        </div>
        <div>
          <dt>{{ t('operationsUI.loginFailures24h') }}</dt>
          <dd>{{ summary.login_failures_24h }}</dd>
        </div>
      </dl>
      <div
        class="table-scroll"
        tabindex="0"
        role="region"
        :aria-label="t('operationsUI.trend')"
        data-testid="operations-trend"
      >
        <table class="management-table operations-table">
          <caption>
            {{
              t('operationsUI.trendCaption', { zone: preferences.timeZone })
            }}
          </caption>
          <thead>
            <tr>
              <th>{{ t('operationsUI.range') }}</th>
              <th>{{ t('operationsUI.connections') }}</th>
              <th>{{ t('operationsUI.loginFailures') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(bucket, index) in trend" :key="bucket.from">
              <th scope="row">
                <template v-if="index === 0">{{ t('operationsUI.last24h') }}</template>
                <small class="muted">{{ when(bucket.from) }} – {{ when(bucket.to) }}</small>
              </th>
              <td>{{ bucket.connections_started }}</td>
              <td>{{ bucket.login_failures }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="card-body operations-columns">
        <div data-testid="operations-events">
          <h3>{{ t('operationsUI.events') }}</h3>
          <p class="field-hint">{{ t('operationsUI.eventsHint') }}</p>
          <p v-if="!summary.events.length" class="muted">{{ t('operationsUI.noEvents') }}</p>
          <ul class="workspace-list">
            <li v-for="(item, index) in summary.events" :key="index">
              <div>
                {{ t('auditUI.actions.' + item.action) }} ·
                {{ t('auditUI.results.' + item.result) }}
                <small class="muted">{{ when(item.time) }}</small>
              </div>
            </li>
          </ul>
        </div>
        <div data-testid="operations-tests">
          <h3>{{ t('operationsUI.tests') }}</h3>
          <p class="field-hint">{{ t('operationsUI.testsHint') }}</p>
          <p v-if="!summary.server_tests.total" class="muted">{{ t('operationsUI.noServers') }}</p>
          <ul class="workspace-list">
            <li v-for="item in summary.server_tests.items" :key="item.id">
              <div>
                {{ item.name }}
                <small class="muted">{{
                  item.tested_at ? when(item.tested_at) : t('operationsUI.neverTested')
                }}</small>
              </div>
              <!-- 歷史成功刻意不用綠色，避免被讀成目前正常。 -->
              <span
                v-if="item.result"
                class="status-pill"
                :class="item.result === 'Success' ? 'status-pill--neutral' : 'status-pill--warning'"
                >{{
                  t(
                    item.result === 'Success'
                      ? 'operationsUI.testReachable'
                      : 'operationsUI.testUnreachable',
                  )
                }}</span
              >
            </li>
          </ul>
          <p
            v-if="summary.server_tests.total > summary.server_tests.items.length"
            class="field-hint"
          >
            {{
              t('operationsUI.moreServers', {
                shown: summary.server_tests.items.length,
                total: summary.server_tests.total,
              })
            }}
          </p>
        </div>
      </div>
    </template>
    <nav class="card-body operations-links" :aria-label="t('operationsUI.links')">
      <RouterLink :to="{ name: 'connections' }">{{ t('operationsUI.toConnections') }}</RouterLink>
      <RouterLink :to="{ name: 'audit' }">{{ t('operationsUI.toAudit') }}</RouterLink>
      <RouterLink :to="{ name: 'servers' }">{{ t('operationsUI.toServers') }}</RouterLink>
    </nav>
  </section>
</template>
