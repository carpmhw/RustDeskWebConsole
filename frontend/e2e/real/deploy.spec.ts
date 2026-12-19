import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import {
  api,
  base,
  createFixture,
  fillPrivate,
  loginUi,
  logoutUi,
  origin,
  password,
} from '../management/helpers/fixtures'
import { totpCode } from '../management/helpers/totp'
import { waitForClock } from './fixtures'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const work = process.env.RDWEB_M4_WORK ?? ''
const conf = process.env.RDWEB_CONF ?? ''
const project = process.env.RDWEB_PROJECT ?? ''
const override = process.env.RDWEB_COMPOSE_EXTRA ?? ''
const backups = process.env.RDWEB_BACKUP_DIR ?? ''
const lifecycle = process.env.RDWEB_M4_LIFECYCLE === '1'
const probeIp = /(^|:)172\.31\.81\.20$/
// 同一份驗收涵蓋兩種部署：split 為兩容器（deploy/prod），single 為單容器（deploy/single）。
const mode = process.env.RDWEB_DEPLOY_MODE === 'single' ? 'single' : 'split'
const deployDir = mode === 'single' ? 'deploy/single' : 'deploy/prod'
// single runner 先以兩容器版跑 migration-source 階段，產生搬移用備份與安全標頭基準。
const stage = process.env.RDWEB_DEPLOY_STAGE ?? 'matrix'
const migrationFile = join(work, 'migration.json')
const comparedHeaders = [
  'content-security-policy',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'cache-control',
]

// 只能由 test-m4-deploy.sh 提供隔離部署環境。
test.beforeAll(() => {
  if (!work || !conf || !project || !override || !backups || !process.env.RDWEB_RUSTDESK_PASSWORD)
    throw new Error('Use test-m4-deploy.sh')
})

// 以與正式腳本相同的專案、設定檔與 compose 檔操作本 runner 的部署；失敗只回固定訊息。
function compose(args: string[]): string {
  try {
    return execFileSync(
      'docker',
      [
        'compose',
        '-p',
        project,
        '--env-file',
        conf,
        '-f',
        join(repo, deployDir, 'compose.yml'),
        '-f',
        override,
        ...args,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
  } catch {
    throw new Error('Deploy compose command failed: ' + args[0])
  }
}

// 以 sudo 執行正式維運腳本（與文件相同），環境只帶非秘密路徑設定。
function opsScript(script: string, args: string[]): void {
  try {
    execFileSync(
      'sudo',
      [
        '-n',
        'env',
        `RDWEB_CONF=${conf}`,
        `RDWEB_PROJECT=${project}`,
        `RDWEB_COMPOSE_EXTRA=${override}`,
        `RDWEB_BACKUP_DIR=${backups}`,
        'sh',
        join(repo, deployDir, script),
        ...args,
      ],
      { stdio: 'pipe' },
    )
  } catch (error) {
    // 維運腳本只輸出固定訊息與 compose 狀態，不含秘密；保留最後幾行協助診斷。
    const stderr = String((error as { stderr?: Buffer }).stderr ?? '')
      .trim()
      .split('\n')
      .slice(-5)
      .join(' | ')
    throw new Error('Deploy script failed: ' + script + ': ' + stderr)
  }
}

// 線上備份後回傳本次新增的備份檔路徑（比對前後目錄內容，不依檔名排序）。
function backupNow(): string {
  const before = new Set(readdirSync(backups))
  opsScript('backup.sh', [backups])
  const created = readdirSync(backups).filter(
    (name) => !before.has(name) && /^rdweb-\d{8}T\d{6}Z-\d+\.db$/.test(name),
  )
  if (created.length !== 1) throw new Error('Backup file missing')
  return join(backups, created[0]!)
}

// 讀取最新備份中最後幾筆登入失敗稽核的來源 IP；備份為 root 0600，先複製為本 runner 可讀的暫存檔。
function failedLoginSources(limit: number): string[] {
  const copy = join(work, `audit-${randomUUID()}.db`)
  writeFileSync(copy, execFileSync('sudo', ['-n', 'cat', backupNow()]), { mode: 0o600 })
  const database = new DatabaseSync(copy, { readOnly: true })
  try {
    return database
      .prepare(
        "SELECT source_ip FROM audit_logs WHERE action = 'Login' AND result = 'Failure' ORDER BY rowid DESC LIMIT ?",
      )
      .all(limit)
      .map((row) => String(row.source_ip))
  } finally {
    database.close()
  }
}

// 從固定 IP 探測容器送出一次必定失敗的登入；回傳 HTTP 狀態碼以確認確實抵達後端。
function probeLogin(url: string, spoofed: boolean): string {
  return compose([
    'run',
    '--rm',
    '--no-deps',
    '-T',
    'probe',
    '--insecure',
    '--silent',
    '--output',
    '/dev/null',
    '--write-out',
    '%{http_code}',
    '--header',
    'Content-Type: application/json',
    '--header',
    'Origin: ' + origin,
    '--header',
    'Host: ' + new URL(origin).host,
    ...(spoofed ? ['--header', 'X-Forwarded-For: 203.0.113.9'] : []),
    '--data',
    JSON.stringify({
      username: 'm4-probe-' + randomUUID().slice(0, 8),
      password: 'wrong-password-value',
    }),
    url,
  ])
}

// 從探測容器連線；連不上（例如後端只聽容器回環位址）時回傳 false。
function probeReachable(url: string): boolean {
  try {
    compose(['run', '--rm', '--no-deps', '-T', 'probe', '--silent', '--output', '/dev/null', url])
    return true
  } catch {
    return false
  }
}

// 讀取頁面與 API 的安全標頭，供兩種部署比對。
async function securityHeaders(context: APIRequestContext): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const path of [base + '/', base + '/api/v1/health']) {
    const response = await context.get(origin + path)
    for (const name of comparedHeaders) result[path + ' ' + name] = response.headers()[name] ?? ''
  }
  return result
}

