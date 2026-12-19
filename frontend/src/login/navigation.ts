import type { InjectionKey } from 'vue'
import { safeNext } from '../router/policy'
import { normalizeBase, runtimeBase } from '../utils/basePath'

type SafeTarget = ReturnType<typeof safeNext>
export type LoginMessage = 'idle' | 'disabledDone'
export interface LoginQuery {
  next?: Exclude<SafeTarget, 'overview'>
  message?: LoginMessage
}

// 由獨立登入文件提供 true；主控台文件不提供，Login 元件據此決定能否顯示驗證元件。
export const LOGIN_DOCUMENT: InjectionKey<boolean> = Symbol('rdweb-login-document')

// 主控台文件在首次導覽就落在 /login 且啟用驗證時標記為誤配，改顯示錯誤而非再次整頁跳轉，避免循環。
export const consoleDocument = { loginMisrouted: false }

const CONSOLE_PATHS: Record<SafeTarget, string> = {
  overview: '',
  security: 'security',
  preferences: 'preferences',
  servers: 'servers',
  targets: 'targets',
  users: 'users',
  audit: 'audit',
  connections: 'connections',
}

// 只接受白名單路由名稱，產生套用一次前綴的主控台網址；任意 URL 或未知值一律回總覽。
export function consoleUrl(target: unknown, base = runtimeBase()): string {
  return `${normalizeBase(base)}/${CONSOLE_PATHS[safeNext(target)]}`
}

// 從路由 query 取出允許跨文件傳遞的非敏感提示，其他欄位全部丟棄。
export function loginQuery(query: Record<string, unknown>): LoginQuery {
  const result: LoginQuery = {}
  const next = safeNext(query.next)
  if (next !== 'overview' && next === query.next) result.next = next
  if (query.message === 'idle' || query.message === 'disabledDone') result.message = query.message
  return result
}

// 登入文件網址只帶安全 next 與固定提示；憑證、票證與驗證 token 絕不經由網址傳遞。
export function loginDocumentUrl(query: Record<string, unknown>, base = runtimeBase()): string {
  const safe = loginQuery(query)
  const params = new URLSearchParams()
  if (safe.next) params.set('next', safe.next)
  if (safe.message) params.set('message', safe.message)
  const search = params.toString()
  return `${normalizeBase(base)}/login${search ? '?' + search : ''}`
}
