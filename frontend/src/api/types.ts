export interface SessionUser {
  id: string
  username: string
  role: 'admin' | 'operator' | 'viewer'
  totp_enabled: boolean
  mfa_enrollment_required: boolean
  password_change_required: boolean
}
export interface SessionGrant {
  access_token: string
  csrf_token: string
  expires_in: number
  user: SessionUser
  recovery_codes?: string[] | null
}
export interface Enrollment {
  secret: string
  otpauth_uri: string
}
// 匿名登入設定：只含登入元件需要的公開值，秘密與預期主機不會出現在前端。
export type LoginConfig =
  | { enabled: false }
  | { enabled: true; siteKey: string; theme: 'auto' | 'light' | 'dark'; action: 'login' }
export type AuthPhase = 'unknown' | 'anonymous' | 'mfa' | 'authenticated'
export interface AuthState {
  phase: AuthPhase
  user: SessionUser | null
  // 被後端因閒置登出時為 idle，供登入頁說明；只是固定字面值，不跨分頁傳遞，下次登入即清除。
  ended?: 'idle'
}