// 以管理員 API 建立官方 fixture 的 TCP 伺服器與目標；目標密碼只經 API 進 Vault。
async function createTarget(
  context: APIRequestContext,
  token: string,
  name: string,
): Promise<{ id: string }> {
  const server = await api<{ id: string }>(
    context,
    'servers',
    'POST',
    {
      name: 'official-fixture-' + name,
      id_server: 'hbbs:21116',
      relay_server: 'hbbr:21117',
      public_key: process.env.RDWEB_RUSTDESK_PUBLIC_KEY,
      transport: 'tcp',
      enabled: true,
      allow_private_network: true,
      version: 0,
    },
    token,
  )
  return api<{ id: string }>(
    context,
    'targets',
    'POST',
    {
      name,
      server_id: server.id,
      rustdesk_id: process.env.RDWEB_RUSTDESK_TARGET_ID,
      password: process.env.RDWEB_RUSTDESK_PASSWORD,
    },
    token,
  )
}

// 以新管理員登入列出目前資料庫內的目標名稱。
async function targetNames(): Promise<string[]> {
  const fixture = await createFixture('admin')
  try {
    const targets = await api<{ items?: { name: string }[] } | { name: string }[]>(
      fixture.context,
      'targets',
      'GET',
      undefined,
      fixture.admin.access_token,
    )
    return (Array.isArray(targets) ? targets : (targets.items ?? [])).map((target) => target.name)
  } finally {
    await fixture.context.dispose()
  }
}

// 在同源頁面以指定 ticket 嘗試 WebSocket；只回 open／rejected，不回顯 ticket。
async function tryTicket(page: Page, targetId: string, ticket: string): Promise<string> {
  const url = origin.replace(/^https:/, 'wss:') + base + `/api/v1/targets/${targetId}/connect`
  return page.evaluate(
    /* 開啟即關閉，避免占用真實連線。 */ ([address, value]) =>
      new Promise<string>((resolve) => {
        const socket = new WebSocket(address!, ['rdweb.v1', 'rdweb.ticket.' + value])
        socket.onopen = () => {
          socket.close()
          resolve('open')
        }
        socket.onerror = () => resolve('rejected')
        socket.onclose = () => resolve('rejected')
      }),
    [url, ticket],
  )
}

