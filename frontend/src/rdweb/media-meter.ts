// 解碼器可能不輸出隱藏影格，超過此數的未配對提交從最舊者淘汰，記憶體不隨連線時間成長。
const PENDING_LIMIT = 32
export interface MeterSample {
  // 瀏覽器 WebSocket 收到的有效負載，不含 TCP／TLS 額外負擔。
  mbps: number
  // 同一世代唯一配對的「提交到輸出」平均毫秒；沒有樣本為 null，不得當成零。
  decodeMs: number | null
  // 已解碼但因有更新影格而未交付呈現的張數，不含世代切換。
  dropped: number
  // 本窗內等待解碼（自有佇列加原生佇列）的最高張數。
  queuePeak: number
}
export class MediaMeter {
  #startedAt: number
  #bytes = 0
  #decodeTotal = 0
  #decodeCount = 0
  #dropped = 0
  #queuePeak = 0
  #submitted = new Map<number, number>()
  // 只累計純量，由既有ticker每秒取走一次；不建timer，也不保存影格或內容。
  constructor(private readonly now: () => number) {
    this.#startedAt = now()
  }
  // 供驗證記憶體上限，不代表解碼器實際佇列。
  get pending(): number {
    return this.#submitted.size
  }
  // 計入整個binary訊息，包含影像以外的加密控制資料。
  received(bytes: number): void {
    this.#bytes += bytes
  }
  // 時間戳重複就無法判斷輸出屬於哪次提交，標為NaN使兩者都不計。
  submitted(timestamp: number): void {
    this.#submitted.set(timestamp, this.#submitted.has(timestamp) ? NaN : this.now())
    if (this.#submitted.size > PENDING_LIMIT)
      this.#submitted.delete(this.#submitted.keys().next().value!)
  }
  // 沒有對應提交或配對不唯一的輸出直接排除，不以估計值補上。
  decoded(timestamp: number): void {
    const submittedAt = this.#submitted.get(timestamp)
    if (submittedAt === undefined) return
    this.#submitted.delete(timestamp)
    if (Number.isNaN(submittedAt)) return
    this.#decodeTotal += this.now() - submittedAt
    this.#decodeCount++
  }
  // 只計新影格取代尚未交付者，代表呈現端跟不上。
  dropped(): void {
    this.#dropped++
  }
  // 只留峰值，不保存逐次佇列長度。
  queued(count: number): void {
    this.#queuePeak = Math.max(this.#queuePeak, count)
  }
  // 新世代整窗重來，避免把兩種編碼或解析度混成一個樣本。
  reset(): void {
    this.#submitted.clear()
    this.restart()
  }
  // 滿一秒才交出樣本；延遲呼叫時依實際經過時間換算。
  take(): MeterSample | null {
    const elapsed = this.now() - this.#startedAt
    if (elapsed < 1000) return null
    const sample = {
      mbps: Math.round((this.#bytes * 8) / elapsed / 10) / 100,
      decodeMs: this.#decodeCount
        ? Math.round((this.#decodeTotal * 10) / this.#decodeCount) / 10
        : null,
      dropped: this.#dropped,
      queuePeak: this.#queuePeak,
    }
    this.restart()
    return sample
  }
  // 開始下一窗但保留未完成配對，跨窗輸出仍計入輸出當窗。
  private restart(): void {
    this.#startedAt = this.now()
    this.#bytes = 0
    this.#decodeTotal = 0
    this.#decodeCount = 0
    this.#dropped = 0
    this.#queuePeak = 0
  }
}
