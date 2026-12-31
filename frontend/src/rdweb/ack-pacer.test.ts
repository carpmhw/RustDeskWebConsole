import { expect, it } from 'vitest'
import { ACK_LIMITS, AckPacer, ackBehavior } from './ack-pacer'

// 可控時鐘與每秒一次的延遲回報，對應受控端 TestDelay 的節奏。
function fixture(version = '1.5.0') {
  let now = 0
  const pacer = new AckPacer(() => now, ackBehavior(version))
  return {
    pacer,
    at: (value: number) => {
      now = value
    },
    // 依序送入延遲回報，每筆相隔一秒。
    reports: (...values: number[]) => {
      for (const value of values) {
        now += 1000
        pacer.report(value)
      }
    },
  }
}

// 受控端替身：每張至少間隔 33 ms，送出後等待確認；merge 會清空其餘確認，queue 則逐一保留。
// 單向延遲固定為往返的一半，回傳穩定後的張數與任何時刻的最大在途影格數。
function simulate(
  rtt: number,
  version: string,
  options: { activeMs?: number; quietMs?: number; clumpMs?: number } = {},
) {
  let now = 0
  const pacer = new AckPacer(() => now, ackBehavior(version))
  const merges = ackBehavior(version) === 'merge'
  const toPeer: number[] = []
  const toBrowser: number[] = []
  let credits = 0
  let waiting = false
  let nextFrame = 0
  let nextPoll = 0
  let owed = false
  let frames = 0
  let maxInflight = 0
  let maxCredits = 0
  const cycle = (options.activeMs ?? 1) + (options.quietMs ?? 0)
  for (; now < 30000; now++) {
    if (now % 1000 === 0 && now > 0) pacer.report(rtt)
    while (toPeer.length && toPeer[0]! <= now) {
      toPeer.shift()
      credits++
    }
    maxCredits = Math.max(maxCredits, credits)
    if (waiting && credits) {
      credits = merges ? 0 : credits - 1
      waiting = false
    }
    const active = !options.quietMs || now % cycle < options.activeMs!
    if (!waiting && active && now >= nextFrame) {
      toBrowser.push(now + rtt / 2)
      nextFrame = now + 33
      waiting = true
    }
    maxInflight = Math.max(maxInflight, toBrowser.length)
    while (toBrowser.length && toBrowser[0]! <= now) {
      toBrowser.shift()
      pacer.received()
      owed = true
      if (now >= 20000) frames++
    }
    const early = now >= nextPoll && pacer.early
    if (now >= nextPoll) nextPoll = now + ACK_LIMITS.intervalMs
    if (early || (owed && pacer.due)) {
      pacer.sent()
      owed = false
      // clumpMs 模擬網路抖動：同一時段送出的確認一起到達，受控端可能一次清空。
      const arrival = now + rtt / 2
      const clump = options.clumpMs ?? 1
      toPeer.push(now % 1000 < clump ? arrival - (now % 1000) + clump : arrival)
    }
  }
  return { fps: frames / 10, maxInflight, maxCredits }
}

