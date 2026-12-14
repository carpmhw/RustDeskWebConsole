import { expect, it } from 'vitest'
import { readShowRecent, saveShowRecent } from './workspacePreferences'

// 預設顯示；只有明確保存的 0 會隱藏，偏好值不含任何目標資料。
it('defaults to showing recent connections and stores only a flag', () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  }
  expect(readShowRecent(storage)).toBe(true)
  saveShowRecent(storage, false)
  expect(readShowRecent(storage)).toBe(false)
  expect([...values.entries()]).toEqual([['rdweb.showRecent', '0']])
  saveShowRecent(storage, true)
  expect(readShowRecent(storage)).toBe(true)
})

// 儲存被封鎖時讀取回到預設、保存不擲錯。
it('falls back when storage is blocked', () => {
  const blocked = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('blocked')
    },
  }
  expect(readShowRecent(blocked)).toBe(true)
  expect(() => saveShowRecent(blocked, false)).not.toThrow()
})
