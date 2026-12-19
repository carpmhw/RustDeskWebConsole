import { expect, it, vi } from 'vitest'
import { HttpClient, HttpError } from './client'
import { AuthSession } from './session'

const user = {
  id: '00000000-0000-0000-0000-000000000001',
  username: 'public-test-user',
  role: 'admin',
  totp_enabled: false,
  mfa_enrollment_required: false,
  password_change_required: false,
}
const grant = {
  access_token: 'public.access.token',
  csrf_token: 'a'.repeat(43),
  expires_in: 900,
  user,
}

// 同時恢復只可一組 csrf／refresh，公開狀態不含 access 或 csrf。
it('restores once and exposes no credentials in state', async () => {
  const client = new HttpClient()
  vi.spyOn(client, 'send').mockImplementation(async (path) =>
    path.endsWith('/csrf') ? { csrf_token: 'a'.repeat(43) } : grant,
  )
  const session = new AuthSession(client)
  await Promise.all([session.restore(), session.restore(), session.restore()])
  expect(session.state.phase).toBe('authenticated')
  expect(client.send).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(session.state).includes('access_token')).toBe(false)
  expect(JSON.stringify(session.state).includes('csrf_token')).toBe(false)
})

// 已登出後的舊restore不能把登入重新寫回RAM。
it('ignores stale restoration after logout', async () => {
  const client = new HttpClient()
  let finish!: (value: unknown) => void
  const delayed = new Promise((resolve) => {
    finish = resolve
  })
  vi.spyOn(client, 'send').mockImplementation(async (path) =>
    path.endsWith('/csrf')
      ? { csrf_token: 'a'.repeat(43) }
      : path.endsWith('/refresh')
        ? delayed
        : undefined,
  )
  const session = new AuthSession(client)
  const restoring = session.restore()
  await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(2))
  await session.logout()
  finish(grant)
  await restoring
  expect(session.state.phase).toBe('anonymous')
})

// MFA新票證只在私有RAM替換，錯誤code不進行refresh。
it('uses the replacement MFA challenge without exposing it', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send')
  spy.mockResolvedValueOnce({ mfa_required: true, mfa_token: 'a'.repeat(43) })
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockRejectedValueOnce(new HttpError('invalid_mfa', 401, 'b'.repeat(43)))
  await expect(session.verifyMfa('123456')).rejects.toThrow('invalid_mfa')
  spy.mockResolvedValueOnce(grant)
  await session.verifyMfa('654321')
  const body = spy.mock.calls[2]?.[2] as { mfa_token: string }
  expect(body.mfa_token === 'b'.repeat(43)).toBe(true)
  expect(session.state.phase).toBe('authenticated')
  expect(spy.mock.calls.some(([path]) => path.endsWith('/refresh'))).toBe(false)
})

// 二次驗證錯誤不能自動重試，也不能誤認成access過期。
it('does not refresh sensitive credential failures', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send').mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockRejectedValueOnce(new HttpError('invalid_credentials', 401))
  await expect(session.enroll('incorrect-fixture-password')).rejects.toThrow('invalid_credentials')
  expect(spy).toHaveBeenCalledTimes(2)
  expect(session.state.phase).toBe('authenticated')
})

// 遠端撤銷失敗仍清RAM，並禁止自動restore誤報登出成功。
it('keeps an anonymous state after failed remote logout', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send').mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockRejectedValueOnce(new HttpError('network_error', 0))
  await expect(session.logout()).rejects.toThrow('logout_failed')
  await session.restore()
  expect(session.state.phase).toBe('anonymous')
  expect(spy).toHaveBeenCalledTimes(2)
})

// 登出後抵達的舊authorized回應也不得交給呼叫者，避免跨身分敏感資料回寫。
it('rejects an authorized response arriving after logout', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send').mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  let finish!: (value: unknown) => void
  spy.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const pending = session.request('api/v1/auth/me')
  spy.mockRejectedValueOnce(new HttpError('unauthorized', 401))
  await session.logout()
  finish({ value: 'public-fixture' })
  await expect(pending).rejects.toThrow('cancelled')
})