// 分界依上游原始碼：1.4.4 起合併，之前逐一保留；無法辨識時不得提前確認。
it('classifies how each peer version consumes acknowledgements', () => {
  expect(['1.4.4', '1.4.10', '1.5.0', '1.5.1', '2.0.0'].map(ackBehavior)).toEqual(
    Array(5).fill('merge'),
  )
  expect(['1.2.0', '1.4.2', '1.4.3'].map(ackBehavior)).toEqual(Array(3).fill('queue'))
  expect(['', 'custom', '1.5', '1.1.9'].map(ackBehavior)).toEqual(Array(4).fill('unknown'))
})
// 沒有回報、尚未量到、低延遲或版本不明都維持逐張確認。
it('keeps one-by-one acknowledgement without evidence of latency', () => {
  const none = fixture()
  none.pacer.received()
  expect([none.pacer.window, none.pacer.early, none.pacer.due]).toEqual([1, false, true])
  const low = fixture()
  low.reports(0, 3, 19, 19, 19)
  expect(low.pacer.window).toBe(1)
  const unknown = fixture('custom')
  unknown.reports(100, 100, 100, 100)
  expect(unknown.pacer.window).toBe(1)
})
// 平穩時倍增至目標，極端回報也不超過上限。
it('opens quickly to a bounded target', () => {
  const value = fixture()
  const seen = [100, 100, 100, 100, 100].map((delay) => {
    value.reports(delay)
    return value.pacer.window
  })
  expect(seen).toEqual([2, 4, 8, 9, 9])
  const far = fixture()
  far.reports(200, 200, 200, 200, 200, 200)
  expect(far.pacer.window).toBe(15)
  const extreme = fixture()
  extreme.reports(...Array<number>(8).fill(4294967295))
  expect(extreme.pacer.window).toBe(ACK_LIMITS.max)
})
// 壅塞時減半，之後每次只加一，避免反覆震盪。
it('halves on congestion and then grows one at a time', () => {
  const value = fixture()
  value.reports(100, 100, 100, 100)
  expect(value.pacer.window).toBe(9)
  value.reports(181)
  expect(value.pacer.window).toBe(4)
  value.reports(900, 2000, 2000)
  expect(value.pacer.window).toBe(1)
  value.reports(100)
  expect(value.pacer.window).toBe(2)
  value.reports(100)
  expect(value.pacer.window).toBe(3)
})
// 回報中斷代表壅塞或停擺，立即回到逐張確認。
it('falls back when delay reports stop', () => {
  const value = fixture()
  value.reports(100, 100, 100)
  value.at(3000 + ACK_LIMITS.staleMs)
  value.pacer.received()
  expect(value.pacer.window).toBe(8)
  value.at(3000 + ACK_LIMITS.staleMs + 1)
  expect([value.pacer.window, value.pacer.early]).toEqual([1, false])
})
// 畫面停頓或靜止後不再提前確認。
it('stops early acknowledgements when frames stop arriving', () => {
  const value = fixture()
  value.reports(100, 100, 100)
  expect(value.pacer.early).toBe(false)
  value.pacer.received()
  expect(value.pacer.early).toBe(true)
  value.at(3000 + ACK_LIMITS.gapMs + 1)
  expect(value.pacer.early).toBe(false)
})
// 兩種受控端在高延遲都要流暢，且在途影格有界。
it.each([
  [100, '1.5.0'],
  [200, '1.5.0'],
  [100, '1.4.2'],
  [200, '1.4.2'],
])('sustains at least 25 FPS at %i ms with peer %s', (rtt, version) => {
  const result = simulate(rtt, version)
  expect(result.fps).toBeGreaterThanOrEqual(25)
  expect(result.maxInflight).toBeLessThanOrEqual(ACK_LIMITS.max)
})
// 網路抖動使確認擠在一起而被合併後，名額須釋放，不能讓張數逐漸下降。
it('recovers the window after clumped acknowledgements are merged', () => {
  const result = simulate(100, '1.5.0', { clumpMs: 130 })
  // 每秒卡住 130 ms 的理論上限約 26 FPS，不釋放名額時只剩約 7 FPS。
  expect(result.fps).toBeGreaterThanOrEqual(20)
  expect(result.maxInflight).toBeLessThanOrEqual(ACK_LIMITS.max)
})
// 低延遲與版本不明維持一張在途。
it.each([
  [4, '1.5.0'],
  [100, 'custom'],
])('keeps a single frame in flight at %i ms with peer %s', (rtt, version) => {
  expect(simulate(rtt, version).maxInflight).toBe(1)
})
// 畫面時動時停時，逐一保留確認的受控端也不能越積越多。
it.each(['1.4.2', '1.5.0'])('does not accumulate credits across idle periods on %s', (version) => {
  const result = simulate(100, version, { activeMs: 300, quietMs: 700 })
  expect(result.maxCredits).toBeLessThanOrEqual(ACK_LIMITS.max)
  expect(result.maxInflight).toBeLessThanOrEqual(ACK_LIMITS.max)
  expect(result.fps).toBeGreaterThan(5)
})
// 收回後逐一保留的受控端須先消化在途確認，才恢復逐張。
it('drains outstanding credits before returning to one-by-one on queueing peers', () => {
  const value = fixture('1.4.2')
  value.reports(100, 100, 100)
  for (let index = 0; index < 4; index++) value.pacer.sent()
  value.reports(900, 900, 900)
  expect(value.pacer.window).toBe(1)
  for (let index = 0; index < 3; index++) {
    value.pacer.sent()
    value.pacer.received()
    value.pacer.received()
    expect(value.pacer.due).toBe(false)
  }
  value.pacer.received()
  expect(value.pacer.due).toBe(true)
})
// 合併型受控端可能已清空確認；欠一次確認且沒有仍在途者時須補送，避免等到受控端 3 秒逾時。
it('resumes after a gap once no acknowledgement can still be in transit', () => {
  const value = fixture()
  value.reports(100, 100, 100)
  value.pacer.received()
  value.pacer.sent()
  value.at(3000 + ACK_LIMITS.gapMs + 1)
  expect(value.pacer.due).toBe(false)
  value.at(3000 + 301)
  expect(value.pacer.due).toBe(true)
})
// 停頓後受控端仍保留確認時不得再補送，否則每次停頓都會多累積一個。
it('does not top up a queueing peer that still holds credits', () => {
  const value = fixture('1.4.2')
  value.reports(100, 100, 100)
  value.pacer.sent()
  value.pacer.sent()
  value.pacer.received()
  value.at(4400)
  expect(value.pacer.due).toBe(false)
})
// 往返 100 ms 且原本頻寬充足，第 10 秒起每張畫面需 frameMs 才能送完；延遲回報與畫面共用同一條鏈路。
// 回傳降速後各次回報的 [經過毫秒, 延遲] 與最後 8 秒的張數。
function congest(version: string, frameMs: number) {
  let now = 0
  const pacer = new AckPacer(() => now, ackBehavior(version))
  const merges = ackBehavior(version) === 'merge'
  const toPeer: { at: number; testedAt?: number }[] = []
  const toBrowser: { at: number; test?: { sentAt: number; delay: number } }[] = []
  const reports: [number, number][] = []
  let linkFree = 0
  let credits = 0
  let waiting = false
  let nextFrame = 0
  let nextPoll = 0
  let owed = false
  let testing = false
  let testedAt = 0
  let delay = 0
  let frames = 0
  for (; now < 40000; now++) {
    if (!testing && now - testedAt >= 1000) {
      testing = true
      testedAt = now
      linkFree = Math.max(now, linkFree)
      toBrowser.push({ at: linkFree + 50, test: { sentAt: now, delay } })
    }
    while (toPeer.length && toPeer[0]!.at <= now) {
      const value = toPeer.shift()!
      if (value.testedAt === undefined) credits++
      else {
        delay = now - value.testedAt
        testing = false
      }
    }
    // 受控端等待確認最多 3 秒。
    if (waiting && (credits || now - nextFrame > 3000)) {
      credits = merges ? 0 : Math.max(0, credits - 1)
      waiting = false
    }
    if (!waiting && now >= nextFrame) {
      linkFree = Math.max(now, linkFree) + (now >= 10000 ? frameMs : 3)
      toBrowser.push({ at: linkFree + 50 })
      nextFrame = now + 33
      waiting = true
    }
    while (toBrowser.length && toBrowser[0]!.at <= now) {
      const { test } = toBrowser.shift()!
      if (test) {
        pacer.report(test.delay)
        toPeer.push({ at: now + 50, testedAt: test.sentAt })
        if (now >= 10000) reports.push([now - 10000, test.delay])
      } else {
        pacer.received()
        owed = true
        if (now >= 32000) frames++
      }
    }
    const early = now >= nextPoll && pacer.early
    if (now >= nextPoll) nextPoll = now + ACK_LIMITS.intervalMs
    if (early || (owed && pacer.due)) {
      pacer.sent()
      owed = false
      toPeer.push({ at: now + 50 })
    }
  }
  return { reports, fps: frames / 8 }
}
// 頻寬驟降後積壓須實際退去；若收回後仍每收一張就補一個確認，在途張數不會減少，延遲停在平台期。
// 60／110 ms 約為 0.5／0.3 Mbps。
it.each([
  ['1.5.0', 60],
  ['1.5.0', 110],
  ['1.4.2', 60],
  ['1.4.2', 110],
])('drains the backlog after bandwidth drops on peer %s at %i ms per frame', (version, frameMs) => {
  const result = congest(version, frameMs)
  const settled = result.reports.filter(([elapsed]) => elapsed > 10000).map(([, delay]) => delay)
  expect(Math.max(...settled)).toBeLessThan(500)
  // 不得因收回而停住，至少維持逐張確認（一次往返加一張傳送時間）的八成。
  expect(result.fps).toBeGreaterThan((1000 / (100 + frameMs)) * 0.8)
})
// 更慢的鏈路或更大的畫面：放寬試探時一兩張就會超過 500 ms，但每次都須退回，不得停在平台期。
it('keeps returning to low delay when each frame takes 250 ms', () => {
  const delays = congest('1.5.0', 250)
    .reports.filter(([elapsed]) => elapsed > 11000)
    .map(([, delay]) => delay)
    .sort((a, b) => a - b)
  expect(delays[Math.floor(delays.length / 2)]).toBeLessThan(500)
  expect(delays.at(-1)).toBeLessThan(1500)
})
// 收回後等在途畫面清空才補送一次，之後恢復逐張。
it('waits for in-flight frames to clear before returning to one-by-one', () => {
  const value = fixture()
  value.reports(100, 100, 100)
  value.pacer.sent()
  value.reports(900, 900, 900)
  expect(value.pacer.window).toBe(1)
  for (const at of [6000, 6100, 6200]) {
    value.at(at)
    value.pacer.received()
    expect(value.pacer.due).toBe(false)
  }
  value.at(6200 + 201)
  expect(value.pacer.due).toBe(true)
  value.pacer.sent()
  value.pacer.received()
  expect(value.pacer.due).toBe(true)
})