// 正式部署下完成 TOTP 登入、深層重新整理、真實遠端畫面，且 Cookie 與資源路徑都在掛載前綴下。
test('deployed console logs in with TOTP, survives deep refresh and opens a real session', async ({
  page,
  context,
}) => {
  test.skip(stage !== 'matrix', '只在部署矩陣階段執行')
  const fixture = await createFixture('admin')
  try {
    const own = await api<{ access_token: string }>(fixture.context, 'auth/login', 'POST', {
      username: fixture.user.username,
      password,
    })
    const pending = await api<{ secret: string }>(
      fixture.context,
      'auth/totp/enroll',
      'POST',
      { password },
      own.access_token,
    )
    await api(
      fixture.context,
      'auth/totp/confirm',
      'POST',
      { code: totpCode(pending.secret) },
      own.access_token,
    )
    // 六組共用同一份部署資料，目標名稱每組唯一。
    const targetName = 'm4-deploy-' + randomUUID().slice(0, 8)
    await createTarget(fixture.context, fixture.admin.access_token, targetName)
    let wrongPrefix = 0
    context.on('request', (request) => {
      const url = new URL(request.url())
      if (url.origin === origin && base && !url.pathname.startsWith(base + '/')) wrongPrefix++
    })
    await loginUi(page, fixture.user.username)
    await expect(page.getByRole('heading', { name: '完成第二步驗證', exact: true })).toBeVisible()
    await fillPrivate(
      page.getByLabel('驗證碼', { exact: true }),
      totpCode(pending.secret, Date.now(), 1),
    )
    await page.getByRole('button', { name: '驗證並登入', exact: true }).click()
    await expect(page).toHaveURL(origin + base + '/')
    await page.goto(base + '/targets')
    await page.reload()
    const row = page.locator('tbody tr').filter({ hasText: targetName })
    await expect(row).toHaveCount(1)
    expect(
      (await context.cookies()).some(
        (cookie) =>
          cookie.name === 'rdweb_refresh' &&
          cookie.path === base + '/api/v1/auth' &&
          cookie.secure &&
          cookie.httpOnly &&
          cookie.sameSite === 'Strict',
      ),
    ).toBe(true)
    const popup = context.waitForEvent('page')
    await row.getByRole('link', { name: /^連線到「/ }).click()
    const consolePage = await popup
    await expect(consolePage.getByTestId('console-verified')).toBeVisible({ timeout: 45000 })
    await waitForClock(consolePage)
    await consolePage.getByTestId('console-end').click()
    await expect(consolePage.getByTestId('console-phase')).toHaveText('連線已取消／關閉')
    await consolePage.close()
    expect(wrongPrefix).toBe(0)
    await logoutUi(page)
    expect((await context.cookies()).some((cookie) => cookie.name === 'rdweb_refresh')).toBe(false)
  } finally {
    await fixture.context.dispose()
  }
})

