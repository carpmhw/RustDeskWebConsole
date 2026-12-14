// 總覽快速搜尋交給目標頁的一次性記憶體條件：不寫入網址、歷史或儲存，讀取後立即清除。
let pending: string | null = null

// 只保留最後一次送出的關鍵字，長度沿用目標搜尋上限。
export function setPendingTargetSearch(value: string): void {
  pending = value.slice(0, 128)
}

// 目標頁進入時取出並清除，重新整理或返回不會再次套用。
export function takePendingTargetSearch(): string | null {
  const value = pending
  pending = null
  return value
}
