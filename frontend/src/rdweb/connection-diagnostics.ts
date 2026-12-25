import type { RetryState } from './interaction-types'
import { FAILURE_CODES, type FailureCode, type Phase } from './types'
export type DiagnosticStage =
  'authorizing' | 'channel' | 'identity' | 'login' | 'awaiting_video' | 'streaming' | 'unknown'
export interface ConnectionDiagnosis {
  // 最後可確認的階段，不代表已確定故障位置。
  stage: DiagnosticStage
  code: FailureCode | 'unknown'
  // 含首次嘗試；沿用重連預算的計數，穩定連線後重新起算。
  attempts: number
  at_utc: string
}
export type DiagnosticAdvice =
  | 'https'
  | 'browser'
  | 'resources'
  | 'desktop'
  | 'credentials'
  | 'administrator'
  | 'verification'
  | 'wait'
  | 'reconnect'
  | 'authorizing'
  | 'channel'
  | 'login'
  | 'network'
  | 'general'
// 籠統的失敗碼不足以判斷原因，不列在此表，改依階段建議。
const REASON_ADVICE: Partial<Record<FailureCode | 'unknown', DiagnosticAdvice>> = {
  insecure_context: 'https',
  video_unsupported: 'browser',
  codec_unsupported: 'browser',
  video_decode_failed: 'browser',
  video_backpressure: 'resources',
  input_backpressure: 'resources',
  video_timeout: 'desktop',
  remote_desktop_unavailable: 'desktop',
  peer_display_invalid: 'desktop',
  login_assist_failed: 'credentials',
  remote_login_failed: 'credentials',
  access_revoked: 'administrator',
  terminated: 'administrator',
  crypto_failed: 'verification',
  protocol_error: 'verification',
  rate_limited: 'wait',
  time_limit: 'reconnect',
  connection_ended: 'reconnect',
  idle: 'reconnect',
}
const STAGE_ADVICE: Record<DiagnosticStage, DiagnosticAdvice> = {
  authorizing: 'authorizing',
  channel: 'channel',
  identity: 'verification',
  login: 'login',
  awaiting_video: 'desktop',
  streaming: 'network',
  unknown: 'general',
}
// 終態不是步驟，回傳 null 讓呼叫端保留最後有效階段。
export function stageOf(phase: Phase): DiagnosticStage | null {
  switch (phase) {
    case 'connecting':
    case 'awaiting_ready':
      return 'channel'
    case 'verifying_identity':
      return 'identity'
    case 'awaiting_hash':
    case 'assisting':
    case 'awaiting_login':
      return 'login'
    case 'awaiting_video':
    case 'streaming':
      return phase
    case 'failed':
    case 'closed':
      return null
  }
}
// 可分享內容的唯一入口：清單外的文字一律改為 unknown，原始例外不得進入診斷。
export function diagnose(
  stage: DiagnosticStage,
  code: string,
  attempts: number,
  at: Date,
): ConnectionDiagnosis {
  return {
    stage,
    code: FAILURE_CODES.find((known) => known === code) ?? 'unknown',
    attempts,
    at_utc: at.toISOString(),
  }
}
// 原因比階段明確時優先；兩者都不足時只給一般建議，不推測哪一台伺服器故障。
export function adviceFor(value: ConnectionDiagnosis): DiagnosticAdvice {
  return REASON_ADVICE[value.code] ?? STAGE_ADVICE[value.stage]
}
// 預覽與複製共用同一字串，欄位固定且不隨語系改變，方便維運人員比對。
export function summaryText(value: ConnectionDiagnosis): string {
  return `stage: ${value.stage}\ncode: ${value.code}\nattempts: ${value.attempts}\nat_utc: ${value.at_utc}`
}
export class DiagnosticTracker {
  private stage: DiagnosticStage = 'unknown'
  private code: FailureCode | null = null
  private result: ConnectionDiagnosis | null = null
  // 只旁觀連線流程的純量，不保存歷史，也不影響重試裁決。
  constructor(private readonly now: () => Date = () => new Date()) {}
  // 每次嘗試重新蒐集證據，避免把前一次的階段與這次的原因拼在一起。
  attempt(): void {
    this.stage = 'authorizing'
    this.code = null
    this.result = null
  }
  // 取得授權並開啟連線後，至少可確認已進入建立通道。
  opened(): void {
    this.stage = 'channel'
  }
  // 呼叫端已排除舊 revision；終態抵達時保留最後有效階段。
  phase(value: Phase): void {
    this.stage = stageOf(value) ?? this.stage
  }
  // 記下本次嘗試的分類，供重連耗盡時說明最近一次失敗。
  failed(code: FailureCode): void {
    this.code = code
  }
  // 只有帶原因的終態才產生診斷；耗盡碼只說明為何停止重試，故優先保留最近分類。
  settle(state: RetryState): void {
    if (state.phase !== 'exhausted' || !state.code) {
      this.result = null
      return
    }
    const exhausted = state.code === 'reconnect_exhausted' || state.code === 'reconnect_timeout'
    this.result ??= diagnose(
      this.stage,
      exhausted ? (this.code ?? state.code) : state.code,
      state.attempt + 1,
      this.now(),
    )
  }
  // 沒有失敗時為 null；結果建立後不再改寫。
  current(): ConnectionDiagnosis | null {
    return this.result
  }
}