// 稽核來源 IP 為外層 nginx 看到的用戶端；用戶端偽造或非外層來源送來的 X-Forwarded-For 都不被採信。
test('real client ip reaches audit and spoofed forwarding is ignored', async () => {
  test.skip(stage !== 'matrix', '只在部署矩陣階段執行')
  const viaOuter = `https://outer${base}/api/v1/auth/login`
  expect(probeLogin(viaOuter, false)).toBe('401')
  expect(probeLogin(viaOuter, true)).toBe('401')
  const gateway = mode === 'single' ? 'rdweb:8000' : 'web:8080'
  expect(probeLogin(`http://${gateway}${base}/api/v1/auth/login`, true)).toBe('401')
  let expected = 3
  if (mode === 'single') {
    // 單容器後端只聽容器回環位址，同網路其他來源無法直連。
    expect(probeReachable('http://rdweb:8080/api/v1/health')).toBe(false)
  } else {
    // backend 只信任 web 容器；同網路其他來源直連 backend 帶 XFF 也不得被採信。
    expect(probeLogin('http://backend:8080/api/v1/auth/login', true)).toBe('401')
    expected = 4
  }
  // 稽核由背景佇列寫入；以條件輪詢等待全部落地後再判定。
  await expect
    .poll(
      () => {
        const sources = failedLoginSources(expected)
        return sources.length === expected && sources.every((source) => probeIp.test(source))
      },
      { timeout: 30000 },
    )
    .toBe(true)
})

// 重啟後資料保留、記憶體內的舊連線 ticket 失效，新 ticket 仍可連線。
test('restart keeps data and invalidates old tickets', async ({ page }) => {
  test.skip(stage !== 'matrix', '只在部署矩陣階段執行')
  test.skip(!lifecycle, '生命週期案例只在 /rdweb preserve 執行')
  const name = 'm4-restart-' + randomUUID().slice(0, 8)
  const fixture = await createFixture('admin')
  let targetId = ''
  let oldTicket = ''
  try {
    targetId = (await createTarget(fixture.context, fixture.admin.access_token, name)).id
    oldTicket = (
      await api<{ ticket: string }>(
        fixture.context,
        `targets/${targetId}/connect-ticket`,
        'POST',
        {},
        fixture.admin.access_token,
      )
    ).ticket
  } finally {
    await fixture.context.dispose()
  }
  compose(['restart', ...(mode === 'single' ? ['rdweb'] : ['backend', 'web'])])
  compose(['up', '-d', '--wait', '--wait-timeout', '120'])
  expect(await targetNames()).toContain(name)
  await page.goto(base + '/login')
  expect(await tryTicket(page, targetId, oldTicket)).toBe('rejected')
  const fresh = await createFixture('admin')
  try {
    const ticket = await api<{ ticket: string }>(
      fresh.context,
      `targets/${targetId}/connect-ticket`,
      'POST',
      {},
      fresh.admin.access_token,
    )
    expect(await tryTicket(page, targetId, ticket.ticket)).toBe('open')
  } finally {
    await fresh.context.dispose()
  }
})

// 以正式腳本線上備份、新增資料、還原後回到備份時的內容。
test('backup and restore round trip', async () => {
  test.skip(stage !== 'matrix', '只在部署矩陣階段執行')
  test.skip(!lifecycle, '生命週期案例只在 /rdweb preserve 執行')
  const suffix = randomUUID().slice(0, 8)
  const fixture = await createFixture('admin')
  let snapshot = ''
  try {
    await createTarget(fixture.context, fixture.admin.access_token, 'm4-before-' + suffix)
    snapshot = backupNow()
    await createTarget(fixture.context, fixture.admin.access_token, 'm4-after-' + suffix)
  } finally {
    await fixture.context.dispose()
  }
  opsScript('restore.sh', ['--yes', snapshot])
  const names = await targetNames()
  expect(names).toContain('m4-before-' + suffix)
  expect(names).not.toContain('m4-after-' + suffix)
})

