import type { Phase } from './types'
import type { InputState, RetryState } from './interaction-types'

export type ControlState = 'reconnecting' | 'view_only' | 'waiting' | 'active' | 'paused'
export interface ControlInputs {
  phase: Phase
  retry: RetryState
  socketOpen: boolean
  input: InputState | null
  focused: boolean
  // 本次輸入作用域內是否曾取得控制，用來區分「尚未開始」與「已暫停」。
  hadControl: boolean
}

// 依連線階段優先、再看有效權限與焦點推導本機提示；只描述本機鍵鼠去向，不宣稱遠端已執行。
// 重連中一律不顯示控制中；鍵盤權限不足即僅供檢視，避免把畫面點擊誤導為可操作。
export function controlState(value: ControlInputs): ControlState | null {
  if (
    value.retry.phase === 'waiting' ||
    (value.retry.phase === 'connecting' && value.retry.attempt > 0)
  )
    return 'reconnecting'
  if (value.phase !== 'streaming' || !value.socketOpen || !value.input) return null
  if (!value.input.keyboard) return 'view_only'
  if (value.focused) return 'active'
  if (!value.input.ready) return 'waiting'
  return value.hadControl ? 'paused' : 'waiting'
}
