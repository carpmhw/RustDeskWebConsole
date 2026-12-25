import { expect, it } from 'vitest'
import {
  adviceFor,
  diagnose,
  DiagnosticTracker,
  stageOf,
  summaryText,
} from './connection-diagnostics'
import type { RetryState } from './interaction-types'
import type { Phase } from './types'
const at = new Date('2026-12-25T01:02:03.456Z')
// 固定時鐘的追蹤器；結果只由公開的重試狀態推進。
function tracker(): DiagnosticTracker {
  return new DiagnosticTracker(() => at)
}
// 重試狀態只含公開欄位，attempt 是已用掉的自動重試次數。
function retry(phase: RetryState['phase'], code?: RetryState['code'], attempt = 0): RetryState {
  return { phase, attempt, enabled: true, code }
}

// 每個連線階段都對應到一個使用者可理解的步驟；終態不是步驟，不得覆蓋最後有效階段。
it('maps every protocol phase to its last confirmed stage', () => {
  const expected: Record<Phase, ReturnType<typeof stageOf>> = {
    connecting: 'channel',
    awaiting_ready: 'channel',
    verifying_identity: 'identity',
    awaiting_hash: 'login',
    assisting: 'login',
    awaiting_login: 'login',
    awaiting_video: 'awaiting_video',
    streaming: 'streaming',
    failed: null,
    closed: null,
  }
  for (const [phase, stage] of Object.entries(expected)) expect(stageOf(phase as Phase)).toBe(stage)
})
// 尚未開啟連線前只能確認在準備授權；開啟後才算建立通道。
it('distinguishes authorization from channel setup', () => {
  const t = tracker()
  t.attempt()
  t.settle(retry('exhausted', 'connection_failed'))
  expect(t.current()).toEqual({
    stage: 'authorizing',
    code: 'connection_failed',
    attempts: 1,
    at_utc: '2026-12-25T01:02:03.456Z',
  })
  t.attempt()
  t.opened()
  t.settle(retry('connecting'))
  expect(t.current()).toBeNull()
  t.settle(retry('exhausted', 'connection_timeout'))
  expect(t.current()).toMatchObject({ stage: 'channel', code: 'connection_timeout' })
})
// 終態階段晚於最後有效階段抵達，仍須指出登入後的等待畫面，不能退回未知。
it('keeps the last confirmed stage when the terminal phase arrives', () => {
  const t = tracker()
  t.attempt()
  t.opened()
  for (const phase of ['verifying_identity', 'awaiting_login', 'awaiting_video', 'failed'] as const)
    t.phase(phase)
  t.settle(retry('exhausted', 'video_timeout'))
  expect(t.current()).toMatchObject({ stage: 'awaiting_video', code: 'video_timeout' })
})
// 沒有開始任何嘗試就沒有階段證據，維持未知而不猜測。
it('reports unknown when no attempt was observed', () => {
  const t = tracker()
  t.settle(retry('exhausted', 'connection_failed'))
  expect(t.current()?.stage).toBe('unknown')
})
// 耗盡只是停止重試的理由；保留最近一次分類，沒有分類時才使用耗盡碼。
it('keeps the latest classification when automatic retries are exhausted', () => {
  for (const code of ['reconnect_exhausted', 'reconnect_timeout'] as const) {
    const t = tracker()
    t.attempt()
    t.failed('connection_timeout')
    t.settle(retry('exhausted', code, 3))
    expect(t.current()).toMatchObject({ code: 'connection_timeout', attempts: 4 })
    t.attempt()
    t.settle(retry('exhausted', code, 1))
    expect(t.current()).toMatchObject({ code, attempts: 2 })
  }
})
// 最終原因優先於先前的暫時性分類；重複發布同一終態不改寫時間或內容。
it('prefers the final reason and freezes the first terminal result', () => {
  let now = at
  const t = new DiagnosticTracker(() => now)
  t.attempt()
  t.failed('connection_failed')
  t.settle(retry('exhausted', 'access_revoked', 1))
  const first = t.current()
  now = new Date('2026-12-25T09:00:00Z')
  t.settle(retry('exhausted', 'access_revoked', 1))
  expect(t.current()).toBe(first)
  expect(first?.code).toBe('access_revoked')
})
// 等待重試、主動結束與重新開始都沒有失敗可說明。
it('has no diagnosis unless the operation ended in failure', () => {
  const t = tracker()
  t.attempt()
  for (const phase of ['idle', 'connecting', 'waiting', 'restored', 'stopped'] as const) {
    t.settle(retry('exhausted', 'connection_failed'))
    t.settle(retry(phase))
    expect(t.current()).toBeNull()
  }
})
// 摘要只有四個固定欄位；任何不在清單內的文字（含識別資料）都只輸出 unknown。
it('emits only the allow-listed summary fields', () => {
  expect(summaryText(diagnose('awaiting_video', 'video_timeout', 2, at))).toBe(
    'stage: awaiting_video\ncode: video_timeout\nattempts: 2\nat_utc: 2026-12-25T01:02:03.456Z',
  )
  const secret = 'Error: 192.0.2.10 public-target 123456789 https://private.example'
  expect(summaryText(diagnose('unknown', secret, 1, at))).toBe(
    'stage: unknown\ncode: unknown\nattempts: 1\nat_utc: 2026-12-25T01:02:03.456Z',
  )
})
// 已知原因優先決定下一步；只有籠統失敗才依階段給建議，等待畫面不得導向密碼檢查。
it('chooses the next step from the reason before the stage', () => {
  const advice = (stage: Parameters<typeof diagnose>[0], code: string) =>
    adviceFor(diagnose(stage, code, 1, at))
  expect(advice('awaiting_video', 'video_timeout')).toBe('desktop')
  expect(advice('awaiting_video', 'connection_failed')).toBe('desktop')
  expect(advice('channel', 'connection_failed')).toBe('channel')
  expect(advice('channel', 'connection_timeout')).toBe('channel')
  expect(advice('authorizing', 'connection_failed')).toBe('authorizing')
  expect(advice('login', 'login_assist_failed')).toBe('credentials')
  expect(advice('login', 'connection_timeout')).toBe('login')
  expect(advice('streaming', 'connection_failed')).toBe('network')
  expect(advice('unknown', 'insecure_context')).toBe('https')
  expect(advice('channel', 'video_unsupported')).toBe('browser')
  expect(advice('streaming', 'access_revoked')).toBe('administrator')
  expect(advice('streaming', 'terminated')).toBe('administrator')
  expect(advice('unknown', 'private detail')).toBe('general')
})
