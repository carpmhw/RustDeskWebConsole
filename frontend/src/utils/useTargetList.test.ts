import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TargetListRow } from '../api/management'
import { GROUP_SUGGEST_DELAY, useTargetList } from './useTargetList'

interface Call {
  path: string
  signal: AbortSignal
  resolve: (value: unknown) => void
  reject: (failure: unknown) => void
}
// 只保留清單邏輯會用到的欄位，其餘呈現欄位由E2E驗證。
function row(id: string, version = 1): TargetListRow {
  return { id, version, name: id } as TargetListRow
}
// 讓已完成的請求走完所有後續處理。
const settle = () => new Promise<void>((resolve) => setTimeout(resolve))
// 每個請求都由測試手動完成，才能重現反序與離頁後才到的回應。
function setup() {
  const calls: Call[] = []
  const beforeLoad = vi.fn()
  const list = useTargetList(
    {
      request: <T>(path: string, _method?: string, _body?: unknown, signal?: AbortSignal) =>
        new Promise<T>((resolve, reject) =>
          calls.push({ path, signal: signal!, resolve: resolve as Call['resolve'], reject }),
        ),
      errorCode: (failure) => String(failure),
    },
    beforeLoad,
  )
  // 完成指定次序的一組清單與伺服器查詢。
  const finish = async (index: number, items: TargetListRow[], count = items.length) => {
    const lists = calls.filter((call) => call.path.startsWith('api/v1/targets?'))
    const servers = calls.filter((call) => call.path === 'api/v1/servers/available')
    lists[index]!.resolve({ items, count })
    servers[index]!.resolve([])
    await settle()
  }
  return { list, calls, beforeLoad, finish }
}

describe('useTargetList', () => {
  // 換頁當下就清除選取並通知頁面關閉浮層，不等回應。
  it('clears the selection as soon as paging starts', async () => {
    const { list, calls, beforeLoad, finish } = setup()
    const first = list.load()
    await finish(0, [row('a')], 21)
    await first
    list.select(row('a', 7), true)
    expect([...list.selected.value]).toEqual([['a', 7]])
    void list.changePage(1)
    expect(list.selected.value.size).toBe(0)
    expect(list.status.value).toBe('loading')
    expect(beforeLoad).toHaveBeenCalledTimes(2)
    expect(calls.at(-2)!.path).toBe('api/v1/targets?page=2&page_size=20')
  })

  // 較早的回應或失敗晚到時，不覆蓋最新清單，也不清除新的選取。
  it.each(['success', 'failure'])('ignores a late %s from an older query', async (kind) => {
    const { list, calls, finish } = setup()
    void list.load()
    list.q.value = 'new'
    const latest = list.search()
    await finish(1, [row('new')])
    await latest
    list.select(row('new'), true)
    if (kind === 'success') await finish(0, [row('old')], 9)
    else {
      calls[0]!.reject('late')
      await settle()
    }
    expect(list.rows.value.map((item) => item.id)).toEqual(['new'])
    expect([list.count.value, list.status.value, list.loadError.value]).toEqual([1, 'ready', null])
    expect(list.selected.value.has('new')).toBe(true)
  })

  // 尚未送出的草稿不影響換頁；重新搜尋才套用並回到第一頁。
  it('keeps applied filters separate from drafts', () => {
    const { list, calls } = setup()
    list.q.value = 'one'
    list.group.value = 'g 1'
    void list.search()
    list.q.value = 'draft'
    void list.changePage(1)
    expect(calls.at(-2)!.path).toBe('api/v1/targets?page=2&page_size=20&q=one&group=g+1')
    void list.search()
    expect(calls.at(-2)!.path).toBe('api/v1/targets?page=1&page_size=20&q=draft&group=g+1')
  })

  // 目前查詢失敗時不留下與條件不符的舊資料。
  it('drops stale rows when the current query fails', async () => {
    const { list, calls, finish } = setup()
    void list.load()
    await finish(0, [row('a')])
    const failed = list.load()
    calls[2]!.reject('forbidden')
    await failed
    expect(list.rows.value).toEqual([])
    expect([list.count.value, list.status.value, list.loadError.value]).toEqual([
      0,
      'failed',
      'forbidden',
    ])
  })

  // 離頁中止在途請求並清除選取，晚到回應不得恢復資料。
  it('aborts and stays empty after dispose', async () => {
    const { list, calls, finish } = setup()
    list.select(row('a'), true)
    void list.load()
    list.select(row('a'), true)
    list.dispose()
    expect(calls.every((call) => call.signal.aborted)).toBe(true)
    expect(list.selected.value.size).toBe(0)
    await finish(0, [row('a')])
    expect(list.rows.value).toEqual([])
    expect(list.status.value).toBe('loading')
  })

  describe('group suggestions', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    // 連續輸入只送最後一次；新的輸入中止在途建議，舊結果不得覆蓋。
    it('debounces and keeps only the latest suggestion', async () => {
      const { list, calls } = setup()
      list.group.value = 'a'
      list.suggestGroups()
      list.group.value = 'ab'
      list.suggestGroups()
      vi.advanceTimersByTime(GROUP_SUGGEST_DELAY)
      expect(calls.map((call) => call.path)).toEqual(['api/v1/targets/groups?q=ab'])
      list.group.value = ''
      list.suggestGroups()
      expect(calls[0]!.signal.aborted).toBe(true)
      vi.advanceTimersByTime(GROUP_SUGGEST_DELAY)
      expect(calls[1]!.path).toBe('api/v1/targets/groups')
      calls[1]!.resolve({ items: ['new'], truncated: true })
      calls[0]!.resolve({ items: ['old'], truncated: false })
      await vi.advanceTimersByTimeAsync(0)
      expect([list.groupOptions.value, list.groupTruncated.value]).toEqual([['new'], true])
    })

    // 失敗只標示建議不可用；離頁後不再送出已排定的查詢。
    it('reports failures and cancels a pending query on dispose', async () => {
      const { list, calls } = setup()
      list.suggestGroups()
      vi.advanceTimersByTime(GROUP_SUGGEST_DELAY)
      calls[0]!.reject('failed')
      await vi.advanceTimersByTimeAsync(0)
      expect(list.groupFailed.value).toBe(true)
      list.suggestGroups()
      list.dispose()
      vi.advanceTimersByTime(GROUP_SUGGEST_DELAY)
      expect(calls).toHaveLength(1)
    })
  })
})
