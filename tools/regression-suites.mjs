import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const BASES = ['/', '/rdweb', '/a/b/c']
const MODES = ['preserve', 'strip']
const RUNNERS = 'bash frontend/e2e/scripts/'
const LINUX = { platform: 'Linux X11', version: 'RustDesk 1.5.0', kind: '隔離整合' }
const WINDOWS = { platform: 'Windows 11', version: 'RustDesk 1.5.1', kind: '真機' }
const EDGE = '/opt/microsoft/msedge/msedge'

// 正式部署逐組執行 runner，任一組失敗仍可得知其餘組合的結果。
// 部署 runner 依階段略過不適用的案例，略過數照列但不視為漏跑。
function deployments(name, script, variable) {
  return BASES.flatMap((base) =>
    MODES.map((mode) => ({
      ...LINUX,
      id: `deploy/${name}:${base}+${mode}`,
      browser: 'Chromium',
      env: { [variable + '_BASES']: base, [variable + '_MODES']: mode },
      command: RUNNERS + script,
      skips: true,
    })),
  )
}

// 固定單一路徑的重連 runner 參數；runner 會拒絕範圍不符的呼叫。
const RECONNECT = {
  RDWEB_INPUT_PLATFORMS: 'linux',
  RDWEB_INPUT_CHANNELS: 'chromium',
  RDWEB_B3_BASES: '/rdweb',
  RDWEB_B3_MODES: 'preserve',
}

// 輸入與重連共用同一組平台、瀏覽器與代表路徑參數；瀏覽器分列，不以 Chromium 代替 Edge。
function interactions(target, platform) {
  return [
    ['Chromium', 'chromium'],
    ['Microsoft Edge', 'msedge'],
  ].flatMap(([browser, channel]) =>
    ['input', 'reconnect'].map((area) => ({
      ...target,
      id: `compat/${platform}/${channel}/${area}`,
      browser,
      env: {
        RDWEB_INPUT_PLATFORMS: platform,
        RDWEB_INPUT_CHANNELS: channel,
        RDWEB_B3_BASES: '/a/b/c',
        RDWEB_B3_MODES: 'preserve',
      },
      command: `${RUNNERS}test-m3b3-${area}.sh`,
      requires: [
        ...(platform === 'windows' ? ['windows-runtime'] : []),
        ...(channel === 'msedge' ? ['msedge'] : []),
      ],
    })),
  )
}

