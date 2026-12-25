import { expect, it } from 'vitest'
import { MediaMeter } from './media-meter'
// 可控單調時鐘，樣本大小與時間都由案例指定，不涉及真影像。
function fixture() {
  let now = 0
  const meter = new MediaMeter(() => now)
  return {
    meter,
    at: (value: number) => {
      now = value
    },
  }
}
// 已知大小與時間的獨立換算：一秒收到 125,000 bytes 就是 1 Mbps。
it('reports one megabit per second for 125000 bytes in one second', () => {
  const f = fixture()
  f.meter.received(100000)
  f.at(500)
  f.meter.received(25000)
  f.at(999)
  expect(f.meter.take()).toBeNull()
  f.at(1000)
  expect(f.meter.take()).toEqual({ mbps: 1, decodeMs: null, dropped: 0, queuePeak: 0 })
})
// 彙總延後時用實際經過時間換算，不能把兩秒資料當成一秒。
it('normalizes traffic by the real window length', () => {
  const f = fixture()
  f.meter.received(250000)
  f.at(2000)
  expect(f.meter.take()?.mbps).toBe(1)
})
// 每窗獨立；沒有資料的下一窗是實測 0，解碼沒有樣本則為無資料。
it('starts every window empty', () => {
  const f = fixture()
  f.meter.received(125000)
  f.meter.submitted(10)
  f.meter.queued(3)
  f.meter.dropped()
  f.at(20)
  f.meter.decoded(10)
  f.at(1000)
  expect(f.meter.take()).toEqual({ mbps: 1, decodeMs: 20, dropped: 1, queuePeak: 3 })
  f.at(2000)
  expect(f.meter.take()).toEqual({ mbps: 0, decodeMs: null, dropped: 0, queuePeak: 0 })
})
// 解碼時間按時間戳配對後平均；沒有提交或時間戳重複而無法唯一配對的輸出都排除。
it('averages only uniquely paired decode samples', () => {
  const f = fixture()
  f.meter.submitted(1)
  f.at(10)
  f.meter.submitted(2)
  f.meter.decoded(1)
  f.at(40)
  f.meter.decoded(2)
  f.meter.decoded(99)
  f.meter.submitted(3)
  f.at(100)
  f.meter.submitted(3)
  f.at(900)
  f.meter.decoded(3)
  f.meter.decoded(3)
  f.at(1000)
  expect(f.meter.take()?.decodeMs).toBe(20)
})
// 跨窗才輸出的影格仍可配對，計入輸出當窗。
it('pairs a frame that finishes in the next window', () => {
  const f = fixture()
  f.at(990)
  f.meter.submitted(1)
  f.at(1000)
  expect(f.meter.take()?.decodeMs).toBeNull()
  f.at(1040)
  f.meter.decoded(1)
  f.at(2000)
  expect(f.meter.take()?.decodeMs).toBe(50)
})
// 新影像世代作廢未完成的配對與整個量測窗，舊輸出不能混入。
it('discards the window and pending pairs on reset', () => {
  const f = fixture()
  f.meter.received(125000)
  f.meter.submitted(1)
  f.meter.dropped()
  f.at(600)
  f.meter.reset()
  f.meter.decoded(1)
  f.at(1000)
  expect(f.meter.take()).toBeNull()
  f.at(1600)
  expect(f.meter.take()).toEqual({ mbps: 0, decodeMs: null, dropped: 0, queuePeak: 0 })
})
// 解碼器可能不輸出隱藏影格；未配對項目有固定上限，最舊者先淘汰而不累積記憶體。
it('bounds unpaired submissions', () => {
  const f = fixture()
  for (let i = 0; i < 1000; i++) f.meter.submitted(i)
  f.at(10)
  f.meter.decoded(0)
  f.at(1000)
  expect(f.meter.pending).toBe(32)
  expect(f.meter.take()?.decodeMs).toBeNull()
  f.meter.decoded(999)
  f.at(2000)
  expect(f.meter.take()?.decodeMs).toBe(1000)
})
