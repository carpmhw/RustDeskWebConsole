import { beforeEach, expect, it, vi } from 'vitest'
import { HttpError } from '../api/client'
import {
  TURNSTILE_SCRIPT,
  TurnstileController,
  loadTurnstile,
  resetTurnstileLoader,
  type LoaderEnv,
  type ScriptLike,
  type TurnstileApi,
  type TurnstileRenderOptions,
  type WidgetState,
} from './turnstile'
import { attemptWithVerification } from './attempt'

// 建立可控的腳本載入環境，記錄插入的 script 與計時器。
function fakeEnv(api?: TurnstileApi) {
  const scripts: ScriptLike[] = []
  const timers: (() => void)[] = []
  let loaded: TurnstileApi | undefined
  const env: LoaderEnv = {
    api: () => loaded,
    createScript: () => {
      const script: ScriptLike = { src: '', onload: null, onerror: null, remove: vi.fn() }
      return script
    },
    append: (script) => scripts.push(script),
    setTimeout: (callback) => timers.push(callback) - 1,
    clearTimeout: (id) => {
      timers[id] = () => {}
    },
  }
  return {
    env,
    scripts,
    timers,
    // 模擬腳本成功載入並提供全域 API。
    succeed(index = 0) {
      loaded = api
      scripts[index]?.onload?.()
    },
  }
}

