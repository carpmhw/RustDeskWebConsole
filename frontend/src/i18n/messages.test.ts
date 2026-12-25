import { expect, it } from 'vitest'
import { messages } from './messages'
import { readLocale } from './index'
import { formatTimestamp } from '../utils/dateTime'
import { FAILURE_CODES } from '../rdweb/types'

// 匿名外觀入口與收合導覽必須在兩語系可辨識，不能留下未翻譯的key。
it('provides appearance and navigation controls in both locales', () => {
  expect(messages['zh-TW']).toMatchObject({ appearance: '外觀與語言', navigation: '導覽' })
  expect(messages.en).toMatchObject({
    appearance: 'Appearance and language',
    navigation: 'Navigation',
  })
})

// 工作入口須有一致的兩語系區段名稱，不能把未翻譯key當總覽標題。
it('provides workspace navigation labels in both locales', () => {
  expect(messages['zh-TW']).toMatchObject({ workspace: '工作區' })
  expect(messages.en).toMatchObject({ workspace: 'Workspace' })
})

// 專注模式必須同時提供可辨識的退出文案，不混用全螢幕或連線成功。
it('provides console focus entry and exit labels in both locales', () => {
  expect(messages['zh-TW'].consoleUI).toMatchObject({
    focusMode: '專注模式',
    exitFocusMode: '離開專注',
    displayControls: '顯示',
    textControls: '文字交換',
    connectionControls: '連線操作',
  })
  expect(messages.en.consoleUI).toMatchObject({
    focusMode: 'Focus mode',
    exitFocusMode: 'Exit focus mode',
    displayControls: 'Display',
    textControls: 'Text exchange',
    connectionControls: 'Connection',
  })
})

// 已取得文字的fallback只重試本機寫入，不能誤稱再次接收或變更既有操作名稱。
it('keeps fallback copy labels distinct from receiving labels in both locales', () => {
  expect(messages['zh-TW'].consoleUI).toMatchObject({
    clipboardCopy: '接收遠端複製',
    clipboardFallbackCopy: '複製遠端文字',
  })
  expect(messages.en.consoleUI).toMatchObject({
    clipboardCopy: 'Receive remote copy',
    clipboardFallbackCopy: 'Copy remote text',
  })
})

// 兩種語言提供相同訊息鍵，避免切換後出現未翻譯的資安錯誤碼。
it('has matching message keys and safe locale preferences', () => {
  expect(Object.keys(messages.en).sort()).toEqual(Object.keys(messages['zh-TW']).sort())
  expect(Object.keys(messages.en.errors).sort()).toEqual(
    Object.keys(messages['zh-TW'].errors).sort(),
  )
  expect(readLocale({ getItem: () => 'en' })).toBe('en')
  expect(readLocale({ getItem: () => 'invalid' })).toBe('zh-TW')
  expect(
    readLocale({
      getItem: () => {
        throw new Error('blocked')
      },
    }),
  ).toBe('zh-TW')
  expect(formatTimestamp('2026-10-07T16:00:00Z', 'Asia/Taipei', 'en')).toContain('00:00:00')
})

// Windows控速中佇列滿的拒收提示必須兩語系都有，不能顯示未翻譯key。
it('provides the paced text busy hint in both locales', () => {
  expect(messages['zh-TW'].consoleUI.operations.input_text_busy).toBe('文字傳送中，請稍候再輸入。')
  expect(messages.en.consoleUI.operations.input_text_busy).toBe(
    'Text is still being typed. Please wait.',
  )
})

// 每個固定失敗碼在兩語系都必須有主控台訊息，權限撤銷須明確告知連線已被中斷。
it('translates every console failure code including access revocation', () => {
  for (const locale of [messages['zh-TW'], messages.en])
    expect(Object.keys(locale.consoleUI.errors).sort()).toEqual([...FAILURE_CODES].sort())
  expect(messages['zh-TW'].consoleUI.errors.access_revoked).toBe('存取權限已變更，連線已中斷')
  expect(messages.en.consoleUI.errors.access_revoked).toBe(
    'Access changed; the connection was closed',
  )
})

// 登入驗證的狀態、重試與錯誤提示在兩語系都要齊全，含規格指定的重試文案。
it('provides login verification messages in both locales', () => {
  expect(Object.keys(messages.en.turnstile).sort()).toEqual(
    Object.keys(messages['zh-TW'].turnstile).sort(),
  )
  expect(messages['zh-TW'].errors).toMatchObject({
    turnstile_invalid: '請重新完成安全驗證。',
    turnstile_unavailable: '驗證服務暫時無法使用，請稍後重試。',
  })
  for (const locale of [messages['zh-TW'], messages.en]) {
    for (const key of [
      'turnstile_invalid',
      'turnstile_unavailable',
      'turnstile_required',
      'login_config_unavailable',
      'login_document_unavailable',
    ])
      expect(locale.errors).toHaveProperty(key)
    for (const key of [
      'loading',
      'ready',
      'verified',
      'consumed',
      'expired',
      'error',
      'unavailable',
      'retry',
    ])
      expect(locale.turnstile).toHaveProperty(key)
  }
})

// 連線資訊必須兩語系齊全，畫質標明是本機選擇，不可當成受控端承諾。
it('provides session information labels in both locales', () => {
  const zh = messages['zh-TW'].consoleUI.info
  const en = messages.en.consoleUI.info
  expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  expect(zh).toMatchObject({ firstFrame: '首幀耗時', quality: '畫質（本機選擇）' })
  expect(en).toMatchObject({ firstFrame: 'Time to first frame', quality: 'Quality (your setting)' })
})

// 每個階段與建議在兩語系都要有文案；終態標題不得把所有失敗都說成驗證失敗。
it('provides connection diagnosis guidance in both locales', () => {
  const zh = messages['zh-TW'].consoleUI.diagnostics
  const en = messages.en.consoleUI.diagnostics
  expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  for (const locale of [zh, en]) {
    expect(Object.keys(locale.stages).sort()).toEqual(
      [
        'authorizing',
        'awaiting_video',
        'channel',
        'identity',
        'login',
        'streaming',
        'unknown',
      ].sort(),
    )
    expect(Object.keys(locale.advice).sort()).toEqual(
      [
        'administrator',
        'authorizing',
        'browser',
        'channel',
        'credentials',
        'desktop',
        'general',
        'https',
        'login',
        'network',
        'reconnect',
        'resources',
        'verification',
        'wait',
      ].sort(),
    )
  }
  expect(messages['zh-TW'].consoleUI.phases.failed).toBe('連線失敗')
  expect(messages.en.consoleUI.phases.failed).toBe('Connection failed')
})
