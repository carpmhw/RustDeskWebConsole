import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AutoRefresh } from './autoRefresh'

// 以模擬時鐘控制間隔，不依賴真實等待。
beforeEach(() => vi.useFakeTimers())
// 不把模擬時鐘遺留到其他測試。
afterEach(() => vi.useRealTimers())

// 預設關閉；開啟後每 30 秒才執行一次，開關本身不立即送出。
it('is off by default and runs every thirty seconds once enabled', async () => {
  const run = vi.fn(async () => {})
  const refresh = new AutoRefresh(run, () => true)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(run).not.toHaveBeenCalled()
  refresh.setEnabled(true)
  await vi.advanceTimersByTimeAsync(29_999)
  expect(run).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(run).toHaveBeenCalledTimes(2)
  refresh.setEnabled(false)
  await vi.advanceTimersByTimeAsync(90_000)
  expect(run).toHaveBeenCalledTimes(2)
  refresh.dispose()
})

// 暫停條件成立（隱藏、刷新中、確認中）時不送請求，恢復後下一個間隔才執行。
it('skips runs while paused', async () => {
  const run = vi.fn(async () => {})
  let allowed = false
  const refresh = new AutoRefresh(run, () => allowed)
  refresh.setEnabled(true)
  await vi.advanceTimersByTimeAsync(90_000)
  expect(run).not.toHaveBeenCalled()
  allowed = true
  await vi.advanceTimersByTimeAsync(30_000)
  expect(run).toHaveBeenCalledTimes(1)
  refresh.dispose()
})

// 前一次未完成時不重疊，完成後才從頭計算下一個間隔。
it('never overlaps and schedules after completion', async () => {
  let finish!: () => void
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  const refresh = new AutoRefresh(run, () => true)
  refresh.setEnabled(true)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(run).toHaveBeenCalledTimes(1)
  finish()
  await vi.advanceTimersByTimeAsync(29_999)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(2)
  refresh.dispose()
})

// 離頁後停止：晚到的完成不再排程，也無殘留計時器。
it('stops for good after dispose', async () => {
  let finish!: () => void
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  const refresh = new AutoRefresh(run, () => true)
  refresh.setEnabled(true)
  await vi.advanceTimersByTimeAsync(30_000)
  refresh.dispose()
  finish()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(run).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
  refresh.setEnabled(true)
  expect(refresh.active).toBe(false)
})
