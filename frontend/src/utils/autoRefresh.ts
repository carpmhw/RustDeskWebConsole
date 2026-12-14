// 可選的定期更新：預設關閉，只在前一次完成後才排下一次，不會重疊；暫停條件成立時只延後，不送請求。
// 不自行判斷錯誤種類，失敗處理（停止或標記過期）由呼叫端在 run 內決定。
export class AutoRefresh {
  private timer: ReturnType<typeof setTimeout> | null = null
  private enabled = false
  private running = false
  private disposed = false
  // run 不得擲錯；canRun 回傳 false 代表目前應暫停（隱藏、刷新中或確認中）。
  constructor(
    private readonly run: () => Promise<void>,
    private readonly canRun: () => boolean,
    private readonly interval = 30_000,
  ) {}
  get active(): boolean {
    return this.enabled
  }
  // 開啟時從現在起算一個間隔，不立即送出，避免切換開關造成突發請求。
  setEnabled(value: boolean): void {
    this.enabled = value && !this.disposed
    this.cancel()
    if (this.enabled) this.schedule()
  }
  // 到點時若應暫停就再等一個間隔；執行中不再排程，完成後才排下一次。
  private schedule(): void {
    this.cancel()
    if (!this.enabled || this.disposed) return
    this.timer = setTimeout(() => void this.fire(), this.interval)
  }
  private async fire(): Promise<void> {
    this.timer = null
    if (!this.enabled || this.disposed || this.running) return
    if (!this.canRun()) {
      this.schedule()
      return
    }
    this.running = true
    try {
      await this.run()
    } finally {
      this.running = false
      this.schedule()
    }
  }
  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }
  // 離頁後永久停止，晚到的完成也不再排程。
  dispose(): void {
    this.disposed = true
    this.enabled = false
    this.cancel()
  }
}
