<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { usePreferencesStore } from '../stores/preferences'
import { formatTimestamp } from '../utils/dateTime'
import { placePopover } from '../utils/popover'
import { takePendingTargetSearch } from '../utils/targetSearch'
import type {
  AvailableServer,
  TargetGroups,
  TargetListRow,
  TargetPage,
  TargetRow,
} from '../api/management'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import TargetActivity from '../components/TargetActivity.vue'
import TargetEditor from '../components/TargetEditor.vue'
import TargetPermissions from '../components/TargetPermissions.vue'
import TargetReveal from '../components/TargetReveal.vue'
defineOptions({ name: 'TargetsView' })
const { t, te } = useI18n()
const auth = useAuthStore()
const preferences = usePreferencesStore()
// 連續輸入群組時等停頓才查詢，避免佔用目標端點有限的並發額度。
const GROUP_SUGGEST_DELAY = 250
const rows = ref<TargetListRow[]>([])
const servers = ref<AvailableServer[]>([])
const count = ref(0)
const page = ref(1)
const pageSize = 20
const q = ref('')
const group = ref('')
// 已套用條件與輸入草稿分離：換頁與 CSV 只用最後一次送出的條件。
const applied = ref({ q: '', group: '' })
const status = ref<'loading' | 'ready' | 'failed'>('loading')
const loadError = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const imported = ref<number | null>(null)
const selected = ref(new Map<string, number>())
const editing = ref(false)
const editorTarget = ref<TargetRow | null>(null)
const aclTarget = ref<TargetRow | null>(null)
const revealTarget = ref<TargetRow | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const confirmDialog = ref<InstanceType<typeof ConfirmDialog> | null>(null)
const groupOptions = ref<string[]>([])
const groupTruncated = ref(false)
const groupFailed = ref(false)
const filtersOpen = ref(false)
// 正在送出的收藏切換，避免同一列連點造成交錯結果。
const favoritePending = ref(new Set<string>())
const controller = new AbortController()
let alive = true
let loadRevision = 0
let groupController: AbortController | null = null
let groupTimer: ReturnType<typeof setTimeout> | null = null
let returnFocus: HTMLElement | null = null
const writer = computed(() => auth.user?.role === 'admin' || auth.user?.role === 'operator')
const errorText = computed(() => describe(error.value))
const loadErrorText = computed(() => describe(loadError.value))
const activeFilters = computed(() => (applied.value.q ? 1 : 0) + (applied.value.group ? 1 : 0))
// 讀取中暫停舊列的選取與管理操作，避免以即將被取代的 Version 送出。
const rowsLocked = computed(() => busy.value || status.value === 'loading')
const columns = computed(() => (writer.value ? 10 : 9))
// 同一次回應的快照時間相同，只在清單上方標示一次；沒有管理摘要時不顯示。
const activityAsOf = computed(() => rows.value[0]?.activity?.as_of ?? null)
// 錯誤碼只對應已翻譯分類，未知碼一律顯示服務不可用。
function describe(code: string | null): string {
  return t(te('errors.' + code) ? 'errors.' + code : 'errors.service_unavailable')
}
// 最新查詢才更新列表；開始時清除版本選取並關閉舊列選單，失敗時不留下與條件不符的舊資料。
async function load(): Promise<void> {
  const current = ++loadRevision
  status.value = 'loading'
  loadError.value = null
  selected.value.clear()
  closeMenus()
  const query = new URLSearchParams({ page: String(page.value), page_size: String(pageSize) })
  if (applied.value.q) query.set('q', applied.value.q)
  if (applied.value.group) query.set('group', applied.value.group)
  try {
    const [targets, available] = await Promise.all([
      auth.request<TargetPage>(
        'api/v1/targets?' + query.toString(),
        'GET',
        undefined,
        controller.signal,
      ),
      auth.request<AvailableServer[]>(
        'api/v1/servers/available',
        'GET',
        undefined,
        controller.signal,
      ),
    ])
    if (alive && current === loadRevision) {
      rows.value = targets.items
      count.value = targets.count
      servers.value = available
      status.value = 'ready'
    }
  } catch (failure) {
    if (alive && current === loadRevision) {
      rows.value = []
      count.value = 0
      loadError.value = auth.errorCode(failure)
      status.value = 'failed'
    }
  }
}
// 送出草稿成為已套用條件並回第一頁，避免舊分頁超過可見範圍。
async function search(): Promise<void> {
  applied.value = { q: q.value, group: group.value }
  page.value = 1
  error.value = null
  await load()
}
// 一次清空草稿與已套用條件；按鈕可能隨條件消失，焦點移回搜尋欄。
async function clearFilters(): Promise<void> {
  q.value = ''
  group.value = ''
  await search()
  if (alive) searchInput.value?.focus()
}
// 分頁只變更非敏感metadata查詢。
async function changePage(delta: number): Promise<void> {
  page.value += delta
  await load()
}
// 群組建議獨立於列表查詢：延遲送出並取消前一個請求；失敗只提示，仍允許手動輸入精確群組。
function suggestGroups(): void {
  if (groupTimer) clearTimeout(groupTimer)
  groupController?.abort()
  groupTimer = setTimeout(async () => {
    groupTimer = null
    const request = new AbortController()
    groupController = request
    const query = group.value ? '?' + new URLSearchParams({ q: group.value }).toString() : ''
    try {
      const result = await auth.request<TargetGroups>(
        'api/v1/targets/groups' + query,
        'GET',
        undefined,
        request.signal,
      )
      if (alive && groupController === request) {
        groupOptions.value = result.items
        groupTruncated.value = result.truncated
        groupFailed.value = false
      }
    } catch {
      if (alive && groupController === request) groupFailed.value = true
    }
  }, GROUP_SUGGEST_DELAY)
}
// UI role ceiling與effectiveflags一致，viewer不因意外truthy資料升權。
function canEdit(row: TargetRow): boolean {
  return writer.value && row.permissions.can_edit === true
}
// 顯示密碼必須有祕密與有效讀取能力，API仍再驗證。
function canReveal(row: TargetRow): boolean {
  return writer.value && row.has_password === true && row.permissions.can_view_password === true
}
// 連線入口依role ceiling與effective can_connect，票證不放新tab URL。
function canConnect(row: TargetRow): boolean {
  return writer.value && row.permissions.can_connect === true
}
// 收藏只屬於本人帳號；伺服器成功後才改變本頁狀態，失敗只提示，不影響清單其他操作。
async function toggleFavorite(row: TargetRow): Promise<void> {
  if (favoritePending.value.has(row.id)) return
  const next = !row.is_favorite
  favoritePending.value.add(row.id)
  error.value = null
  try {
    await auth.request(
      'api/v1/me/workspace/favorites/' + row.id,
      next ? 'PUT' : 'DELETE',
      {},
      controller.signal,
    )
    if (alive) row.is_favorite = next
  } catch (failure) {
    if (alive) error.value = auth.errorCode(failure)
  } finally {
    favoritePending.value.delete(row.id)
  }
}
// 重新可見時重讀以反映其他裝置的收藏與權限變更；編輯、授權或顯示密碼對話框開啟時不打斷。
function visibilityChanged(): void {
  if (
    document.visibilityState === 'visible' &&
    !busy.value &&
    !editing.value &&
    !aclTarget.value &&
    !revealTarget.value
  )
    void load()
}
// 列選單只在至少有一項獲准操作時出現，不呈現空選單。
function hasMenu(row: TargetRow): boolean {
  return canEdit(row) || canReveal(row) || auth.user?.role === 'admin'
}
// 換頁、重新查詢或視窗變動時關閉浮層，不讓選單停留在錯位或已被取代的列上。
function closeMenus(): void {
  document
    .querySelectorAll<HTMLElement>('.target-menu:popover-open')
    .forEach((menu) => menu.hidePopover())
}
// 捲動頁面會讓 fixed 浮層與觸發鈕脫節；選單內部捲動則保留。
function dismissOnScroll(event: Event): void {
  if (!(event.target instanceof Element && event.target.closest('.target-menu'))) closeMenus()
}
// 從列選單啟動對話框前記下觸發鈕並關閉選單，對話框結束後由 restoreFocus 回焦。
function fromMenu(row: TargetRow, action: (row: TargetRow) => void): void {
  returnFocus = document.querySelector<HTMLElement>(`[popovertarget="target-menu-${row.id}"]`)
  closeMenus()
  action(row)
}
// 元件型對話框卸載後焦點會落在 body，等 DOM 更新後送回原列選單鈕；該列已不存在時不搶焦點。
async function restoreFocus(): Promise<void> {
  const element = returnFocus
  returnFocus = null
  await nextTick()
  if (alive && element?.isConnected) element.focus()
}
// 新選目標會卸載上一個敏感dialog，不預填密碼。
function edit(row?: TargetRow): void {
  revealTarget.value = null
  aclTarget.value = null
  editorTarget.value = row ?? null
  editing.value = true
  error.value = null
}
// 關editor釋放短命表單並回焦觸發處。
function closeEditor(): void {
  editing.value = false
  editorTarget.value = null
  void restoreFocus()
}
// 成功提交後清副本並讀最新Version；讀取完成後列控制恢復可用才回焦。
async function saved(): Promise<void> {
  const element = returnFocus
  returnFocus = null
  editing.value = false
  editorTarget.value = null
  aclTarget.value = null
  await load()
  returnFocus = element
  await restoreFocus()
}
// Secret只留獨立dialog，列表沒有plaintext欄位。
function reveal(row: TargetRow): void {
  editing.value = false
  editorTarget.value = null
  aclTarget.value = null
  revealTarget.value = row
}
// Admin才顯示ACL入口，不讓can_edit代表可轉授權。
function permissions(row: TargetRow): void {
  editing.value = false
  editorTarget.value = null
  revealTarget.value = null
  aclTarget.value = row
}
// 選取只保存UUID／Version。
function select(row: TargetRow, event: Event): void {
  if ((event.target as HTMLInputElement).checked) selected.value.set(row.id, row.version)
  else selected.value.delete(row.id)
}
// 用明確版本單筆刪除，確認只含metadata名稱；取消時回到原列選單。
async function remove(row: TargetRow): Promise<void> {
  if (busy.value) return
  if (!(await confirmDialog.value?.ask(t('targetUI.confirmDelete', { name: row.name })))) {
    await restoreFocus()
    return
  }
  if (!alive) return
  returnFocus = null
  busy.value = true
  error.value = null
  try {
    await auth.request(
      'api/v1/targets/' + row.id + '?version=' + row.version,
      'DELETE',
      undefined,
      controller.signal,
    )
    if (alive) await load()
  } catch (failure) {
    if (alive) error.value = auth.errorCode(failure)
  } finally {
    if (alive) busy.value = false
  }
}
// 批刪只送可編輯選取項，任何版本／權限失敗交由後端全交易拒絕。
async function bulkDelete(): Promise<void> {
  if (
    busy.value ||
    !selected.value.size ||
    !(await confirmDialog.value?.ask(t('targetUI.confirmBulk', { count: selected.value.size }))) ||
    !alive
  )
    return
  busy.value = true
  error.value = null
  try {
    await auth.request(
      'api/v1/targets/bulk-delete',
      'POST',
      { items: [...selected.value].map(([id, version]) => ({ id, version })) },
      controller.signal,
    )
    if (alive) {
      revealTarget.value = null
      await load()
    }
  } catch (failure) {
    if (alive) {
      error.value = auth.errorCode(failure)
      await load()
    }
  } finally {
    if (alive) busy.value = false
  }
}
// 匯出只metadata並使用已套用條件，使用者點擊才產生Blob並立即撤銷URL。
async function exportCsv(): Promise<void> {
  if (busy.value) return
  closeMenus()
  busy.value = true
  error.value = null
  const query = new URLSearchParams()
  if (applied.value.q) query.set('q', applied.value.q)
  if (applied.value.group) query.set('group', applied.value.group)
  try {
    const csv = await auth.request<string>(
      'api/v1/targets/export' + (query.size ? '?' + query.toString() : ''),
      'GET',
      undefined,
      controller.signal,
      'text',
    )
    if (!alive) return
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'targets.csv'
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  } catch (failure) {
    if (alive) error.value = auth.errorCode(failure)
  } finally {
    if (alive) busy.value = false
  }
}
// 匯入檔案先限byte／chars及JSON大小，維持既有16KiB baseline。
async function importCsv(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file || busy.value) return
  closeMenus()
  busy.value = true
  error.value = null
  imported.value = null
  try {
    if (file.size > 16384) throw new Error('invalid_csv')
    const csv = await file.text()
    if (csv.length > 10000 || new TextEncoder().encode(JSON.stringify({ csv })).length > 16384)
      throw new Error('invalid_csv')
    const result = await auth.request<{ count: number }>(
      'api/v1/targets/import',
      'POST',
      { csv },
      controller.signal,
    )
    if (alive) {
      imported.value = result.count
      page.value = 1
      await load()
    }
  } catch (failure) {
    if (alive)
      error.value =
        failure instanceof Error && failure.message === 'invalid_csv'
          ? 'invalid_csv'
          : auth.errorCode(failure)
  } finally {
    input.value = ''
    if (alive) busy.value = false
  }
}
// 日期顯示使用選定locale與時區，原值維持UTC。
function updated(row: TargetRow): string {
  return formatTimestamp(row.updated_at, preferences.timeZone, preferences.locale)
}
// Disabled既有server無摘要時只顯UUID，不外洩內部端點。
function serverName(id: string): string {
  return servers.value.find((server) => server.id === id)?.name ?? id
}
onMounted(() => {
  // 總覽快速搜尋以一次性記憶體條件帶入，不出現在網址。
  const initial = takePendingTargetSearch()
  if (initial) {
    q.value = initial
    applied.value = { q: initial, group: '' }
  }
  document.addEventListener('visibilitychange', visibilityChanged)
  addEventListener('resize', closeMenus)
  addEventListener('scroll', dismissOnScroll, { capture: true, passive: true })
  void load()
})
// 離頁取消查詢與群組建議，清除所有短命dialog／metadata選取與浮層。
onBeforeUnmount(() => {
  alive = false
  loadRevision++
  controller.abort()
  groupController?.abort()
  if (groupTimer) clearTimeout(groupTimer)
  document.removeEventListener('visibilitychange', visibilityChanged)
  removeEventListener('resize', closeMenus)
  removeEventListener('scroll', dismissOnScroll, { capture: true })
  closeMenus()
  returnFocus = null
  editing.value = false
  editorTarget.value = null
  aclTarget.value = null
  revealTarget.value = null
  selected.value.clear()
})
</script>
<template>
  <main class="app-main">
    <div class="page-intro">
      <div>
        <h1>{{ t('targets') }}</h1>
        <p>{{ t('targetUI.listHint') }}</p>
      </div>
      <button v-if="writer" type="button" class="primary" :disabled="busy" @click="edit()">
        {{ t('targetUI.addTarget') }}
      </button>
    </div>
    <p v-if="error" class="error-message" role="alert">{{ errorText }}</p>
    <p v-if="imported !== null" class="success-message" role="status">
      {{ t('targetUI.imported', { count: imported }) }}
    </p>
    <section class="card">
      <div class="filter-toggle-row">
        <button
          type="button"
          class="filter-toggle"
          aria-controls="target-filters"
          :aria-expanded="filtersOpen"
          @click="filtersOpen = !filtersOpen"
        >
          {{
            activeFilters
              ? t('targetUI.filtersActive', { count: activeFilters })
              : t('targetUI.filters')
          }}
        </button>
      </div>
      <form
        id="target-filters"
        class="card-body target-filters"
        :class="{ 'is-open': filtersOpen }"
        @submit.prevent="search"
      >
        <div>
          <label for="target-search">{{ t('targetUI.search') }}</label
          ><input id="target-search" ref="searchInput" v-model="q" maxlength="128" />
        </div>
        <div>
          <label for="target-group-filter">{{ t('targetUI.group') }}</label
          ><input
            id="target-group-filter"
            v-model="group"
            maxlength="64"
            list="target-group-options"
            autocomplete="off"
            aria-describedby="target-group-hint"
            @focus="suggestGroups"
            @input="suggestGroups"
          />
          <datalist id="target-group-options">
            <option v-for="option in groupOptions" :key="option" :value="option" />
          </datalist>
        </div>
        <div class="button-row">
          <button class="secondary" type="submit" :disabled="busy">
            {{ t('targetUI.search') }}</button
          ><button v-if="q || group || activeFilters" type="button" @click="clearFilters">
            {{ t('targetUI.clearFilters') }}
          </button>
        </div>
        <p id="target-group-hint" class="field-hint" aria-live="polite">
          <template v-if="groupFailed"
            >{{ t('targetUI.groupFailed') }}
            <button type="button" class="text-button" @click="suggestGroups">
              {{ t('targetUI.retrySuggestions') }}
            </button></template
          ><template v-else-if="groupTruncated">{{ t('targetUI.groupTruncated') }}</template
          ><template v-else>{{ t('targetUI.groupHint') }}</template>
        </p>
      </form>
      <div class="transfer-toolbar">
        <button
          type="button"
          class="list-menu-trigger"
          popovertarget="target-list-menu"
          aria-controls="target-list-menu"
        >
          {{ t('targetUI.listActions') }}
        </button>
        <div
          id="target-list-menu"
          class="target-menu"
          popover="auto"
          :aria-label="t('targetUI.listActions')"
          @toggle="placePopover"
        >
          <button type="button" :disabled="busy" @click="exportCsv">
            {{ t('targetUI.exportCsv') }}</button
          ><label v-if="writer" class="file-button"
            >{{ t('targetUI.importCsv')
            }}<input
              ref="fileInput"
              type="file"
              accept=".csv,text/csv"
              :disabled="busy"
              @change="importCsv"
          /></label>
        </div>
        <div
          v-if="writer && selected.size"
          class="batch-bar"
          role="group"
          :aria-label="t('targetUI.batchActions')"
        >
          <span>{{ t('targetUI.selectedCount', { count: selected.size }) }}</span
          ><button type="button" class="danger" :disabled="busy" @click="bulkDelete">
            {{ t('targetUI.bulkDelete') }}</button
          ><button type="button" :disabled="busy" @click="selected.clear()">
            {{ t('targetUI.clearSelection') }}
          </button>
        </div>
      </div>
      <p class="list-status" role="status">
        {{ status === 'loading' ? t('targetUI.loading') : '' }}
      </p>
      <p v-if="rows.length" class="field-hint target-activity-hint">
        {{ t('targetUI.myRecentHint')
        }}<span v-if="activityAsOf" data-testid="target-activity-as-of">
          {{
            t('targetUI.activityHint', {
              time: formatTimestamp(activityAsOf, preferences.timeZone, preferences.locale),
            })
          }}</span
        >
      </p>
      <div class="table-scroll" tabindex="0" role="region" :aria-label="t('targets')">
        <table
          class="management-table target-table"
          :class="{ 'has-select': writer }"
          :aria-busy="status === 'loading'"
        >
          <thead>
            <tr>
              <th v-if="writer">{{ t('targetUI.select') }}</th>
              <th>{{ t('targetUI.name') }}</th>
              <th>RustDesk ID</th>
              <th class="target-secondary">{{ t('targetUI.server') }}</th>
              <th>{{ t('targetUI.group') }}</th>
              <th class="target-secondary">{{ t('targetUI.passwordState') }}</th>
              <th class="target-secondary">{{ t('targetUI.updated') }}</th>
              <th class="target-secondary">{{ t('targetUI.activity') }}</th>
              <th class="target-more">{{ t('targetUI.details') }}</th>
              <th>{{ t('manage.actions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id">
              <td v-if="writer" class="target-select">
                <label v-if="canEdit(row)" class="target-check"
                  ><input
                    type="checkbox"
                    :aria-label="t('targetUI.selectNamed', { name: row.name })"
                    :checked="selected.has(row.id)"
                    :disabled="rowsLocked"
                    @change="select(row, $event)"
                /></label>
              </td>
              <th scope="row" class="target-name">
                {{ row.name
                }}<small v-if="row.tags.length" class="muted target-tags">{{
                  row.tags.join(', ')
                }}</small
                ><small v-if="row.notes" class="muted target-notes target-secondary">{{
                  row.notes
                }}</small>
              </th>
              <td class="target-id" data-label="RustDesk ID">{{ row.rustdesk_id }}</td>
              <td class="target-secondary">{{ serverName(row.server_id) }}</td>
              <td class="target-group" :data-label="t('targetUI.group')">
                {{ row.group_name || '—' }}
              </td>
              <td class="target-secondary">
                {{ t(row.has_password ? 'targetUI.hasPassword' : 'targetUI.noPassword') }}
              </td>
              <td class="target-secondary">{{ updated(row) }}</td>
              <td class="target-secondary target-activity">
                <dl class="target-activity-list"><TargetActivity :row="row" /></dl>
              </td>
              <td class="target-more">
                <details>
                  <summary>
                    {{ t('targetUI.details')
                    }}<span class="sr-only">{{ t('targetUI.forTarget', { name: row.name }) }}</span>
                  </summary>
                  <dl class="target-detail-list">
                    <div>
                      <dt>{{ t('targetUI.server') }}</dt>
                      <dd>{{ serverName(row.server_id) }}</dd>
                    </div>
                    <div>
                      <dt>{{ t('targetUI.passwordState') }}</dt>
                      <dd>
                        {{ t(row.has_password ? 'targetUI.hasPassword' : 'targetUI.noPassword') }}
                      </dd>
                    </div>
                    <div>
                      <dt>{{ t('targetUI.updated') }}</dt>
                      <dd>{{ updated(row) }}</dd>
                    </div>
                    <TargetActivity :row="row" />
                    <div v-if="row.notes">
                      <dt>{{ t('manage.notes') }}</dt>
                      <dd class="target-notes-text">{{ row.notes }}</dd>
                    </div>
                  </dl>
                </details>
              </td>
              <td class="target-actions">
                <div class="row-actions">
                  <RouterLink
                    v-if="canConnect(row)"
                    class="primary"
                    :to="{ name: 'console', params: { targetId: row.id } }"
                    target="_blank"
                    rel="noopener noreferrer"
                    :aria-label="t('targetUI.connectNamed', { name: row.name })"
                    >{{ t('consoleUI.connect') }}</RouterLink
                  ><button
                    type="button"
                    class="favorite-toggle"
                    :aria-pressed="row.is_favorite"
                    :aria-label="
                      t(row.is_favorite ? 'targetUI.unfavoriteNamed' : 'targetUI.favoriteNamed', {
                        name: row.name,
                      })
                    "
                    :disabled="favoritePending.has(row.id)"
                    @click="toggleFavorite(row)"
                  >
                    {{ row.is_favorite ? '★' : '☆' }}</button
                  ><button
                    v-if="hasMenu(row)"
                    type="button"
                    :popovertarget="'target-menu-' + row.id"
                    :aria-controls="'target-menu-' + row.id"
                    :aria-label="t('targetUI.rowActionsNamed', { name: row.name })"
                    :disabled="rowsLocked"
                  >
                    {{ t('targetUI.rowActions') }}
                  </button>
                  <div
                    v-if="hasMenu(row)"
                    :id="'target-menu-' + row.id"
                    class="target-menu"
                    popover="auto"
                    :aria-label="t('targetUI.rowActionsNamed', { name: row.name })"
                    @toggle="placePopover"
                  >
                    <button
                      v-if="canEdit(row)"
                      type="button"
                      :disabled="rowsLocked"
                      @click="fromMenu(row, edit)"
                    >
                      {{ t('manage.edit') }}</button
                    ><button
                      v-if="canReveal(row)"
                      type="button"
                      :disabled="rowsLocked"
                      @click="fromMenu(row, reveal)"
                    >
                      {{ t('targetUI.reveal') }}</button
                    ><button
                      v-if="auth.user?.role === 'admin'"
                      type="button"
                      :disabled="rowsLocked"
                      @click="fromMenu(row, permissions)"
                    >
                      {{ t('targetUI.permissions') }}</button
                    ><button
                      v-if="canEdit(row)"
                      type="button"
                      class="danger"
                      :disabled="rowsLocked"
                      @click="fromMenu(row, remove)"
                    >
                      {{ t('manage.remove') }}
                    </button>
                  </div>
                </div>
              </td>
            </tr>
            <tr v-if="status === 'failed'" class="target-state-row">
              <td :colspan="columns" class="empty-row">
                <span role="alert">{{ loadErrorText }}</span>
                <button type="button" @click="load">{{ t('targetUI.retry') }}</button>
              </td>
            </tr>
            <tr v-else-if="status === 'ready' && !rows.length" class="target-state-row">
              <td :colspan="columns" class="empty-row">
                <template v-if="activeFilters"
                  >{{ t('targetUI.emptyFiltered') }}
                  <button type="button" @click="clearFilters">
                    {{ t('targetUI.clearFilters') }}
                  </button></template
                ><template v-else>{{ t('targetUI.empty') }}</template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="pagination">
        <button type="button" :disabled="rowsLocked || page <= 1" @click="changePage(-1)">
          {{ t('targetUI.previous') }}</button
        ><span>{{ t('targetUI.page', { page, count }) }}</span
        ><button
          type="button"
          :disabled="rowsLocked || page * pageSize >= count"
          @click="changePage(1)"
        >
          {{ t('targetUI.next') }}
        </button>
      </div>
    </section>
    <TargetEditor
      v-if="editing"
      :target="editorTarget"
      :servers="servers"
      @close="closeEditor"
      @saved="saved"
    /><TargetPermissions
      v-if="aclTarget"
      :key="aclTarget.id"
      :target-id="aclTarget.id"
      :name="aclTarget.name"
      @close="((aclTarget = null), restoreFocus())"
      @saved="saved"
    /><TargetReveal
      v-if="revealTarget"
      :key="revealTarget.id"
      :target-id="revealTarget.id"
      :name="revealTarget.name"
      @close="((revealTarget = null), restoreFocus())"
    /><ConfirmDialog
      ref="confirmDialog"
      :title="t('manage.confirmDeleteTitle')"
      :confirm-label="t('manage.remove')"
    />
  </main>
</template>
