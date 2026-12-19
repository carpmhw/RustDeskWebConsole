import { HttpError } from '../api/client'

// 與驗證元件分開的模組：主控台文件會靜態載入 Login，但不應因此打包 Turnstile 載入程式。
// 帳密送出：啟用時先取出並消耗 token，沒有 token 就不送出；
// 失敗且仍停在帳密階段時重設元件，絕不自動重送密碼。
export async function attemptWithVerification(
  widget: { take(): string | undefined; reset(): void } | null,
  send: (token?: string) => Promise<void>,
  stillCredentials: () => boolean,
): Promise<void> {
  const token = widget ? widget.take() : undefined
  if (widget && token === undefined) throw new HttpError('turnstile_required', 0)
  try {
    await send(token)
  } finally {
    if (widget && stillCredentials()) widget.reset()
  }
}
