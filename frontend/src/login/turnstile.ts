import { HttpError } from '../api/client'

export const TURNSTILE_SCRIPT =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
const LOAD_TIMEOUT_MS = 15000

export interface TurnstileRenderOptions {
  sitekey: string
  theme: 'auto' | 'light' | 'dark'
  action: 'login'
  language: string
  'response-field': false
  callback: (token: string) => void
  'expired-callback': () => void
  'timeout-callback': () => void
  'error-callback': () => boolean
}
export interface TurnstileApi {
  render(element: HTMLElement, options: TurnstileRenderOptions): string | undefined
  reset(id: string): void
  remove(id: string): void
}
export interface ScriptLike {
  src: string
  onload: (() => void) | null
  onerror: (() => void) | null
  remove(): void
}
export interface LoaderEnv {
  api(): TurnstileApi | undefined
  createScript(): ScriptLike
  append(script: ScriptLike): void
  setTimeout(callback: () => void, ms: number): number
  clearTimeout(id: number): void
}
export type WidgetState =
  'loading' | 'ready' | 'verified' | 'consumed' | 'expired' | 'error' | 'unavailable'

// 瀏覽器實作：只在登入文件被呼叫，主控台文件永遠不會建立此 script。
function browserEnv(): LoaderEnv {
  const host = window as unknown as { turnstile?: TurnstileApi }
  return {
    api: () => host.turnstile,
    createScript: () => document.createElement('script') as unknown as ScriptLike,
    append: (script) => document.head.append(script as unknown as HTMLScriptElement),
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  }
}

let pending: Promise<TurnstileApi> | null = null

// 同一文件共用一個載入 Promise；封鎖、逾時或缺 API 時移除 script 並清除 Promise，讓使用者可重試。
export function loadTurnstile(env: LoaderEnv = browserEnv()): Promise<TurnstileApi> {
  const ready = env.api()
  if (ready) return Promise.resolve(ready)
  pending ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = env.createScript()
    const fail = () => {
      env.clearTimeout(timer)
      script.onload = null
      script.onerror = null
      script.remove()
      reject(new HttpError('turnstile_unavailable', 0))
    }
    const timer = env.setTimeout(fail, LOAD_TIMEOUT_MS)
    script.onload = () => {
      env.clearTimeout(timer)
      const api = env.api()
      if (api) resolve(api)
      else fail()
    }
    script.onerror = fail
    script.src = TURNSTILE_SCRIPT
    env.append(script)
  }).catch((error: unknown) => {
    pending = null
    throw error
  })
  return pending
}

// 僅供測試在案例間清除共用載入狀態。
export function resetTurnstileLoader(): void {
  pending = null
}

// 封裝單一 Managed Widget：token 只存在私有欄位、取出即清除；
// 每次 mount 有獨立世代，卸載或重新掛載後舊載入與舊回呼一律失效。
export class TurnstileController {
  #api: TurnstileApi | undefined
  #id: string | undefined
  #element: HTMLElement | undefined
  #token: string | undefined
  #generation = 0
  #state: WidgetState = 'loading'
  // 載入函式可注入，便於以模擬 API 測試；正式環境使用共用腳本載入。
  constructor(
    private readonly options: {
      siteKey: string
      theme: 'auto' | 'light' | 'dark'
      language: string
    },
    private readonly onState: (state: WidgetState) => void,
    private readonly load: () => Promise<TurnstileApi> = () => loadTurnstile(),
  ) {}

  get verified(): boolean {
    return this.#state === 'verified' && this.#token !== undefined
  }

  // 載入腳本後明確 render；載入失敗只進入可重試狀態，不自行放行。
  async mount(element: HTMLElement): Promise<void> {
    const generation = ++this.#generation
    this.#element = element
    this.#token = undefined
    this.#set('loading')
    let api: TurnstileApi
    try {
      api = await this.load()
    } catch {
      if (generation === this.#generation) this.#set('unavailable')
      return
    }
    if (generation !== this.#generation) return
    this.#api = api
    const current = () => generation === this.#generation
    this.#set('ready')
    try {
      this.#id = api.render(element, {
        sitekey: this.options.siteKey,
        theme: this.options.theme,
        action: 'login',
        language: this.options.language,
        'response-field': false,
        callback: (token) => {
          if (!current()) return
          this.#token = token
          this.#set('verified')
        },
        'expired-callback': () => {
          if (current()) this.#drop('expired')
        },
        'timeout-callback': () => {
          if (current()) this.#drop('expired')
        },
        // 回傳 true 表示已自行處理，避免第三方腳本另外拋出未處理錯誤。
        'error-callback': () => {
          if (current()) this.#drop('error')
          return true
        },
      })
    } catch {
      if (current()) this.#set('error')
    }
  }

  // 取出即消耗，保證同一 token 最多送出一次。
  take(): string | undefined {
    const token = this.verified ? this.#token : undefined
    this.#token = undefined
    if (token !== undefined) this.#set('consumed')
    return token
  }

  // 要求重新驗證：清除 token 並重設元件，下次送出必須取得新 token。
  reset(): void {
    this.#token = undefined
    if (this.#api && this.#id !== undefined) this.#api.reset(this.#id)
    this.#set('ready')
  }

  // 使用者主動重試：腳本未載入就重新載入，其他狀態重設元件。
  async retry(): Promise<void> {
    if (this.#state === 'unavailable' && this.#element) await this.mount(this.#element)
    else this.reset()
  }

  // 離開帳密階段或卸載：作廢世代、清除 token 並移除元件。
  dispose(): void {
    this.#generation++
    this.#token = undefined
    const api = this.#api
    const id = this.#id
    this.#api = undefined
    this.#id = undefined
    this.#element = undefined
    if (api && id !== undefined) api.remove(id)
  }

  // 狀態變更後通知畫面；token 本身不會透過通知外流。
  #set(state: WidgetState): void {
    this.#state = state
    this.onState(state)
  }

  // 清除 token 並切換到不可送出的狀態。
  #drop(state: 'expired' | 'error'): void {
    this.#token = undefined
    this.#set(state)
  }
}
