import { createServer, connect, type AddressInfo, type Socket } from 'node:net'
import { afterEach, expect, test } from 'vitest'
import { createShapedProxy } from '../real/shaped-proxy'

const cleanups: Array<() => Promise<void>> = []
// 每案釋放自己的 loopback 資源，不留下監聽或連線。
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// 啟動固定回應的上游與節流代理，回傳已連到代理的客戶端。
async function open(
  options: { rttMs: number; mbps: number },
  reply: (socket: Socket, data: Buffer) => void,
): Promise<Socket> {
  const upstream = createServer((socket) => {
    socket.on('error', () => {})
    socket.on('data', (data) => reply(socket, data))
  })
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise((done) => upstream.close(() => done())))
  const proxy = await createShapedProxy({
    listenPort: 0,
    upstreamPort: (upstream.address() as AddressInfo).port,
    ...options,
  })
  cleanups.push(() => proxy.close())
  const client = connect(proxy.port, '127.0.0.1')
  await new Promise<void>((done) => client.once('connect', done))
  cleanups.push(async () => void client.destroy())
  return client
}

// 收滿指定位元組後回傳內容。
function receive(client: Socket, size: number): Promise<Buffer> {
  return new Promise((done) => {
    const chunks: Buffer[] = []
    let total = 0
    client.on('data', (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      if (total >= size) done(Buffer.concat(chunks))
    })
  })
}

// 往返延遲必須等於兩個方向各一半的總和，不能只延遲單向或重複累加。
test('增加指定的往返延遲', async () => {
  const client = await open({ rttMs: 100, mbps: 0 }, (socket, data) => socket.write(data))
  const started = performance.now()
  client.write('ping')
  expect((await receive(client, 4)).toString()).toBe('ping')
  const elapsed = performance.now() - started
  expect(elapsed).toBeGreaterThanOrEqual(99)
  expect(elapsed).toBeLessThan(160)
})

// 限速以整條鏈路計算，且分段轉送後內容與順序不可改變。
test('限制下行速率並維持位元組順序', async () => {
  const payload = Buffer.from(Array.from({ length: 100000 }, (_, index) => index % 251))
  const client = await open({ rttMs: 0, mbps: 2 }, (socket) => socket.write(payload))
  const started = performance.now()
  client.write('go')
  const received = await receive(client, payload.length)
  const mbps = (payload.length * 8) / 1000 / (performance.now() - started)
  expect(received.equals(payload)).toBe(true)
  expect(mbps).toBeGreaterThan(1.6)
  expect(mbps).toBeLessThan(2.1)
})

// 關閉代理須中斷既有連線並釋放監聽，否則下一輪會沿用舊鏈路。
test('關閉時釋放既有連線', async () => {
  const client = await open({ rttMs: 1000, mbps: 0 }, (socket, data) => socket.write(data))
  const closed = new Promise<void>((done) => client.once('close', () => done()))
  client.on('error', () => {})
  client.write('late')
  await cleanups.splice(1, 1)[0]!()
  await closed
})