// 建立記錄 render 參數與回呼的假 Turnstile API。
function fakeApi() {
  const renders: TurnstileRenderOptions[] = []
  const api: TurnstileApi = {
    render: vi.fn((_element: HTMLElement, options: TurnstileRenderOptions) => {
      renders.push(options)
      return 'widget-' + renders.length
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  }
  return { api, renders }
}

beforeEach(() => resetTurnstileLoader())

// 並行載入只插入一次明確 render 模式的官方腳本。
it('loads the explicit-render script once for concurrent callers', async () => {
  const { api } = fakeApi()
  const harness = fakeEnv(api)
  const first = loadTurnstile(harness.env)
  const second = loadTurnstile(harness.env)
  expect(harness.scripts).toHaveLength(1)
  expect(harness.scripts[0]?.src).toBe(
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
  )
  expect(TURNSTILE_SCRIPT).toBe(harness.scripts[0]?.src)
  harness.succeed()
  await expect(first).resolves.toBe(api)
  await expect(second).resolves.toBe(api)
  await expect(loadTurnstile(harness.env)).resolves.toBe(api)
  expect(harness.scripts).toHaveLength(1)
})

// 腳本遭封鎖或逾時會清除失敗的 Promise 與 script，下次可重新載入。
it('allows retry after a blocked or stalled script', async () => {
  const { api } = fakeApi()
  const harness = fakeEnv(api)
  const blocked = loadTurnstile(harness.env)
  harness.scripts[0]?.onerror?.()
  await expect(blocked).rejects.toThrow('turnstile_unavailable')
  expect(harness.scripts[0]?.remove).toHaveBeenCalled()
  const stalled = loadTurnstile(harness.env)
  expect(harness.scripts).toHaveLength(2)
  harness.timers[1]?.()
  await expect(stalled).rejects.toThrow('turnstile_unavailable')
  const retried = loadTurnstile(harness.env)
  expect(harness.scripts).toHaveLength(3)
  harness.succeed(2)
  await expect(retried).resolves.toBe(api)
})

// 腳本載入但沒有提供 API 時視為不可用。
it('rejects when the script loads without an API', async () => {
  const harness = fakeEnv(undefined)
  const pending = loadTurnstile(harness.env)
  harness.succeed()
  await expect(pending).rejects.toThrow('turnstile_unavailable')
})

// 以明確參數 render：site key、主題、固定動作、語系，並關閉自動隱藏表單欄位。
it('renders with explicit parameters and tracks a private token', async () => {
  const { api, renders } = fakeApi()
  const states: WidgetState[] = []
  const controller = new TurnstileController(
    { siteKey: 'public-site-key', theme: 'dark', language: 'zh-tw' },
    (state) => states.push(state),
    async () => api,
  )
  await controller.mount({} as HTMLElement)
  expect(renders[0]).toMatchObject({
    sitekey: 'public-site-key',
    theme: 'dark',
    action: 'login',
    language: 'zh-tw',
    'response-field': false,
  })
  expect(controller.verified).toBe(false)
  expect(controller.take()).toBeUndefined()
  renders[0]?.callback('public-token-a')
  expect(controller.verified).toBe(true)
  expect(controller.take()).toBe('public-token-a')
  expect(controller.take()).toBeUndefined()
  expect(controller.verified).toBe(false)
  expect(states).toEqual(['loading', 'ready', 'verified', 'consumed'])
})

// 過期、元件錯誤與互動逾時都清除 token 並禁止送出。
it.each([
  ['expired-callback', 'expired'],
  ['timeout-callback', 'expired'],
  ['error-callback', 'error'],
] as const)('clears the token on %s', async (callback, state) => {
  const { api, renders } = fakeApi()
  const states: WidgetState[] = []
  const controller = new TurnstileController(
    { siteKey: 'k', theme: 'auto', language: 'en' },
    (value) => states.push(value),
    async () => api,
  )
  await controller.mount({} as HTMLElement)
  renders[0]?.callback('public-token')
  renders[0]?.[callback]()
  expect(controller.verified).toBe(false)
  expect(controller.take()).toBeUndefined()
  expect(states.at(-1)).toBe(state)
})

// reset 要求新的驗證；retry 在腳本失敗後重新載入。
it('resets for a new token and retries a failed script load', async () => {
  const { api, renders } = fakeApi()
  let fail = true
  const states: WidgetState[] = []
  const controller = new TurnstileController(
    { siteKey: 'k', theme: 'auto', language: 'en' },
    (value) => states.push(value),
    async () => {
      if (fail) throw new Error('turnstile_unavailable')
      return api
    },
  )
  await controller.mount({} as HTMLElement)
  expect(states.at(-1)).toBe('unavailable')
  fail = false
  await controller.retry()
  expect(api.render).toHaveBeenCalledTimes(1)
  renders[0]?.callback('public-token')
  controller.reset()
  expect(api.reset).toHaveBeenCalledWith('widget-1')
  expect(controller.take()).toBeUndefined()
  expect(states.at(-1)).toBe('ready')
  await controller.retry()
  expect(api.reset).toHaveBeenCalledTimes(2)
})

// 卸載後移除元件，晚到的載入或回呼都不能恢復 token 或狀態。
it('ignores late loads and callbacks after disposal', async () => {
  const { api, renders } = fakeApi()
  const states: WidgetState[] = []
  let finish!: (value: TurnstileApi) => void
  const controller = new TurnstileController(
    { siteKey: 'k', theme: 'auto', language: 'en' },
    (value) => states.push(value),
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const mounting = controller.mount({} as HTMLElement)
  controller.dispose()
  finish(api)
  await mounting
  expect(api.render).not.toHaveBeenCalled()

  const second = new TurnstileController(
    { siteKey: 'k', theme: 'auto', language: 'en' },
    (value) => states.push(value),
    async () => api,
  )
  await second.mount({} as HTMLElement)
  second.dispose()
  expect(api.remove).toHaveBeenCalledWith('widget-1')
  const before = states.length
  renders[0]?.callback('public-late-token')
  expect(second.take()).toBeUndefined()
  expect(states.length).toBe(before)
})

// 送出流程：token 取出即消耗、只送一次；失敗仍在帳密頁就重設，進入下一階段則不重設；沒有 token 不送出。
it('consumes the token once and resets after a failed attempt', async () => {
  let token: string | undefined = 'public-token'
  const widget = {
    take: vi.fn(() => {
      const value = token
      token = undefined
      return value
    }),
    reset: vi.fn(),
  }
  const send = vi.fn(async (value?: string): Promise<void> => {
    expect(value).toBe('public-token')
    throw new HttpError('invalid_credentials', 401)
  })
  await expect(attemptWithVerification(widget, send, () => true)).rejects.toThrow(
    'invalid_credentials',
  )
  expect(widget.reset).toHaveBeenCalledTimes(1)
  await expect(attemptWithVerification(widget, send, () => true)).rejects.toThrow(
    'turnstile_required',
  )
  expect(send).toHaveBeenCalledTimes(1)
  for (const failure of [
    new HttpError('turnstile_invalid', 400),
    new HttpError('rate_limited', 429),
    new HttpError('turnstile_unavailable', 503),
    new HttpError('network_error', 0),
  ]) {
    token = 'public-token'
    send.mockRejectedValueOnce(failure)
    await expect(attemptWithVerification(widget, send, () => true)).rejects.toBe(failure)
  }
  expect(send).toHaveBeenCalledTimes(5)
  expect(widget.reset).toHaveBeenCalledTimes(5)
  token = 'public-token'
  send.mockImplementationOnce(async () => {})
  await attemptWithVerification(widget, send, () => false)
  expect(widget.reset).toHaveBeenCalledTimes(5)
})

// 停用時不需要 token，維持舊送出方式。
it('sends without a token when verification is disabled', async () => {
  const send = vi.fn<(token?: string) => Promise<void>>(async () => {})
  await attemptWithVerification(null, send, () => true)
  expect(send).toHaveBeenCalledWith(undefined)
})