// restore期間收到其它分頁換session訊號，要在舊promise結束後重新恢復，不能停在unknown。
it('restarts restoration after a cross-tab session change', async () => {
  class Channel {
    static active: Channel
    onmessage: ((event: { data: unknown }) => void | Promise<void>) | null = null
    // 捕捉測試通道，訊息沒有憑證資料。
    constructor() {
      Channel.active = this
    }
    // 此案例只測接收，不把訊息送到真實通道。
    postMessage(): void {}
    // 測試沒有資源需要釋放。
    close(): void {}
  }
  vi.stubGlobal('window', {})
  vi.stubGlobal('BroadcastChannel', Channel)
  let session: AuthSession | undefined
  try {
    const client = new HttpClient('')
    let finish!: (value: unknown) => void
    let refreshes = 0
    const delayed = new Promise((resolve) => {
      finish = resolve
    })
    const spy = vi.spyOn(client, 'send').mockImplementation(async (path) => {
      if (path.endsWith('/csrf')) return { csrf_token: 'a'.repeat(43) }
      return ++refreshes === 1 ? delayed : grant
    })
    session = new AuthSession(client, async (operation) => operation())
    const restoring = session.restore()
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2))
    const changed = Channel.active.onmessage?.({ data: 'changed' })
    finish(grant)
    await restoring
    await changed
    expect(session.state.phase).toBe('authenticated')
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    session?.dispose()
    vi.unstubAllGlobals()
  }
})

// 所有會改cookie的認證操作必須共享協調鎖，避免refresh覆寫較新的登入／MFA cookie。
it('coordinates every cookie-changing authentication operation', async () => {
  let locked = false
  // 注入可觀察鎖，確認沒有重入或漏掉認證cookie寫入。
  const exclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
    expect(locked).toBe(false)
    locked = true
    try {
      return await operation()
    } finally {
      locked = false
    }
  }
  const client = new HttpClient()
  vi.spyOn(client, 'send').mockImplementation(async (path) => {
    expect(locked).toBe(true)
    if (path.endsWith('/login')) return { mfa_required: true, mfa_token: 'a'.repeat(43) }
    if (path.endsWith('/confirm'))
      return {
        ...grant,
        recovery_codes: Array.from({ length: 10 }, (_, index) =>
          index.toString(16).padStart(32, '0'),
        ),
      }
    if (path.endsWith('/disable')) return { reauthentication_required: true }
    return grant
  })
  const session = new AuthSession(client, exclusive)
  await session.login('fixture', 'public-fixture-password')
  await session.verifyMfa('123456')
  await session.confirm('654321')
  await session.disable({ password: 'public-fixture-password' })
  expect(session.state.phase).toBe('anonymous')
})

// 伺服器flags若成為字串不得用truthiness產生完整登入狀態。
it('rejects malformed MFA flags in a session grant', async () => {
  const client = new HttpClient()
  vi.spyOn(client, 'send').mockResolvedValue({
    ...grant,
    user: { ...user, mfa_enrollment_required: 'false' },
  })
  const session = new AuthSession(client)
  await expect(session.login('fixture', 'public-fixture-password')).rejects.toThrow(
    'service_unavailable',
  )
  expect(session.state.phase === 'authenticated').toBe(false)
})

// 失效access最多rotate與重試一次，不能無限重試敏感request。
it('retries an unauthorized request only once', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send')
  spy.mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockRejectedValueOnce(new HttpError('unauthorized', 401))
  spy.mockResolvedValueOnce({ csrf_token: 'a'.repeat(43) })
  spy.mockResolvedValueOnce(grant)
  spy.mockRejectedValueOnce(new HttpError('unauthorized', 401))
  await expect(session.request('api/v1/auth/me')).rejects.toThrow('unauthorized')
  expect(spy).toHaveBeenCalledTimes(5)
})

// 必須改密碼旗標缺漏或非布林時拒絕 grant，避免以 truthy 字串繞過關卡。
it('rejects a missing or malformed password change flag', async () => {
  for (const flag of [undefined, 'false', 0]) {
    const client = new HttpClient()
    vi.spyOn(client, 'send').mockResolvedValue({
      ...grant,
      user: { ...user, password_change_required: flag },
    })
    const session = new AuthSession(client)
    await expect(session.login('fixture', 'public-fixture-password')).rejects.toThrow(
      'service_unavailable',
    )
    expect(session.state.phase === 'authenticated').toBe(false)
  }
})