// 映像與容器環境不含秘密值、不帶秘密類檔案，且兩個服務都以非 root 執行。
test('images carry no secrets', () => {
  test.skip(stage !== 'matrix', '只在部署矩陣階段執行')
  test.skip(!lifecycle, '生命週期案例只在 /rdweb preserve 執行')
  // 初始密碼檔已依文件在首次建立管理員後刪除，改用 runner 程序內的同一密碼比對。
  const secrets = [
    ...['secret_key', 'vault_key'].map((name) =>
      execFileSync('sudo', ['-n', 'cat', join(work, 'secrets', name)], { encoding: 'utf8' }).trim(),
    ),
    password,
  ]
  const leaks = (text: string) => secrets.some((secret) => text.includes(secret))
  const services: [string, string, string[]][] =
    mode === 'single'
      ? [['rdweb', 'rdweb-single:local', ['/app', '/usr/share/nginx/html', '/etc/rdweb']]]
      : [
          ['backend', 'rdweb-backend:local', ['/app']],
          ['web', 'rdweb-web:local', ['/usr/share/nginx/html', '/etc/rdweb']],
        ]
  for (const [service, image, dirs] of services) {
    const container = compose(['ps', '-q', service])
    expect(
      leaks(
        execFileSync('docker', ['inspect', '--format', '{{json .Config.Env}}', container], {
          encoding: 'utf8',
        }),
      ),
    ).toBe(false)
    expect(
      leaks(
        execFileSync('docker', ['image', 'inspect', '--format', '{{json .Config.Env}}', image], {
          encoding: 'utf8',
        }),
      ),
    ).toBe(false)
    expect(
      leaks(
        execFileSync('docker', ['history', '--no-trunc', '--format', '{{.CreatedBy}}', image], {
          encoding: 'utf8',
        }),
      ),
    ).toBe(false)
    const found = execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--entrypoint',
        'find',
        image,
        ...dirs,
        '(',
        '-name',
        '.env',
        '-o',
        '-name',
        '*.pem',
        '-o',
        '-name',
        '*.pfx',
        '-o',
        '-name',
        '*.key',
        '-o',
        '-name',
        'id_ed25519*',
        ')',
        '-print',
      ],
      { encoding: 'utf8' },
    )
    expect(found.trim()).toBe('')
    expect(compose(['exec', '-T', service, 'id', '-u'])).not.toBe('0')
  }
})

// 搬移來源（兩容器版）：建立待搬移目標、以正式腳本備份，並記錄安全標頭基準。
test('migration source prepares a two-container backup', async ({ request }) => {
  test.skip(stage !== 'migration-source', '只在 single runner 的搬移來源階段執行')
  const name = 'migrated-' + randomUUID().slice(0, 8)
  const fixture = await createFixture('admin')
  try {
    await createTarget(fixture.context, fixture.admin.access_token, name)
  } finally {
    await fixture.context.dispose()
  }
  const record = { name, backup: backupNow(), headers: await securityHeaders(request) }
  writeFileSync(migrationFile, JSON.stringify(record), { mode: 0o600 })
})

// 單容器還原兩容器版的備份後，資料可用，且目標密碼能以同一把 vault_key 解密並完成真實連線。
test('two-container backup restores into the single container', async ({ page, context }) => {
  test.skip(
    stage !== 'matrix' || mode !== 'single' || !lifecycle,
    '只在單容器 /rdweb preserve 執行',
  )
  const { name, backup } = JSON.parse(readFileSync(migrationFile, 'utf8')) as {
    name: string
    backup: string
  }
  opsScript('restore.sh', ['--yes', '--skip-backup', backup])
  expect(await targetNames()).toContain(name)
  const fixture = await createFixture('admin')
  try {
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/targets')
    const row = page.locator('tbody tr').filter({ hasText: name })
    await expect(row).toHaveCount(1)
    // 登入輔助需解密搬移來的目標密碼，畫面驗證成功即代表 vault_key 與資料一致。
    const popup = context.waitForEvent('page')
    await row.getByRole('link', { name: /^連線到「/ }).click()
    const consolePage = await popup
    await expect(consolePage.getByTestId('console-verified')).toBeVisible({ timeout: 45000 })
    await consolePage.getByTestId('console-end').click()
    await expect(consolePage.getByTestId('console-phase')).toHaveText('連線已取消／關閉')
    await consolePage.close()
  } finally {
    await fixture.context.dispose()
  }
})

