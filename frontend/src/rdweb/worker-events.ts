import { failureCode, type Phase } from './types'
import { OPERATION_CODES } from './interaction-types'
import { checkDisplay } from './video-limits'
import type { ClipboardReply, InputAck, InputState, Terminal } from './interaction-types'
import type { VideoWorkerEvent } from './video-types'

// 分類後的Worker訊息：純量已驗證並只含白名單欄位；帶資源的事件保留原參考，由host決定釋放。
export type WorkerMessage =
  | Exclude<VideoWorkerEvent, { type: 'failure' | 'input-state' | 'input-ack' } | ClipboardReply>
  | { type: 'failure'; terminal: Terminal }
  | { type: 'input-state'; input: InputState }
  | { type: 'input-ack'; ack: InputAck }
  | { type: 'clipboard'; reply: ClipboardReply }

const phases: Phase[] = [
  'connecting',
  'awaiting_ready',
  'verifying_identity',
  'awaiting_hash',
  'assisting',
  'awaiting_login',
  'awaiting_video',
  'streaming',
]
// 遲到資源仍由receiver清理，不能把payload spread到公開state。
export function discardWorkerEvent(value: VideoWorkerEvent): void {
  if (value.type === 'frame' || value.type === 'capabilities') value.frame.close()
  if (
    value.type === 'clipboard-data' &&
    value.bytes instanceof Uint8Array &&
    value.bytes.byteLength
  )
    value.bytes.fill(0)
}
// input安全snapshot只採白名單scalar，忽略任何extra origin／文字欄位。
export function inputSnapshot(v: InputState): InputState {
  checkDisplay(v.display)
  if (
    !Number.isSafeInteger(v.input_generation) ||
    v.input_generation < 0 ||
    !['windows', 'linux', 'unsupported'].includes(v.platform) ||
    [v.sas, v.ready, v.keyboard, v.clipboard].some(
      /* bool不能被truthy字串升權。 */ (b) => typeof b !== 'boolean',
    )
  )
    throw new Error('protocol_error')
  return {
    revision: v.revision,
    input_generation: v.input_generation,
    display: { display: v.display.display, width: v.display.width, height: v.display.height },
    platform: v.platform,
    sas: v.sas,
    ready: v.ready,
    keyboard: v.keyboard,
    clipboard: v.clipboard,
  }
}
// 只分類與驗證內容，不判定revision、不釋放資源也不改狀態；這些責任留在host。
export function classifyWorkerEvent(value: VideoWorkerEvent): WorkerMessage {
  switch (value.type) {
    case 'capabilities':
    case 'assist':
    case 'peer':
    case 'format':
    case 'frame':
    case 'stats':
    case 'meter':
    case 'disposed':
      return value
    case 'phase':
      if (!phases.includes(value.phase)) throw new Error('protocol_error')
      return value
    case 'activity':
      if (typeof value.open !== 'boolean') throw new Error('protocol_error')
      return value
    case 'operation-error':
      if (!OPERATION_CODES.includes(value.code)) throw new Error('protocol_error')
      return value
    case 'failure':
      if (!['network', 'temporary', 'fatal', 'stopped'].includes(value.cause))
        throw new Error('protocol_error')
      return {
        type: 'failure',
        terminal: { code: failureCode(value.code), cause: value.cause },
      }
    case 'input-state':
      return { type: 'input-state', input: inputSnapshot(value) }
    case 'input-ack':
      if (
        ![value.input_generation, value.batch_id].every(
          /* 精確primitive tag才能還credit。 */ (n) => Number.isSafeInteger(n) && n >= 0,
        ) ||
        value.batch_id < 1 ||
        typeof value.sent !== 'boolean'
      )
        throw new Error('protocol_error')
      return {
        type: 'input-ack',
        ack: {
          revision: value.revision,
          input_generation: value.input_generation,
          batch_id: value.batch_id,
          sent: value.sent,
        },
      }
    // 剪貼簿回覆與未知種類都必須有有效的request標記，是否屬於目前操作由host比對。
    default:
      if (!Number.isSafeInteger(value.request_id) || value.request_id < 1)
        throw new Error('protocol_error')
      return { type: 'clipboard', reply: value }
  }
}