// 自行變更密碼經 cookie 鎖送出，採用回應的新工作階段，公開狀態仍不含憑證。
it('changes password and adopts the rotated session', async () => {
  const client = new HttpClient()
  const flagged = { ...grant, user: { ...user, password_change_required: true } }
  const rotated = { ...grant, access_token: 'rotated.access.token' }
  const spy = vi
    .spyOn(client, 'send')
    .mockImplementation(async (path) =>
      path.endsWith('/csrf')
        ? { csrf_token: 'a'.repeat(43) }
        : path.endsWith('/password')
          ? rotated
          : flagged,
    )
  const session = new AuthSession(client)
  await session.restore()
  expect(session.state.user?.password_change_required).toBe(true)
  await session.changePassword('public-current-password', 'public-next-password')
  expect(spy).toHaveBeenCalledWith(
    'api/v1/auth/password',
    'POST',
    { current_password: 'public-current-password', new_password: 'public-next-password' },
    'public.access.token',
    undefined,
    undefined,
    'json',
  )
  expect(session.state.user?.password_change_required).toBe(false)
  expect(JSON.stringify(session.state).includes('rotated')).toBe(false)
})

// refresh 因閒置被拒時回到匿名並標示原因 idle（只是公開安全字面值），下次成功登入後清除；一般 401 不標示。
it('marks an idle logout and clears it after the next login', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send')
  spy.mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockRejectedValueOnce(new HttpError('unauthorized', 401))
  spy.mockResolvedValueOnce({ csrf_token: 'a'.repeat(43) })
  spy.mockRejectedValueOnce(new HttpError('session_idle', 401))
  await expect(session.request('api/v1/auth/me')).rejects.toThrow('unauthorized')
  expect(session.state).toEqual({ phase: 'anonymous', user: null, ended: 'idle' })
  spy.mockResolvedValueOnce(grant)
  await session.login('fixture', 'public-fixture-password')
  expect(session.state.ended).toBeUndefined()
  spy.mockResolvedValueOnce({ csrf_token: 'a'.repeat(43) })
  spy.mockRejectedValueOnce(new HttpError('unauthorized', 401))
  await session.restore(true)
  expect(session.state).toEqual({ phase: 'anonymous', user: null })
})

// 背景讀取遇401不得refresh續期，避免無人操作的輪詢延長登入；登入狀態保持原樣由使用者決定。
it('does not refresh a background read after unauthorized', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send').mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockRejectedValueOnce(new HttpError('unauthorized', 401))
  await expect(session.backgroundRequest('api/v1/connections')).rejects.toThrow('unauthorized')
  expect(spy.mock.calls.some(([path]) => path.endsWith('/refresh') || path.endsWith('/csrf'))).toBe(
    false,
  )
  expect(spy).toHaveBeenCalledTimes(2)
  // 背景讀取只用GET與私有access，不帶body或CSRF。
  expect(spy.mock.calls[1]?.slice(0, 5)).toEqual([
    'api/v1/connections',
    'GET',
    undefined,
    'public.access.token',
    undefined,
  ])
})

// 登出後晚到的背景結果被丟棄；未登入時不送出請求。
it('discards a background read that completes after logout', async () => {
  const client = new HttpClient()
  let finish!: (value: unknown) => void
  const delayed = new Promise((resolve) => {
    finish = resolve
  })
  const spy = vi.spyOn(client, 'send').mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy.mockReturnValueOnce(delayed as Promise<never>)
  const reading = session.backgroundRequest('api/v1/connections')
  // 登出的遠端撤銷照常成功，只驗晚到的背景結果。
  spy.mockImplementation(async (path) =>
    path.endsWith('/csrf') ? { csrf_token: 'a'.repeat(43) } : undefined,
  )
  await session.logout()
  finish({ items: [] })
  await expect(reading).rejects.toThrow('cancelled')
  const calls = spy.mock.calls.length
  await expect(session.backgroundRequest('api/v1/connections')).rejects.toThrow('unauthorized')
  expect(spy.mock.calls.length).toBe(calls)
})

// 一般互動請求仍保留401後refresh重試一次，不受背景讀取限制影響。
it('keeps refreshing ordinary requests after unauthorized', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send').mockResolvedValueOnce(grant)
  const session = new AuthSession(client)
  await session.login('fixture', 'public-fixture-password')
  spy
    .mockRejectedValueOnce(new HttpError('unauthorized', 401))
    .mockResolvedValueOnce({ csrf_token: 'a'.repeat(43) })
    .mockResolvedValueOnce(grant)
    .mockResolvedValueOnce({ items: [] })
  await expect(session.request('api/v1/connections')).resolves.toEqual({ items: [] })
  expect(spy.mock.calls.some(([path]) => path.endsWith('/refresh'))).toBe(true)
})

