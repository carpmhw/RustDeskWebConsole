import { expect, it } from 'vitest'
import { QualityTracker } from './session-quality'
// 可控單調時鐘，只驗本機計時規則，不建立連線。
function fixture() {
  let now = 1000
  const tracker = new QualityTracker(() => now)
  return {
    tracker,
    advance: (value: number) => {
      now += value
    },
  }
}
// 尚未開始任何操作時沒有歷時，也不能把首幀當成零毫秒。
it('has no measurements before the first operation', () => {
  const f = fixture()
  f.advance(5000)
  expect(f.tracker.snapshot()).toEqual({
    elapsedMs: 0,
    firstFrameMs: null,
    retryCount: 0,
    lastReason: null,
  })
})
// 首幀未到時歷時照走，首幀維持無資料。
it('keeps the first frame unknown while waiting for presentation', () => {
  const f = fixture()
  f.tracker.attempt(false)
  f.tracker.opened(1)
  f.advance(4200)
  expect(f.tracker.snapshot()).toMatchObject({ elapsedMs: 4200, firstFrameMs: null })
})
// 首幀耗時含取得目標與授權，畫出後固定，媒體重設的重複呈現不改寫。
it('fixes the first frame time at the first presentation of an attempt', () => {
  const f = fixture()
  f.tracker.attempt(false)
  f.advance(300)
  f.tracker.opened(1)
  f.advance(900)
  f.tracker.presented(1)
  f.advance(5000)
  f.tracker.presented(1)
  expect(f.tracker.snapshot()).toMatchObject({ elapsedMs: 6200, firstFrameMs: 1200 })
})
// 自動重試清除舊首幀並從該次嘗試重新計時，歷時、次數與原因延續；舊 revision 晚到無效。
it('restarts only the first frame on automatic retries and ignores old revisions', () => {
  const f = fixture()
  f.tracker.attempt(false)
  f.tracker.opened(1)
  f.advance(1000)
  f.tracker.presented(1)
  f.advance(9000)
  f.tracker.failed('connection_failed')
  f.advance(2000)
  f.tracker.attempt(true)
  f.tracker.presented(1)
  f.tracker.opened(2)
  f.advance(700)
  f.tracker.presented(1)
  expect(f.tracker.snapshot()).toEqual({
    elapsedMs: 12700,
    firstFrameMs: null,
    retryCount: 1,
    lastReason: 'connection_failed',
  })
  f.tracker.presented(2)
  expect(f.tracker.snapshot().firstFrameMs).toBe(700)
  f.tracker.attempt(true)
  expect(f.tracker.snapshot()).toMatchObject({ firstFrameMs: null, retryCount: 2 })
})
// 手動重開是新操作，前次歷時、首幀、次數與原因全部歸零。
it('clears every measurement on a manual restart', () => {
  const f = fixture()
  f.tracker.attempt(false)
  f.tracker.opened(1)
  f.tracker.presented(1)
  f.tracker.failed('connection_failed')
  f.tracker.attempt(true)
  f.advance(8000)
  f.tracker.attempt(false)
  f.advance(50)
  f.tracker.presented(1)
  expect(f.tracker.snapshot()).toEqual({
    elapsedMs: 50,
    firstFrameMs: null,
    retryCount: 0,
    lastReason: null,
  })
})
// 操作結束後歷時凍結，保留當次結果供查看；晚到呈現不得補寫首幀。
it('freezes elapsed time when the operation stops', () => {
  const f = fixture()
  f.tracker.attempt(false)
  f.tracker.opened(1)
  f.advance(3000)
  f.tracker.stop()
  f.advance(60000)
  f.tracker.stop()
  f.tracker.presented(1)
  expect(f.tracker.snapshot()).toMatchObject({ elapsedMs: 3000, firstFrameMs: null })
})
// 快照是當下副本，之後的狀態變化不能改寫已交出的內容。
it('returns an independent snapshot', () => {
  const f = fixture()
  f.tracker.attempt(false)
  const before = f.tracker.snapshot()
  f.advance(1000)
  f.tracker.failed('video_timeout')
  expect(before).toMatchObject({ elapsedMs: 0, lastReason: null })
})
