import type { FailureCode } from './types'
export interface QualitySnapshot {
  // 本次手動操作至今的毫秒數；操作結束後固定。
  elapsedMs: number
  // 目前嘗試從開始到首次呈現的毫秒數；null 代表尚未畫出，不得當成零。
  firstFrameMs: number | null
  // 本次操作累計的自動嘗試次數；不隨重連預算補足而歸零。
  retryCount: number
  // 最近一次嘗試失敗的固定安全分類。
  lastReason: FailureCode | null
}
export class QualityTracker {
  private startedAt: number | null = null
  private stoppedAt: number | null = null
  private attemptAt = 0
  private revision: number | null = null
  private firstFrameMs: number | null = null
  private retryCount = 0
  private lastReason: FailureCode | null = null
  // 只保留當次操作的純量，不建 timer、不保存歷史，也不做遙測。
  constructor(private readonly now: () => number) {}
  // 手動開始整組歸零；自動嘗試只重算首幀並累加次數，歷時與原因延續。
  attempt(automatic: boolean): void {
    this.attemptAt = this.now()
    this.revision = null
    this.firstFrameMs = null
    if (automatic) {
      this.retryCount++
      return
    }
    this.startedAt = this.attemptAt
    this.stoppedAt = null
    this.retryCount = 0
    this.lastReason = null
  }
  // 綁定本次嘗試的 revision，之後只有它能寫入首幀。
  opened(revision: number): void {
    this.revision = revision
  }
  // 首次有效呈現後固定；媒體重設的重複呈現與舊嘗試晚到都不改寫。
  presented(revision: number): void {
    if (this.revision === revision && this.firstFrameMs === null)
      this.firstFrameMs = this.now() - this.attemptAt
  }
  // 只收固定分類，不收原生例外或遠端文字。
  failed(code: FailureCode): void {
    this.lastReason = code
  }
  // 操作結束即凍結歷時，保留當次結果供查看，並拒絕晚到呈現。
  stop(): void {
    this.revision = null
    this.stoppedAt ??= this.now()
  }
  // 每次讀取都重算歷時並交出副本，呼叫端停表再恢復也不會累積誤差。
  snapshot(): QualitySnapshot {
    return {
      elapsedMs: this.startedAt === null ? 0 : (this.stoppedAt ?? this.now()) - this.startedAt,
      firstFrameMs: this.firstFrameMs,
      retryCount: this.retryCount,
      lastReason: this.lastReason,
    }
  }
}