// 登入設定只接受明列的公開欄位；停用、啟用與損壞內容各自判定，不能把讀取失敗當成停用。
it('parses the anonymous login configuration strictly', async () => {
  const client = new HttpClient('/rdweb')
  const spy = vi.spyOn(client, 'send')
  const session = new AuthSession(client)
  spy.mockResolvedValueOnce({ turnstile: { enabled: false } })
  await expect(session.loginConfig()).resolves.toEqual({ enabled: false })
  expect(spy.mock.calls[0]?.slice(0, 2)).toEqual(['api/v1/auth/login-config', 'GET'])
  spy.mockResolvedValueOnce({
    turnstile: {
      enabled: true,
      site_key: '1x00000000000000000000AA',
      theme: 'dark',
      action: 'login',
    },
  })
  await expect(session.loginConfig()).resolves.toEqual({
    enabled: true,
    siteKey: '1x00000000000000000000AA',
    theme: 'dark',
    action: 'login',
  })
  for (const broken of [
    null,
    {},
    { turnstile: { enabled: 'false' } },
    { turnstile: { enabled: true, site_key: '', theme: 'auto', action: 'login' } },
    { turnstile: { enabled: true, site_key: 'k', theme: 'blue', action: 'login' } },
    { turnstile: { enabled: true, site_key: 'k', theme: 'auto', action: 'signup' } },
    { turnstile: { enabled: true, theme: 'auto', action: 'login' } },
  ]) {
    spy.mockResolvedValueOnce(broken)
    await expect(session.loginConfig()).rejects.toThrow('login_config_unavailable')
  }
  spy.mockRejectedValueOnce(new HttpError('network_error', 0))
  await expect(session.loginConfig()).rejects.toThrow('login_config_unavailable')
})

// 設定與登入網址都只套用一次執行期前綴。
it('applies the runtime base exactly once to configuration and login', async () => {
  const calls: string[] = []
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    calls.push(String(url))
    return new Response(JSON.stringify({ turnstile: { enabled: false } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as unknown as typeof fetch
  const session = new AuthSession(new HttpClient('/rdweb', fetcher), (operation) => operation())
  await session.loginConfig()
  await session
    .login('fixture', 'public-fixture-password', undefined, 'public-token')
    .catch(() => {})
  expect(calls).toEqual(['/rdweb/api/v1/auth/login-config', '/rdweb/api/v1/auth/login'])
})

// 驗證 token 只隨當次登入送出；未提供時維持舊 payload，後續 MFA 也不夾帶。
it('sends the verification token only with the current login', async () => {
  const client = new HttpClient()
  const spy = vi.spyOn(client, 'send')
  const session = new AuthSession(client, (operation) => operation())
  spy.mockResolvedValueOnce(grant)
  await session.login('fixture', 'public-fixture-password')
  expect(spy.mock.calls[0]?.[2]).toEqual({
    username: 'fixture',
    password: 'public-fixture-password',
  })
  spy.mockResolvedValueOnce({ mfa_required: true, mfa_token: 'a'.repeat(43) })
  await session.login('fixture', 'public-fixture-password', undefined, 'public-token')
  expect(spy.mock.calls[1]?.[2]).toEqual({
    username: 'fixture',
    password: 'public-fixture-password',
    turnstile_token: 'public-token',
  })
  spy.mockResolvedValueOnce(grant)
  await session.verifyMfa('123456')
  expect(JSON.stringify(spy.mock.calls[2]?.[2])).not.toContain('public-token')
  expect(JSON.stringify(session.state)).not.toContain('public-token')
})

// 取消或已被新操作作廢的登入，晚到的成功回應不得恢復登入狀態。
it('discards a login response that arrives after cancellation', async () => {
  const client = new HttpClient()
  let finish!: (value: unknown) => void
  vi.spyOn(client, 'send').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const session = new AuthSession(client, (operation) => operation())
  const pending = session.login('fixture', 'public-fixture-password', undefined, 'public-token')
  await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(1))
  session.cancelMfa()
  finish(grant)
  await expect(pending).rejects.toThrow('cancelled')
  expect(session.state.phase).toBe('anonymous')
})