// 套件只展開既有 runner，各 runner 仍可單獨執行。
export const SUITES = {
  daily: {
    note: '只驗公開 UI 與 /a/b/c + preserve 代表路徑，不代表完整部署矩陣。',
    cases: [
      {
        id: 'daily/ui',
        platform: 'Linux',
        version: '不連受控端',
        browser: 'Chromium',
        kind: '模擬',
        env: {},
        command:
          '(cd frontend && corepack pnpm exec vite build --config e2e/config/vite.ui.config.ts && corepack pnpm exec playwright test --config e2e/config/playwright.ui.config.ts)',
      },
      {
        id: 'daily/management:/a/b/c+preserve',
        platform: 'Linux',
        version: '不連受控端',
        browser: 'Chromium',
        kind: '隔離整合',
        env: { RDWEB_E2E_MATRIX: 'ui-targeted' },
        command: RUNNERS + 'test-subpaths.sh',
      },
    ],
  },
  deploy: {
    note: '兩容器與單容器各六組，另含單容器監督行為；需要 Docker 與免密碼 sudo。',
    cases: [
      ...deployments('split', 'test-m4-deploy.sh', 'RDWEB_M4'),
      {
        id: 'deploy/single/supervise',
        platform: 'Linux',
        version: '不連受控端',
        browser: '不使用',
        kind: '隔離整合',
        env: {},
        command:
          'docker build -f deploy/single/Dockerfile.single -t rdweb-single:local . && RDWEB_SINGLE_IMAGE=rdweb-single:local node --test --test-timeout=300000 tools/test-single-supervise.mjs',
      },
      ...deployments('single', 'test-single-deploy.sh', 'RDWEB_SINGLE'),
    ],
  },
  longrun: {
    note: '固定在 /rdweb + preserve；只判定行為，效能須另以 tools/performance.mjs 同條件比較。',
    cases: [
      ...['security', 'longrun', 'ingress'].map((area) => ({
        ...LINUX,
        id: `longrun/reconnect-${area}`,
        browser: 'Chromium',
        env: RECONNECT,
        command: `${RUNNERS}test-m3b3-reconnect-${area}.sh`,
      })),
      {
        ...LINUX,
        id: 'longrun/reliability',
        browser: 'Chromium',
        env: { RDWEB_RELIABILITY_PLATFORM: 'linux', ...RECONNECT },
        command: RUNNERS + 'test-m3b3-reliability.sh',
      },
    ],
  },
  compat: {
    note: '現有受控端與瀏覽器組合；契約檢查只確認 Windows 工具，不能代替真機結果。',
    cases: [
      {
        ...LINUX,
        id: 'compat/linux/chromium/login',
        browser: 'Chromium',
        env: { RDWEB_B1_BASES: '/a/b/c', RDWEB_B1_MODES: 'preserve' },
        command: RUNNERS + 'test-m3b1-login.sh',
      },
      ...['chromium', 'msedge'].map((channel) => ({
        ...LINUX,
        id: `compat/linux/${channel}/video`,
        browser: channel === 'msedge' ? 'Microsoft Edge' : 'Chromium',
        env: {
          RDWEB_VIDEO_CHANNEL: channel,
          RDWEB_B2_BASES: '/a/b/c',
          RDWEB_B2_MODES: 'preserve',
        },
        command: RUNNERS + 'test-m3b2-video.sh',
        requires: channel === 'msedge' ? ['msedge'] : [],
      })),
      ...interactions(LINUX, 'linux'),
      {
        ...LINUX,
        id: 'compat/linux/chromium/revocation',
        browser: 'Chromium',
        env: RECONNECT,
        command: RUNNERS + 'test-m3b3-reconnect-security.sh',
      },
      {
        id: 'compat/windows/contract',
        platform: 'Linux',
        version: '不連受控端',
        browser: '不使用',
        kind: '契約',
        env: {},
        command:
          'node --test frontend/e2e/scripts/test-windows-host-encoding.mjs frontend/e2e/scripts/test-windows-host-watchdog.mjs frontend/e2e/scripts/test-windows-editor-geometry.mjs',
      },
      ...interactions(WINDOWS, 'windows'),
    ],
  },
}

const LABELS = { passed: '通過', failed: '失敗', blocked: '阻塞', 'not-run': '未執行' }

// 只接受自有名稱，避免繼承屬性或拼錯的套件被當成空集合通過。
export function expandSuite(name) {
  if (!Object.hasOwn(SUITES, name)) throw new Error('未知的回歸套件。')
  return SUITES[name].cases
}

// 清除呼叫端遺留的矩陣變數，避免範圍被縮小；Windows 設定只交給真機組合。
export function caseEnvironment(item, env) {
  const kept = Object.entries(env).filter(
    ([key]) =>
      (!key.startsWith('RDWEB_') && !['APP_BASE_PATH', 'PREFIX_MODE'].includes(key)) ||
      (item.kind === '真機' && key.startsWith('RDWEB_WINDOWS_')),
  )
  return { ...Object.fromEntries(kept), ...item.env }
}

// 啟動前可判定的缺件；原因只用固定文字，不帶出設定值。其餘前置由 runner 以退出碼 2 回報。
export async function blockedReason(item, env) {
  if (item.kind === '真機' && env.CI) return '共用 CI 不啟動真機'
  if (item.requires?.includes('msedge') && !existsSync(EDGE)) return '未安裝 Microsoft Edge'
  if (item.requires?.includes('windows-runtime')) {
    const { readWindowsRuntime } = await import('../frontend/e2e/real/windows-runtime.ts')
    try {
      readWindowsRuntime(env)
    } catch {
      return '未提供有效的 Windows runtime'
    }
  }
  return null
}

