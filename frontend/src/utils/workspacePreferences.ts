// 「總覽顯示最近連線」只是此瀏覽器的顯示偏好，不含任何目標資料；隱藏不會清除或停止帳號紀錄。
const KEY = 'rdweb.showRecent'

// 儲存被封鎖或值不認得時回到預設顯示。
export function readShowRecent(storage: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

// 儲存失敗只影響下次載入，當次頁面照常切換。
export function saveShowRecent(storage: Pick<Storage, 'setItem'>, value: boolean): void {
  try {
    storage.setItem(KEY, value ? '1' : '0')
  } catch {
    /* 不因儲存封鎖而中斷。 */
  }
}
