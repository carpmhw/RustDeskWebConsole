import { expect, it } from 'vitest'
import { consoleUrl, loginDocumentUrl, loginQuery } from './navigation'

// 主控台網址只由白名單路由名稱產生，前綴只套用一次；外部或未知目的地一律回總覽。
it('builds console URLs from whitelisted route names only', () => {
  expect(consoleUrl('overview', '/')).toBe('/')
  expect(consoleUrl('overview', '/rdweb')).toBe('/rdweb/')
  expect(consoleUrl('security', '/rdweb')).toBe('/rdweb/security')
  expect(consoleUrl('connections', '/a/b')).toBe('/a/b/connections')
  for (const hostile of ['https://evil.example', '//evil.example', '/rdweb/../x', 'password', 42]) {
    expect(consoleUrl(hostile, '/rdweb')).toBe('/rdweb/')
  }
})

// 登入文件網址只帶安全的 next 與固定提示，不帶任何憑證或任意字串。
it('builds the login document URL with safe hints only', () => {
  expect(loginDocumentUrl({}, '/')).toBe('/login')
  expect(loginDocumentUrl({ next: 'targets', message: 'idle' }, '/rdweb')).toBe(
    '/rdweb/login?next=targets&message=idle',
  )
  expect(loginDocumentUrl({ next: 'overview', message: 'disabledDone' }, '/')).toBe(
    '/login?message=disabledDone',
  )
  expect(loginDocumentUrl({ next: 'https://evil.example', message: '<script>' }, '/rdweb')).toBe(
    '/rdweb/login',
  )
})

// 從路由 query 取出允許的提示；陣列或未知值丟棄。
it('normalizes login query values', () => {
  expect(loginQuery({ next: 'users', message: 'idle', mfa_token: 'x' })).toEqual({
    next: 'users',
    message: 'idle',
  })
  expect(loginQuery({ next: ['users'], message: 'other' })).toEqual({})
})
