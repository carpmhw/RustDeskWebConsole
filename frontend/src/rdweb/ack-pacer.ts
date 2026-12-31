// 各值的量測依據見 adapt-video-ack-to-latency 的設計；intervalMs 對應登入時要求的 30 FPS，兩者須一併調整。
export const ACK_LIMITS = Object.freeze({
  max: 16,
  intervalMs: 33,
  gapMs: 150,
  staleMs: 1500,
  lowLatencyMs: 20,
  congestionMs: 80,
  transitDelayMs: 1000,
})
export type AckBehavior = 'queue' | 'merge' | 'unknown'
// 受控端 1.4.4 起每次等待會清空其餘確認，之前逐一保留；兩者釋放在途名額的方式不同。
// 版本只用於調整流量；無法辨識（含自訂版本）時一律逐張確認，不猜測。
export function ackBehavior(version: string): AckBehavior {
  const match = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?!\d)/.exec(version)
  if (!match) return 'unknown'
  const value = Number(match[1]) * 1e8 + Number(match[2]) * 1e4 + Number(match[3])
  if (value < 100020000) return 'unknown'
  return value >= 100040004 ? 'merge' : 'queue'
}
export class AckPacer {
  #sent: number[] = []
  #window = 1
  #calm = true
  #lowest = Infinity
  #delay = 0
  #reportedAt = -Infinity
  #receivedAt = -Infinity
  #spacing = 0
  #surplus = false
  // 只決定何時可以確認，不碰解碼、呈現與傳送。
  constructor(
    private readonly now: () => number,
    private readonly behavior: AckBehavior,
  ) {}
  // 回報中斷代表壅塞或停擺，不等下一次回報就先視為逐張。
  get window(): number {
    return this.now() - this.#reportedAt > ACK_LIMITS.staleMs ? 1 : this.#window
  }
  // 畫面仍持續到達且名額未滿，才可在收到畫面之前先確認；節奏由呼叫端的計時器維持。
  get early(): boolean {
    const window = this.window
    return window > 1 && !this.paused && this.#sent.length < window
  }
  // 已收到但未確認的畫面能否立即補送；放寬期間由固定節奏負責，僅在畫面停頓後才需要。
  get due(): boolean {
    const single = this.window === 1
    if (this.behavior === 'queue') return (single || this.paused) && !this.#sent.length
    // 收回後在途仍有多張，若每到一張就補一個確認，積壓會持續循環；須等它們清空才恢復逐張。
    if (single) return !this.#surplus || this.cleared
    return this.paused && this.now() - (this.#sent.at(-1) ?? -Infinity) > this.transit
  }
  private get paused(): boolean {
    return this.now() - this.#receivedAt > ACK_LIMITS.gapMs
  }
  // 慢速鏈路上相鄰畫面本就相隔較久，停頓須明顯長於該間隔才算清空；上限避免靜止畫面後久等。
  private get cleared(): boolean {
    const gap = Math.min(ACK_LIMITS.transitDelayMs, Math.max(ACK_LIMITS.gapMs, this.#spacing * 2))
    return this.now() - this.#receivedAt > gap
  }
  // 超過此時間仍未對應到畫面的確認視為已被合併；延遲設上限，避免異常回報使名額永不釋放。
  private get transit(): number {
    return Math.min(this.#delay, ACK_LIMITS.transitDelayMs) * 2 + 100
  }
  // 受控端每秒回報往返加排隊時間；0 代表尚未量到。首次壅塞前倍增，之後逐一放寬以免反覆震盪。
  report(delay: number): void {
    if (!delay) return
    const current = this.window
    if (current < this.#window) this.#calm = false
    this.#delay = delay
    this.#lowest = Math.min(this.#lowest, delay)
    this.#reportedAt = this.now()
    if (this.behavior === 'unknown' || this.#lowest < ACK_LIMITS.lowLatencyMs) {
      this.#window = 1
    } else if (delay - this.#lowest > ACK_LIMITS.congestionMs) {
      this.#window = Math.max(1, current >> 1)
      this.#calm = false
    } else {
      // 乘以 2 是因部分確認仍會被合併，實測 100 ms 需 8、200 ms 需 16。
      const target = Math.ceil((this.#lowest * 2) / ACK_LIMITS.intervalMs) + 2
      this.#window = Math.min(ACK_LIMITS.max, target, this.#calm ? current * 2 : current + 1)
    }
  }
  // 每張畫面至少消耗一個確認；逐一保留的受控端不得以逾時釋放，否則實際累積會超過上限。
  received(): void {
    const now = this.now()
    this.#spacing = now - this.#receivedAt
    this.#receivedAt = now
    this.#sent.shift()
    if (this.behavior === 'queue') return
    while (this.#sent.length && now - this.#sent[0]! > this.transit) this.#sent.shift()
  }
  // 每送出一個確認就登記，包含逐張確認；放寬期間送出者可能使在途超過一張。
  sent(): void {
    this.#surplus = this.window > 1
    this.#sent.push(this.now())
  }
}
