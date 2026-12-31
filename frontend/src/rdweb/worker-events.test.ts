import { expect, it, vi } from 'vitest'
import { classifyWorkerEvent, discardWorkerEvent } from './worker-events'
import type { VideoWorkerEvent } from './video-types'

// 測試資料刻意超出宣告型別，模擬不可信的跨Worker內容。
function event(value: object): VideoWorkerEvent {
  return { revision: 3, ...value } as unknown as VideoWorkerEvent
}

// 純量事件只帶出白名單欄位，附加內容不會隨分類結果進入頁面。
it('copies only allowed fields of scalar events', () => {
  const input = {
    input_generation: 2,
    display: { display: 0, width: 320, height: 240 },
    platform: 'linux',
    sas: false,
    ready: true,
    keyboard: true,
    clipboard: true,
  }
  const extra = { origin: 'public-extra' }
  expect(
    classifyWorkerEvent(
      event({ type: 'input-state', ...input, display: { ...input.display, ...extra }, ...extra }),
    ),
  ).toEqual({ type: 'input-state', input: { revision: 3, ...input } })
  const ack = { input_generation: 2, batch_id: 1, sent: false }
  expect(classifyWorkerEvent(event({ type: 'input-ack', ...ack, ...extra }))).toEqual({
    type: 'input-ack',
    ack: { revision: 3, ...ack },
  })
  expect(
    classifyWorkerEvent(event({ type: 'failure', cause: 'network', code: 'public-x', ...extra })),
  ).toEqual({ type: 'failure', terminal: { cause: 'network', code: 'connection_failed' } })
})

// 帶資源的事件維持同一參考，分類不關閉也不複製，釋放責任仍在host。
it('passes owned resources through by reference', () => {
  const frame = { close: vi.fn() }
  const image = event({ type: 'frame', generation: 1, frame_id: 1, frame })
  expect(classifyWorkerEvent(image)).toBe(image)
  expect(frame.close).not.toHaveBeenCalled()
  const reply = event({ type: 'clipboard-data', request_id: 1, bytes: new Uint8Array([5]) })
  expect(classifyWorkerEvent(reply)).toEqual({ type: 'clipboard', reply })
  expect((classifyWorkerEvent(reply) as { reply: unknown }).reply).toBe(reply)
})

// 損壞內容只以固定錯誤拒絕，錯誤文字不含原值。
it.each([
  { type: 'phase', phase: 'public-x' },
  { type: 'failure', cause: 'public-x', code: 'connection_failed' },
  { type: 'activity', open: 'true' },
  { type: 'operation-error', code: 'public-x' },
  { type: 'input-ack', input_generation: 0, batch_id: 1.5, sent: true },
  { type: 'clipboard-sent', request_id: 0 },
  { type: 'public-x' },
])('rejects damaged content with a fixed error: %j', (value) => {
  expect(() => classifyWorkerEvent(event(value))).toThrow(/^protocol_error$/)
})

// 丟棄時釋放影格並清除剪貼簿內容，其餘事件沒有可釋放資源。
it('releases resources of discarded events', () => {
  const frame = { close: vi.fn() }
  discardWorkerEvent(event({ type: 'frame', frame }))
  discardWorkerEvent(event({ type: 'capabilities', frame }))
  expect(frame.close).toHaveBeenCalledTimes(2)
  const bytes = new Uint8Array([1, 2])
  discardWorkerEvent(event({ type: 'clipboard-data', bytes }))
  expect([...bytes]).toEqual([0, 0])
  discardWorkerEvent(event({ type: 'phase', phase: 'streaming' }))
})
