import { expect, it } from 'vitest'
import { controlState, type ControlInputs } from './control-state'
import type { InputState } from './interaction-types'

const input: InputState = {
  revision: 1,
  input_generation: 1,
  display: { display: 0, width: 1280, height: 720 },
  platform: 'linux',
  sas: false,
  ready: true,
  keyboard: true,
  clipboard: true,
}
const base: ControlInputs = {
  phase: 'streaming',
  retry: { phase: 'idle', attempt: 0, enabled: true },
  socketOpen: true,
  input,
  focused: false,
  hadControl: false,
}

// 初次串流尚未點畫面時是等待控制；取得焦點才算控制中。
it('waits for the first focus before reporting control', () => {
  expect(controlState(base)).toBe('waiting')
  expect(controlState({ ...base, focused: true, hadControl: true })).toBe('active')
})

// 曾控制後移焦到本機工具即顯示暫停，而不是回到初次等待。
it('reports paused after focus leaves a controlled surface', () => {
  expect(controlState({ ...base, hadControl: true })).toBe('paused')
})

// 鍵盤權限不足時即使有焦點也只能檢視，不得顯示控制中。
it('treats missing keyboard permission as view only', () => {
  const viewOnly = { ...input, keyboard: false }
  expect(controlState({ ...base, input: viewOnly })).toBe('view_only')
  expect(controlState({ ...base, input: viewOnly, focused: true, hadControl: true })).toBe(
    'view_only',
  )
})

// 部分權限（剪貼簿不可用）不影響鍵鼠控制狀態，由按鈕各自限制。
it('keeps control state for partial permissions', () => {
  expect(controlState({ ...base, input: { ...input, clipboard: false }, focused: true })).toBe(
    'active',
  )
})

// 輸入尚未就緒時維持等待，避免在協定確認前宣稱可控制。
it('waits while input is not ready', () => {
  expect(controlState({ ...base, input: { ...input, ready: false }, hadControl: true })).toBe(
    'waiting',
  )
})

// 重連等待或重試中的連線優先顯示重連，不顯示控制中。
it('prioritises reconnecting over focus', () => {
  expect(
    controlState({
      ...base,
      focused: true,
      retry: { phase: 'waiting', attempt: 1, enabled: true },
    }),
  ).toBe('reconnecting')
  expect(controlState({ ...base, retry: { phase: 'connecting', attempt: 2, enabled: true } })).toBe(
    'reconnecting',
  )
  expect(controlState({ ...base, retry: { phase: 'connecting', attempt: 0, enabled: true } })).toBe(
    'waiting',
  )
})

// 未串流、socket 關閉或尚無輸入狀態時不顯示任何控制提示。
it('hides control state outside an open stream', () => {
  expect(controlState({ ...base, phase: 'awaiting_video' })).toBeNull()
  expect(controlState({ ...base, socketOpen: false })).toBeNull()
  expect(controlState({ ...base, input: null })).toBeNull()
})