// 執行單一組合並即時轉送輸出；取消時等 runner 自行清理，不留下它啟動的容器。
export function executeCase(
  item,
  { env = process.env, write = (chunk) => process.stdout.write(chunk) } = {},
) {
  return new Promise((done) => {
    const child = spawn('bash', ['-c', item.command], {
      env: caseEnvironment(item, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    // 終端機的 Ctrl+C 已送達整個程序群組，只需轉送 SIGTERM。
    const terminate = () => child.kill('SIGTERM')
    process.on('SIGTERM', terminate)
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => {
        output += chunk
        write(chunk)
      })
    }
    // 無法啟動時只有 error 而沒有 close，以失敗計。
    const finish = (code) => {
      process.off('SIGTERM', terminate)
      done({ code, output })
    }
    child.once('error', () => finish(null))
    child.once('close', finish)
  })
}

// 加總 Playwright 與 node:test 摘要中的案例數。
function count(output, playwright, node) {
  const pattern = new RegExp(`^(?: +(\\d+) ${playwright}\\b|(?:ℹ|#) ${node} (\\d+))`, 'gm')
  return Array.from(output.matchAll(pattern)).reduce(
    (sum, match) => sum + Number(match[1] ?? match[2]),
    0,
  )
}

// 退出碼 0 仍須有案例真正通過；沒有案例或非預期略過都算漏跑。
export function classify(item, { code, output }) {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, '')
  const passed = count(plain, 'passed', 'pass')
  const skipped = count(plain, 'skipped', 'skipped')
  const detail = `通過 ${passed} 項、略過 ${skipped} 項、退出碼 ${code}`
  if (code === 2) return { status: 'blocked', detail: `runner 前置不符（${detail}）` }
  if (code !== 0) return { status: 'failed', detail }
  // Playwright 摘要的略過數後面緊接通過數；缺少時代表該次執行全部略過。
  const idle = /^ +\d+ skipped\n(?! +\d+ passed)/m.test(plain)
  if (!passed || idle || (skipped && !item.skips)) return { status: 'not-run', detail }
  return { status: 'passed', detail }
}

// 依序執行，共用連接埠與 Docker stack 的組合不可平行；中斷後不再啟動其餘組合。
export async function runSuite(cases, { execute, blocked, stopped = () => false }) {
  const results = []
  for (const item of cases) {
    if (stopped()) break
    const reason = await blocked(item)
    const result = reason
      ? { status: 'blocked', detail: reason }
      : classify(item, await execute(item))
    results.push({ id: item.id, ...result })
  }
  return results
}

// 逐一比對預期清單；缺席的組合列為未執行，重複或清單外的結果代表對帳錯誤。
export function reconcile(cases, results) {
  const byId = new Map(results.map((result) => [result.id, result]))
  if (
    byId.size !== results.length ||
    results.some((result) => !cases.some((item) => item.id === result.id))
  )
    throw new Error('回歸結果與預期清單不符。')
  return cases.map((item) => ({
    ...item,
    ...(byId.get(item.id) ?? { status: 'not-run', detail: '沒有結果' }),
  }))
}

// 0 全部通過、1 有失敗、3 沒有失敗但有阻塞或漏跑；空清單不算通過。
export function exitCode(rows) {
  if (rows.some((row) => row.status === 'failed')) return 1
  return rows.length && rows.every((row) => row.status === 'passed') ? 0 : 3
}

// 預覽與結果共用同一列格式，環境差異一律可見。
function describe(item) {
  return `${item.id}｜${item.platform}｜${item.version}｜${item.browser}｜${item.kind}`
}

// 參數錯誤在啟動任何環境前結束；預覽不執行也不判定結果。
async function main(args) {
  const [name, option, ...rest] = args
  if (
    !Object.hasOwn(SUITES, name ?? '') ||
    rest.length ||
    ![undefined, '--dry-run'].includes(option)
  ) {
    console.error(
      `用法：node tools/regression-suites.mjs <${Object.keys(SUITES).join('|')}> [--dry-run]`,
    )
    process.exitCode = 2
    return
  }
  const { cases, note } = SUITES[name]
  console.log(`${name}：${note}`)
  if (option) {
    for (const item of cases) {
      const env = Object.entries(item.env).map(([key, value]) => `${key}='${value}' `)
      console.log(`${describe(item)}\n  ${env.join('')}${item.command}`)
    }
    console.log(`預覽 ${cases.length} 組，未執行。`)
    return
  }
  if (cases.some((item) => item.kind === '真機'))
    console.log('真機執行前請依 frontend/e2e/README.md 核對記事本設定、座標與獨占條件。')
  let interrupted = false
  // 只記錄中斷並等目前組合清理完，不直接結束本程序。
  const stop = () => (interrupted = true)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const rows = reconcile(
    cases,
    await runSuite(cases, {
      execute: (item) => {
        console.log(`\n=== ${describe(item)}`)
        return executeCase(item)
      },
      blocked: (item) => blockedReason(item, process.env),
      stopped: () => interrupted,
    }),
  )
  console.log(`\n${name} 結果`)
  for (const row of rows) console.log(`${describe(row)}：${LABELS[row.status]}（${row.detail}）`)
  process.exitCode = interrupted ? 130 : exitCode(rows)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2))
