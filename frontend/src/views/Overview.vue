<script setup lang="ts">
defineOptions({ name: 'OverviewView' })
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { usePreferencesStore } from '../stores/preferences'
import { formatTimestamp } from '../utils/dateTime'
import { setPendingTargetSearch } from '../utils/targetSearch'
import type { AvailableServer, Workspace, WorkspaceTarget } from '../api/management'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import HealthPanel from '../components/HealthPanel.vue'
const { t, te } = useI18n()
const auth = useAuthStore()
const preferences = usePreferencesStore()
const router = useRouter()
const PREVIEW = 5
const workspace = ref<Workspace | null>(null)
const workspaceError = ref<string | null>(null)
const favoritesPage = ref(1)
const showAllFavorites = ref(false)
const showAllRecent = ref(false)
const servers = ref<number | null>(null)
const serversError = ref(false)
const active = ref<number | null>(null)
const activeError = ref(false)
const busy = ref(false)
const actionError = ref<string | null>(null)
const query = ref('')
const searchInput = ref<HTMLInputElement | null>(null)
const confirmDialog = ref<InstanceType<typeof ConfirmDialog> | null>(null)
let controller = new AbortController()
let revision = 0
let alive = true
const isAdmin = computed(() => auth.user?.role === 'admin')
// 入口只列目前角色可用的頁面；伺服器、使用者、稽核與連線僅限管理員。
const entries = computed(() => [
  { name: 'targets', label: 'targets' },
  { name: 'security', label: 'security' },
  { name: 'preferences', label: 'preferences' },
  ...(isAdmin.value
    ? [
        { name: 'servers', label: 'servers' },
        { name: 'users', label: 'usersUI.nav' },
        { name: 'audit', label: 'auditUI.nav' },
        { name: 'connections', label: 'connectionsUI.nav' },
      ]
    : []),
])
const favorites = computed(() => {
  const items = workspace.value?.favorites.items ?? []
  return showAllFavorites.value ? items : items.slice(0, PREVIEW)
})
const recent = computed(() => {
  const items = workspace.value?.recent ?? []
  return showAllRecent.value ? items : items.slice(0, PREVIEW)
})
const favoritePages = computed(() =>
  Math.max(1, Math.ceil((workspace.value?.favorite_count ?? 0) / 20)),
)
// 錯誤碼只對應已翻譯分類，未知碼一律顯示服務不可用。
function describe(code: string | null): string {
  return t(te('errors.' + code) ? 'errors.' + code : 'errors.service_unavailable')
}
// 個人工作區：最新請求才採用；權限失效清空，其他失敗保留入口並提供重試。
async function loadWorkspace(signal: AbortSignal, current: number): Promise<void> {
  try {
    const value = await auth.request<Workspace>(
      'api/v1/me/workspace?favorites_page=' + favoritesPage.value,
      'GET',
      undefined,
      signal,
    )
    if (alive && current === revision) {
      workspace.value = value
      workspaceError.value = null
    }
  } catch (failure) {
    if (!alive || current !== revision) return
    const code = auth.errorCode(failure)
    if (code === 'cancelled') return
    workspaceError.value = code
    if (code === 'forbidden' || code === 'unauthorized') workspace.value = null
  }
}
// 伺服器只顯示已啟用設定數量；沒有探測結果，不宣稱線上。
async function loadServers(signal: AbortSignal, current: number): Promise<void> {
  try {
    const value = await auth.request<AvailableServer[]>(
      'api/v1/servers/available',
      'GET',
      undefined,
      signal,
    )
    if (alive && current === revision) {
      servers.value = value.length
      serversError.value = false
    }
  } catch {
    if (alive && current === revision && !signal.aborted) serversError.value = true
  }
}
// 作用中連線摘要只給管理員，一般帳號不呼叫管理 API。
async function loadActive(signal: AbortSignal, current: number): Promise<void> {
  try {
    const value = await auth.request<{ items: unknown[] }>(
      'api/v1/connections',
      'GET',
      undefined,
      signal,
    )
    if (alive && current === revision) {
      active.value = value.items.length
      activeError.value = false
    }
  } catch {
    if (alive && current === revision && !signal.aborted) activeError.value = true
  }
}
// 進入、重新整理、重新可見與帳號切換時重讀；各區獨立失敗，舊請求一律作廢。
// 依序讀取：後端工作類 API 有並發上限且不排隊，同時送出會讓使用者接著開的頁面收到 429。
function reload(): void {
  controller.abort()
  controller = new AbortController()
  const current = ++revision
  const signal = controller.signal
  void (async () => {
    await loadWorkspace(signal, current)
    if (signal.aborted) return
    await loadServers(signal, current)
    if (isAdmin.value && !signal.aborted) await loadActive(signal, current)
  })()
}
// 收藏翻頁只重讀工作區，不影響其他區塊。
function changeFavoritesPage(delta: number): void {
  favoritesPage.value += delta
  showAllFavorites.value = true
  reload()
}
// 從總覽取消收藏；伺服器成功後才重讀，失敗只提示。
async function unfavorite(item: WorkspaceTarget): Promise<void> {
  if (busy.value) return
  busy.value = true
  actionError.value = null
  try {
    await auth.request('api/v1/me/workspace/favorites/' + item.id, 'DELETE', {}, controller.signal)
    if (alive) reload()
  } catch (failure) {
    if (alive) actionError.value = auth.errorCode(failure)
  } finally {
    if (alive) busy.value = false
  }
}
// 清除本人最近連線需確認；只影響個人紀錄，之後的連線仍會記錄。
async function clearRecent(): Promise<void> {
  if (
    busy.value ||
    !(await confirmDialog.value?.ask(t('workspaceUI.clearRecentConfirm'))) ||
    !alive
  )
    return
  busy.value = true
  actionError.value = null
  try {
    await auth.request('api/v1/me/workspace/recent', 'DELETE', {}, controller.signal)
    if (alive) reload()
  } catch (failure) {
    if (alive) actionError.value = auth.errorCode(failure)
  } finally {
    if (alive) busy.value = false
  }
}
// 關鍵字只以一次性記憶體條件交給目標頁，不進網址或歷史。
async function search(): Promise<void> {
  setPendingTargetSearch(query.value.trim())
  query.value = ''
  await router.push({ name: 'targets' })
}
// 最近連線時間依顯示時區與語系呈現。
function connected(item: WorkspaceTarget): string {
  return formatTimestamp(item.connected_at, preferences.timeZone, preferences.locale)
}
// `/` 聚焦快速搜尋：可編輯欄位、組字中、帶修飾鍵或已開啟對話框時不攔截。
function shortcut(event: KeyboardEvent): void {
  if (event.key !== '/' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey)
    return
  const target = event.target
  if (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest('input, textarea, select, [contenteditable]'))
  )
    return
  if (document.querySelector('dialog[open]')) return
  event.preventDefault()
  searchInput.value?.focus()
}
// 重新可見時重讀，反映其他裝置的收藏與最近連線。
function visibilityChanged(): void {
  if (document.visibilityState === 'visible') reload()
}
// 帳號切換後丟棄舊資料並以新身分重讀。
watch(
  () => auth.user?.id,
  (value, previous) => {
    if (value === previous) return
    workspace.value = null
    active.value = null
    if (value) reload()
  },
)
onMounted(() => {
  document.addEventListener('keydown', shortcut)
  document.addEventListener('visibilitychange', visibilityChanged)
  reload()
})
// 離頁取消所有請求與監聽，晚到回應不更新。
onBeforeUnmount(() => {
  alive = false
  controller.abort()
  document.removeEventListener('keydown', shortcut)
  document.removeEventListener('visibilitychange', visibilityChanged)
})
</script>
<template>
  <main class="app-main">
    <div class="page-intro">
      <div>
        <h1>{{ t('overview') }}</h1>
        <p>
          {{ t('user') }}：{{ auth.user?.username }} ·
          {{ auth.user ? t('roles.' + auth.user.role) : '' }}
        </p>
      </div>
    </div>
    <div class="page-stack">
      <section class="card">
        <form class="card-body quick-search" role="search" @submit.prevent="search">
          <label for="overview-search">{{ t('workspaceUI.search') }}</label>
          <div class="inline-field">
            <input
              id="overview-search"
              ref="searchInput"
              v-model="query"
              maxlength="128"
              autocomplete="off"
              aria-describedby="overview-search-hint"
            /><button class="secondary" type="submit">{{ t('targetUI.search') }}</button>
          </div>
          <p id="overview-search-hint" class="field-hint">
            <i18n-t keypath="workspaceUI.searchHint"
              ><template #key><kbd>/</kbd></template></i18n-t
            >
          </p>
        </form>
        <dl class="workspace-summary card-body" data-testid="workspace-summary">
          <div>
            <dt>{{ t('workspaceUI.visible') }}</dt>
            <dd>{{ workspace?.visible_count ?? '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('workspaceUI.favorites') }}</dt>
            <dd>{{ workspace?.favorite_count ?? '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('workspaceUI.servers') }}</dt>
            <dd>
              {{ serversError ? '—' : (servers ?? '—') }}
              <small class="muted">{{ t('workspaceUI.serversHint') }}</small>
            </dd>
          </div>
          <div v-if="isAdmin">
            <dt>{{ t('workspaceUI.active') }}</dt>
            <dd data-testid="workspace-active">{{ activeError ? '—' : (active ?? '—') }}</dd>
          </div>
        </dl>
      </section>
      <p v-if="actionError" class="error-message" role="alert">{{ describe(actionError) }}</p>
      <p v-if="workspaceError" class="error-message" role="alert" data-testid="workspace-error">
        {{ t('workspaceUI.loadFailed', { reason: describe(workspaceError) }) }}
        <button type="button" class="text-button" @click="reload">
          {{ t('workspaceUI.retry') }}
        </button>
      </p>
      <div class="overview-grid">
        <section class="card" data-testid="workspace-favorites">
          <div class="card-header">
            <h2>{{ t('workspaceUI.favorites') }}</h2>
          </div>
          <div class="card-body">
            <p v-if="workspace && !workspace.favorites.items.length" class="muted">
              {{ t('workspaceUI.noFavorites') }}
            </p>
            <ul class="workspace-list">
              <li v-for="item in favorites" :key="item.id">
                <div>
                  <strong>{{ item.name }}</strong>
                  <small class="muted">{{ item.rustdesk_id }}</small>
                </div>
                <div class="row-actions">
                  <RouterLink
                    v-if="item.can_connect"
                    class="primary"
                    :to="{ name: 'console', params: { targetId: item.id } }"
                    target="_blank"
                    rel="noopener noreferrer"
                    :aria-label="t('targetUI.connectNamed', { name: item.name })"
                    >{{ t('consoleUI.connect') }}</RouterLink
                  ><button
                    type="button"
                    :disabled="busy"
                    :aria-label="t('targetUI.unfavoriteNamed', { name: item.name })"
                    @click="unfavorite(item)"
                  >
                    ★
                  </button>
                </div>
              </li>
            </ul>
            <div class="button-row">
              <button
                v-if="!showAllFavorites && (workspace?.favorites.items.length ?? 0) > 5"
                type="button"
                class="text-button"
                @click="showAllFavorites = true"
              >
                {{ t('workspaceUI.showAll') }}
              </button>
              <template v-if="showAllFavorites && favoritePages > 1">
                <button
                  type="button"
                  :disabled="favoritesPage <= 1"
                  @click="changeFavoritesPage(-1)"
                >
                  {{ t('targetUI.previous') }}</button
                ><span>{{
                  t('workspaceUI.page', { page: favoritesPage, pages: favoritePages })
                }}</span
                ><button
                  type="button"
                  :disabled="favoritesPage >= favoritePages"
                  @click="changeFavoritesPage(1)"
                >
                  {{ t('targetUI.next') }}
                </button>
              </template>
            </div>
          </div>
        </section>
        <section class="card" data-testid="workspace-recent">
          <div class="card-header">
            <h2>{{ t('workspaceUI.recent') }}</h2>
          </div>
          <div class="card-body">
            <template v-if="preferences.showRecent">
              <p class="field-hint">{{ t('workspaceUI.recentHint') }}</p>
              <p v-if="workspace && !workspace.recent.length" class="muted">
                {{ t('workspaceUI.noRecent') }}
              </p>
              <ul class="workspace-list">
                <li v-for="item in recent" :key="item.id">
                  <div>
                    <strong>{{ item.name }}</strong>
                    <small class="muted">{{ connected(item) }}</small>
                  </div>
                  <div class="row-actions">
                    <RouterLink
                      v-if="item.can_connect"
                      class="primary"
                      :to="{ name: 'console', params: { targetId: item.id } }"
                      target="_blank"
                      rel="noopener noreferrer"
                      :aria-label="t('targetUI.connectNamed', { name: item.name })"
                      >{{ t('consoleUI.connect') }}</RouterLink
                    >
                  </div>
                </li>
              </ul>
              <div class="button-row">
                <button
                  v-if="!showAllRecent && (workspace?.recent.length ?? 0) > 5"
                  type="button"
                  class="text-button"
                  @click="showAllRecent = true"
                >
                  {{ t('workspaceUI.showAll') }}
                </button>
                <button
                  v-if="workspace?.recent.length"
                  type="button"
                  class="danger"
                  :disabled="busy"
                  @click="clearRecent"
                >
                  {{ t('workspaceUI.clearRecent') }}
                </button>
              </div>
            </template>
            <p v-else class="notice" data-testid="workspace-recent-hidden">
              {{ t('workspaceUI.recentHidden') }}
              <RouterLink :to="{ name: 'preferences' }">{{ t('preferences') }}</RouterLink>
            </p>
          </div>
        </section>
      </div>
      <div class="overview-grid">
        <section class="card">
          <div class="card-header">
            <h2>{{ t('workspace') }}</h2>
          </div>
          <div class="card-body">
            <p class="muted">{{ t('workspaceHint') }}</p>
            <nav :aria-label="t('workspace')">
              <ul class="entry-list">
                <li v-for="entry in entries" :key="entry.name">
                  <RouterLink :to="{ name: entry.name }">{{ t(entry.label) }}</RouterLink>
                  <p>{{ t('overviewUI.' + entry.name) }}</p>
                </li>
              </ul>
            </nav>
          </div>
        </section>
        <HealthPanel />
      </div>
    </div>
    <ConfirmDialog
      ref="confirmDialog"
      :title="t('workspaceUI.clearRecent')"
      :confirm-label="t('workspaceUI.clearRecent')"
    />
  </main>
</template>
