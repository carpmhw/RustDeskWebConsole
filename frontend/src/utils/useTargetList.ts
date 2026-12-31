import { ref } from 'vue'
import type { AvailableServer, TargetGroups, TargetListRow, TargetPage } from '../api/management'

interface TargetListApi {
  request<T>(path: string, method?: string, body?: unknown, signal?: AbortSignal): Promise<T>
  errorCode(failure: unknown): string
}
// 連續輸入群組時等停頓才查詢，避免佔用目標端點有限的並發額度。
export const GROUP_SUGGEST_DELAY = 250
const PAGE_SIZE = 20

// 目標清單的查詢、取消與選取；CSV、批次刪除與權限確認仍由頁面負責。
// 不註冊生命週期hook，由擁有的頁面在離頁時呼叫 dispose。beforeLoad 讓頁面在舊列失效前關閉浮層。
export function useTargetList(api: TargetListApi, beforeLoad: () => void) {
  const rows = ref<TargetListRow[]>([])
  const servers = ref<AvailableServer[]>([])
  const count = ref(0)
  const page = ref(1)
  const q = ref('')
  const group = ref('')
  // 已套用條件與輸入草稿分離：換頁與 CSV 只用最後一次送出的條件。
  const applied = ref({ q: '', group: '' })
  const status = ref<'loading' | 'ready' | 'failed'>('loading')
  const loadError = ref<string | null>(null)
  const selected = ref(new Map<string, number>())
  const groupOptions = ref<string[]>([])
  const groupTruncated = ref(false)
  const groupFailed = ref(false)
  const controller = new AbortController()
  let alive = true
  let loadRevision = 0
  let groupController: AbortController | null = null
  let groupTimer: ReturnType<typeof setTimeout> | null = null

  // 最新查詢才更新列表；開始時清除版本選取並關閉舊列選單，失敗時不留下與條件不符的舊資料。
  async function load(): Promise<void> {
    const current = ++loadRevision
    status.value = 'loading'
    loadError.value = null
    selected.value.clear()
    beforeLoad()
    const query = new URLSearchParams({ page: String(page.value), page_size: String(PAGE_SIZE) })
    if (applied.value.q) query.set('q', applied.value.q)
    if (applied.value.group) query.set('group', applied.value.group)
    try {
      const [targets, available] = await Promise.all([
        api.request<TargetPage>(
          'api/v1/targets?' + query.toString(),
          'GET',
          undefined,
          controller.signal,
        ),
        api.request<AvailableServer[]>(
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
        loadError.value = api.errorCode(failure)
        status.value = 'failed'
      }
    }
  }
  // 送出草稿成為已套用條件並回第一頁，避免舊分頁超過可見範圍。
  async function search(): Promise<void> {
    applied.value = { q: q.value, group: group.value }
    page.value = 1
    await load()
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
        const result = await api.request<TargetGroups>(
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
  // 選取只保存UUID／Version。
  function select(row: TargetListRow, checked: boolean): void {
    if (checked) selected.value.set(row.id, row.version)
    else selected.value.delete(row.id)
  }
  // 離頁取消查詢與群組建議並清除選取，晚到回應不得恢復舊資料。
  function dispose(): void {
    alive = false
    loadRevision++
    controller.abort()
    groupController?.abort()
    if (groupTimer) clearTimeout(groupTimer)
    selected.value.clear()
  }
  return {
    rows,
    servers,
    count,
    page,
    pageSize: PAGE_SIZE,
    q,
    group,
    applied,
    status,
    loadError,
    selected,
    groupOptions,
    groupTruncated,
    groupFailed,
    load,
    search,
    changePage,
    suggestGroups,
    select,
    dispose,
  }
}