// 兩種部署回應的 CSP 與安全標頭相同。
test('security headers match the two-container deployment', async ({ request }) => {
  test.skip(
    stage !== 'matrix' || mode !== 'single' || !lifecycle,
    '只在單容器 /rdweb preserve 執行',
  )
  const { headers } = JSON.parse(readFileSync(migrationFile, 'utf8')) as {
    headers: Record<string, string>
  }
  expect(Object.values(headers).every((value) => value !== '')).toBe(true)
  expect(await securityHeaders(request)).toEqual(headers)
})

// 模擬 Turnstile：只在瀏覽器端以 page.route 提供，點擊後回呼假 token；後端 Siteverify 已被測試 override 指向回環而失敗。
const fakeTurnstile = `(() => {
  window.turnstile = {
    render(el, opts) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = 'fake-turnstile'
      button.dataset.fakeTurnstile = '1'
      button.addEventListener('click', () => opts.callback('e2e-fake-token-' + Math.random().toString(36).slice(2)))
      el.append(button)
      return 'w1'
    },
    reset() {},
    remove(id) { document.querySelector('[data-fake-turnstile]')?.remove() },
  }
})()`
const turnstileOrigin = 'https://challenges.cloudflare.com'
const isolationHeaders = [
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
]

// 依是否啟用 Turnstile 重建本組部署；啟用時疊加正式 overlay，設定檔另存一份只多公開欄位的副本。
function switchTurnstile(enabled: boolean): void {
  const files = ['-f', join(repo, deployDir, 'compose.yml')]
  let envFile = conf
  if (enabled) {
    envFile = join(work, 'turnstile.conf')
    writeFileSync(
      envFile,
      readFileSync(conf, 'utf8') +
        'TURNSTILE_ENABLED=true\nTURNSTILE_SITE_KEY=e2e-public-site-key\n' +
        `TURNSTILE_EXPECTED_HOSTNAME=${new URL(origin).hostname}\n`,
      { mode: 0o600 },
    )
    files.push('-f', join(repo, deployDir, 'compose.turnstile.yml'))
  }
  try {
    execFileSync(
      'docker',
      [
        'compose',
        '-p',
        project,
        '--env-file',
        envFile,
        ...files,
        '-f',
        override,
        'up',
        '-d',
        '--wait',
        '--wait-timeout',
        '120',
        '--force-recreate',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch {
    throw new Error('Turnstile switch failed: ' + (enabled ? 'enable' : 'disable'))
  }
}

// 讀取指定路徑的狀態、HTML 與安全標頭；CSP 以陣列保留，確認各層只有一個策略。
async function documentHeaders(context: APIRequestContext, path: string) {
  const response = await context.get(origin + base + path, { maxRedirects: 0 })
  const all = response.headersArray()
  const pick = (name: string) => all.filter((header) => header.name.toLowerCase() === name)
  return {
    status: response.status(),
    body: await response.text(),
    csp: pick('content-security-policy').map((header) => header.value),
    others: Object.fromEntries(
      comparedHeaders
        .filter((name) => name !== 'content-security-policy')
        .map((name) => [name, pick(name).map((header) => header.value)]),
    ),
    isolation: isolationHeaders.flatMap(pick),
  }
}

// 以 script 標記判斷目前是登入文件或主控台文件。
function documentKind(page: Page): Promise<string> {
  return page.evaluate(() =>
    document.querySelector('script[src*="assets/login-"]')
      ? 'login'
      : document.querySelector('script[src*="assets/index-"]')
        ? 'console'
        : 'unknown',
  )
}

// 啟用 Turnstile 後的部署行為：登入文件 CSP 與路由、主控台維持原 CSP 且對 Cloudflare 零請求、
// 驗證服務不可用時拒絕新登入、既有工作階段經登入文件交接、WebSocket 與遠端影像照常，最後回復停用。
test('turnstile enabled keeps console isolated and recovers when disabled', async ({
  browser,
  request,
}) => {
  test.skip(stage !== 'matrix', '只在部署矩陣階段執行')
  const paths = ['/', '/targets', '/login', '/api/v1/health']
  const before: Record<string, Awaited<ReturnType<typeof documentHeaders>>> = {}
  for (const path of paths) before[path] = await documentHeaders(request, path)
  expect((await documentHeaders(request, '/login.html')).status).toBe(404)
  const consoleCsp = before['/']!.csp
  expect(consoleCsp).toHaveLength(1)
  // API 回應另有後端自己的 CSP（既有行為），與自身基準比對；文件路徑都使用主控台 CSP。
  for (const path of paths) {
    if (!path.startsWith('/api/')) expect(before[path]!.csp).toEqual(consoleCsp)
    expect(before[path]!.isolation).toEqual([])
  }
  expect(before['/login']!.body).toContain('assets/index-')

  // 停用時建立目標並以瀏覽器登入，保存工作階段供啟用後交接。
  const targetName = 'm4-turnstile-' + randomUUID().slice(0, 8)
  const fixture = await createFixture('admin')
  const signed = await browser.newContext()
  const cloudflare: string[] = []
  try {
    await createTarget(fixture.context, fixture.admin.access_token, targetName)
    await signed.route(turnstileOrigin + '/**', (route) => {
      cloudflare.push(route.request().url())
      return route.abort()
    })
    const page = await signed.newPage()
    await loginUi(page, fixture.user.username)
    await expect(page).not.toHaveURL(/\/login/)
    expect(cloudflare).toEqual([])

    switchTurnstile(true)
    const secret = execFileSync('sudo', [
      '-n',
      'cat',
      join(work, 'secrets', 'turnstile_secret_key'),
    ]).toString('utf8')
    expect(secret.length).toBeGreaterThan(20)

    // 標頭：只有登入文件放寬 script-src／frame-src，其餘文件與 API 不變，各層皆無跨來源隔離標頭。
    const expectedLogin = consoleCsp[0]!
      .replace("script-src 'self';", `script-src 'self' ${turnstileOrigin};`)
      .replace(
        "img-src 'self' data:;",
        `img-src 'self' data:; frame-src 'self' ${turnstileOrigin};`,
      )
    for (const path of paths) {
      const after = await documentHeaders(request, path)
      expect(after.status).toBe(200)
      expect(after.isolation).toEqual([])
      expect(after.others).toEqual(before[path]!.others)
      expect(after.csp).toEqual(path === '/login' ? [expectedLogin] : before[path]!.csp)
      expect(after.body.includes(secret)).toBe(false)
    }
    const loginDocument = await documentHeaders(request, '/login')
    expect(loginDocument.body).toContain('assets/login-')
    expect(loginDocument.body).not.toContain('assets/index-')
    expect((await documentHeaders(request, '/login/')).body).toContain('assets/login-')
    expect((await documentHeaders(request, '/login.html')).status).toBe(404)
    const config = await documentHeaders(request, '/api/v1/auth/login-config')
    expect(JSON.parse(config.body)).toEqual({
      turnstile: {
        enabled: true,
        site_key: 'e2e-public-site-key',
        theme: 'auto',
        action: 'login',
      },
    })

    // 交接：既有工作階段開登入頁不載入驗證元件，整頁切換到新主控台文件。
    const navigations: string[] = []
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigations.push(new URL(frame.url()).pathname)
    })
    await page.goto(base + '/login?next=targets')
    await page.waitForURL(origin + base + '/targets')
    await page.locator('tbody tr').filter({ hasText: targetName }).waitFor()
    expect(await documentKind(page)).toBe('console')
    expect(navigations[0]).toBe(base + '/login')
    expect(navigations.at(-1)).toBe(base + '/targets')
    const fresh = await page.evaluate(() => ({
      turnstile: typeof (window as { turnstile?: unknown }).turnstile,
      iframes: document.querySelectorAll('iframe').length,
      host: document.querySelectorAll('[data-testid="turnstile-host"]').length,
    }))
    expect(fresh).toEqual({ turnstile: 'undefined', iframes: 0, host: 0 })

    // 既有 WebSocket 與遠端影像解碼在啟用模式照常。
    const popup = signed.waitForEvent('page')
    await page
      .locator('tbody tr')
      .filter({ hasText: targetName })
      .getByRole('link', { name: /^連線到「/ })
      .click()
    const consolePage = await popup
    await expect(consolePage.getByTestId('console-verified')).toBeVisible({ timeout: 45000 })
    await waitForClock(consolePage)
    await consolePage.getByTestId('console-end').click()
    await expect(consolePage.getByTestId('console-phase')).toHaveText('連線已取消／關閉')
    await consolePage.close()
    expect(cloudflare).toEqual([])

    // 登出：遠端撤銷後整頁前往登入文件。
    await logoutUi(page)
    await page.waitForURL((url) => url.pathname === base + '/login')
    await expect.poll(() => documentKind(page)).toBe('login')
    expect((await signed.cookies()).some((cookie) => cookie.name === 'rdweb_refresh')).toBe(false)

    // 匿名深連結：整頁前往登入文件；驗證服務不可用時拒絕登入，不建立工作階段也不自動重送。
    const anonymous = await browser.newContext()
    try {
      const requested: string[] = []
      await anonymous.route(turnstileOrigin + '/**', (route) => {
        requested.push(route.request().url())
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeTurnstile })
      })
      const login = await anonymous.newPage()
      await login.goto(base + '/targets')
      await login.waitForURL((url) => url.pathname === base + '/login')
      expect(new URL(login.url()).searchParams.get('next')).toBe('targets')
      expect(await documentKind(login)).toBe('login')
      await login.locator('[data-fake-turnstile]').click()
      await login.getByLabel('帳號', { exact: true }).fill(fixture.user.username)
      await fillPrivate(login.getByLabel('密碼', { exact: true }), password)
      const attempt = login.waitForResponse((response) =>
        response.url().endsWith('/api/v1/auth/login'),
      )
      await login.getByRole('button', { name: '登入', exact: true }).click()
      const response = await attempt
      expect(response.status()).toBe(503)
      expect(((await response.json()) as { code: string }).code).toBe('turnstile_unavailable')
      expect(Object.keys(response.request().postDataJSON() as object).sort()).toEqual([
        'password',
        'turnstile_token',
        'username',
      ])
      await expect(login.getByRole('alert')).toContainText('驗證服務暫時無法使用')
      expect(requested.map((url) => new URL(url).pathname)).toEqual(['/turnstile/v0/api.js'])
      expect((await anonymous.cookies()).some((cookie) => cookie.name === 'rdweb_refresh')).toBe(
        false,
      )
    } finally {
      await anonymous.close()
    }

    // 容器環境、掛載與 log 不含秘密；web 不掛載 Turnstile 秘密。
    const services = mode === 'single' ? ['rdweb'] : ['backend', 'web']
    for (const service of services) {
      const container = compose(['ps', '-q', service])
      const inspected = execFileSync(
        'docker',
        ['inspect', '--format', '{{json .Config.Env}} {{json .Mounts}}', container],
        { encoding: 'utf8' },
      )
      expect(inspected.includes(secret)).toBe(false)
      if (service === 'web') expect(inspected.includes('turnstile_secret_key')).toBe(false)
    }
    const logs = compose(['logs', '--no-color', ...services])
    expect(logs.includes(secret)).toBe(false)
    expect(logs.includes('e2e-fake-token-')).toBe(false)
  } finally {
    await signed.close()
    await fixture.context.dispose()
    switchTurnstile(false)
  }

  // 回復停用：登入路由回到主控台文件與原 CSP。
  for (const path of paths) {
    const after = await documentHeaders(request, path)
    expect(after.csp).toEqual(before[path]!.csp)
    expect(after.others).toEqual(before[path]!.others)
  }
  expect((await documentHeaders(request, '/login')).body).toContain('assets/index-')
  expect((await documentHeaders(request, '/login.html')).status).toBe(404)
})
