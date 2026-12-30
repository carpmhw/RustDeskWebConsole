import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

// 依序回覆指定狀態（0 代表中斷連線），用完後重複最後一個；200 一律給錯誤內容，走到雜湊檢查即代表下載成功。
async function withUpstream(statuses, action) {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-proto-download-'))
  const requests = []
  const server = createServer((request, response) => {
    const status = statuses[Math.min(requests.length, statuses.length - 1)]
    requests.push(request.url)
    if (status === 0) return request.socket.destroy()
    response.writeHead(status)
    response.end(status === 200 ? 'tampered' : '')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await action(root, `http://127.0.0.1:${server.address().port}`, requests)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
}

// 伺服器在同一程序，故以非同步執行，避免阻塞回應。
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (data) => (output += data))
    child.stderr.on('data', (data) => (output += data))
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, output }))
  })
}

// 執行正式腳本的副本，只以 preload 把網址導向本機並略過等待；快取寫在暫存目錄。
async function frontend(root, origin) {
  mkdirSync(join(root, 'scripts'))
  const script = join(root, 'scripts/generate-rustdesk-proto.mjs')
  copyFileSync(join(repoRoot, 'frontend/scripts/generate-rustdesk-proto.mjs'), script)
  const preload = join(root, 'preload.mjs')
  writeFileSync(
    preload,
    `const { fetch, setTimeout } = globalThis
globalThis.fetch = (url, options) => fetch(${JSON.stringify(origin)} + new URL(url).pathname, options)
globalThis.setTimeout = (callback, delay, ...rest) => setTimeout(callback, delay === 5000 ? 0 : delay, ...rest)
`,
  )
  const result = await run(
    process.execPath,
    ['--import', pathToFileURL(preload).href, script],
    root,
  )
  return { ...result, cached: existsSync(join(root, '.cache/rustdesk-protos/message.proto')) }
}

// 匯入正式 targets；警告視為錯誤與正式專案相同，確認 curl 的重試訊息不會提前中止建置。
async function backend(root, origin) {
  const project = join(root, 'proto.proj')
  writeFileSync(
    project,
    `<Project>
  <PropertyGroup>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <MSBuildTreatWarningsAsErrors>true</MSBuildTreatWarningsAsErrors>
  </PropertyGroup>
  <Import Project="${join(repoRoot, 'src/RdWeb.Api/RustDesk/Protos/Upstream.targets')}" />
</Project>
`,
  )
  return run(
    'dotnet',
    [
      'msbuild',
      project,
      '-nologo',
      '-t:FetchPinnedRustDeskProtos',
      `-p:UpstreamProtoUrl=${origin}`,
      '-p:UpstreamProtoRetryDelaySeconds=1',
    ],
    root,
  )
}

// 503 是 CI 實際遇到、MSBuild DownloadFile 不會重試的狀態；連線中斷則是它原本會重試的情況，不可退步。
test('frontend retries failed downloads and still rejects a wrong hash', async () => {
  await withUpstream([503, 0, 200], async (root, origin, requests) => {
    const result = await frontend(root, origin)
    assert.equal(requests.length, 3, result.output)
    assert.match(result.output, /Pinned schema hash mismatch/)
    assert.notEqual(result.status, 0)
    assert.equal(result.cached, false)
  })
})

// 重試有上限，最後的錯誤要帶狀態碼，之後才查得出原因。
test('frontend stops after bounded retries and reports the status', async () => {
  await withUpstream([503], async (root, origin, requests) => {
    const result = await frontend(root, origin)
    assert.equal(requests.length, 4)
    assert.match(result.output, /Error: Pinned schema download failed: HTTP 503/)
    assert.notEqual(result.status, 0)
  })
})

// 後端與前端採同一套規則：重試成功後仍須通過雜湊檢查。
test('backend retries failed downloads and still rejects a wrong hash', async () => {
  await withUpstream([503, 0, 200], async (root, origin, requests) => {
    const result = await backend(root, origin)
    assert.deepEqual(requests, [
      '/rendezvous.proto',
      '/rendezvous.proto',
      '/rendezvous.proto',
      '/message.proto',
    ])
    assert.match(result.output, /SHA-256 不符/)
    assert.notEqual(result.status, 0)
  })
})

// 重試用盡後停在下載步驟，保留狀態碼且不進入雜湊或生成。
test('backend stops after bounded retries and reports the status', async () => {
  await withUpstream([503], async (root, origin, requests) => {
    const result = await backend(root, origin)
    assert.equal(requests.length, 4)
    assert.match(result.output, /503/)
    assert.notEqual(result.status, 0)
    assert.equal(existsSync(join(root, 'obj/upstream-protos/rendezvous.proto')), false)
  })
})

// 測試以覆寫網址執行，另行確認正式預設仍是 HTTPS 的固定 commit。
test('both sides download the same pinned commit over https', () => {
  const pinned =
    /https:\/\/raw\.githubusercontent\.com\/rustdesk\/hbb_common\/(\$\{commit\}|[0-9a-f]{40})\/protos/
  const script = readFileSync(
    join(repoRoot, 'frontend/scripts/generate-rustdesk-proto.mjs'),
    'utf8',
  )
  const targets = readFileSync(
    join(repoRoot, 'src/RdWeb.Api/RustDesk/Protos/Upstream.targets'),
    'utf8',
  )
  assert.match(script, pinned)
  assert.equal(pinned.exec(targets)[1], /const commit = '([0-9a-f]{40})'/.exec(script)[1])
})
