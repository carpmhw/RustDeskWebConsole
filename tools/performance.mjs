import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { cpus, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const USAGE = `用法：
  node tools/performance.mjs idle --deployment single|split [--seconds 300]
  node tools/performance.mjs video [--resolution 1280x720|1920x1080|3840x2160] [--transport tcp|ws]
      [--mode first-frame|endurance|cycles] [--samples N] [--minutes N] [--users 1|2|4 | --tabs 1|2|4 | --rtt MS | --mbps N]
  node tools/performance.mjs query [--samples 20]
  node tools/performance.mjs bundle
  node tools/performance.mjs compare --baseline A,B,C --candidate D,E,F [--vary users|tabs|rttMs|mbps]
  量測情境皆可加 --source 目錄（預設目前儲存庫）與 --output 檔案（預設 artifacts/performance/）。`

// 退出碼固定分類：0 完成、1 失敗或中斷、2 參數錯誤、3 環境阻塞、4 不可比較或樣本不足。
const EXIT = { passed: 0, failed: 1, interrupted: 1, blocked: 3 }
const MINIMUM_ROUNDS = 3
const MINIMUM_TIMING_SAMPLES = 20
const VARIABLES = ['users', 'tabs', 'rttMs', 'mbps']
export const FULL_MINUTES = 480
export const FULL_CYCLES = 100
const ENVIRONMENT = [
  'cpu',
  'cores',
  'memoryGiB',
  'docker',
  'node',
  'dotnet',
  'browser',
  'peer',
  'codec',
]
const LOAD = [
  'deployment',
  'seconds',
  'mode',
  'resolution',
  'transport',
  'content',
  'minutes',
  'targets',
  'audits',
  'entry',
  ...VARIABLES,
]
const UNITS = ['ms', 'percent', 'MiB', 'fps', 'mbps', 'bytes', 'count', 'seconds']

// 帶固定分類的中止；原生例外文字可能含路徑或命令，不進報告。
class Stop extends Error {
  constructor(status, reason) {
    super(reason)
    this.status = status
    this.reason = reason
  }
}

// 偶數筆取中間兩筆平均。
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length / 2
  return sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2
}

// 採最近秩，不內插出沒有實際量到的值。
export function percentile95(values) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]
}

// 缺值或非數字代表量測錯誤，直接拒絕；沒有樣本時為 null，不以零代替未知。
// value 是該輪代表值，預設中位數；CPU 等整段平均更準確的指標由情境提供。
export function summarize({ unit, kind, samples, failures, value }) {
  // 有效樣本為有限的非負數字。
  const valid = (number) => typeof number === 'number' && Number.isFinite(number) && number >= 0
  if (
    !UNITS.includes(unit) ||
    !['timing', 'sampled', 'exact'].includes(kind) ||
    !Array.isArray(samples) ||
    !samples.every(valid) ||
    !Number.isInteger(failures) ||
    failures < 0 ||
    (value !== undefined && !valid(value))
  )
    throw new Error('量測樣本無效')
  const count = samples.length
  const middle = count ? median(samples) : null
  return {
    unit,
    kind,
    count,
    failures,
    value: value ?? middle,
    median: middle,
    p95: count ? percentile95(samples) : null,
    min: count ? Math.min(...samples) : null,
    max: count ? Math.max(...samples) : null,
  }
}

// 只重建允許欄位；呼叫端夾帶的其他內容不會寫入，字串另拒絕網址、信箱與多行文字。
export function createReport(input) {
  // 依白名單重建一層欄位，數字與字串以外的值一律拒絕。
  const pick = (names, source = {}) =>
    Object.fromEntries(
      names
        .filter((name) => source[name] !== undefined)
        .map((name) => {
          const value = source[name]
          const safe =
            typeof value === 'number'
              ? Number.isFinite(value)
              : typeof value === 'string' &&
                /^[\w .,:+/()-]{1,100}$/.test(value) &&
                !value.includes('//')
          if (!safe) throw new Error('報告欄位無效：' + name)
          return [name, value]
        }),
    )
  const codes = [input.reason, ...(input.notes ?? []), ...Object.keys(input.metrics ?? {})]
  if (
    !['idle', 'video', 'query', 'bundle'].includes(input.scenario) ||
    !Object.hasOwn(EXIT, input.status) ||
    !/^[a-f0-9]{40}$/.test(input.revision) ||
    typeof input.modified !== 'boolean' ||
    codes.some((code) => code !== undefined && !/^[a-z0-9_]{1,64}$/.test(code))
  )
    throw new Error('報告欄位無效')
  const metrics = Object.fromEntries(
    Object.entries(input.metrics ?? {}).map(([name, metric]) => {
      summarize(metric)
      const { unit, kind, samples, failures, value } = metric
      return [name, { unit, kind, samples, failures, ...(value === undefined ? {} : { value }) }]
    }),
  )
  return {
    schema: 1,
    scenario: input.scenario,
    revision: input.revision,
    modified: input.modified,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    environment: pick(ENVIRONMENT, input.environment),
    load: pick(LOAD, input.load),
    notes: [...(input.notes ?? [])],
    metrics,
  }
}

// 先排除失敗與條件不符，再逐項判定；不可比較時不輸出任何結論。
// vary 是進階實驗明示的唯一負載變因，其餘條件仍須一致。
export function compareReports(baseline, candidate, vary) {
  const all = [...baseline, ...candidate]
  const broken = all.filter((report) => report.status !== 'passed')
  if (!all.length || broken.length)
    return { status: 'unusable', reasons: broken.map((report) => report.reason ?? report.status) }
  const fields = new Set()
  // 比較單一條件；同側的變因也必須一致，才能把各輪合併。
  const same = (name, read, reports) => {
    if (reports.some((report) => read(report) !== read(reports[0]))) fields.add(name)
  }
  same('scenario', (report) => report.scenario, all)
  for (const side of [baseline, candidate]) {
    same('revision', (report) => report.revision, side)
    same('modified', (report) => report.modified, side)
    if (vary) same('load.' + vary, (report) => report.load[vary], side)
  }
  for (const name of ENVIRONMENT)
    same('environment.' + name, (report) => report.environment[name], all)
  for (const name of LOAD)
    if (name !== vary) same('load.' + name, (report) => report.load[name], all)
  if (fields.size) return { status: 'not_comparable', fields: [...fields] }

  const names = [...new Set(all.flatMap((report) => Object.keys(report.metrics)))]
  const metrics = {}
  const missing = []
  for (const name of names) {
    if (!all.every((report) => report.metrics[name])) {
      missing.push(name)
      continue
    }
    const { unit, kind } = all[0].metrics[name]
    // 產物大小逐次建置即為一輪；其他指標每份報告為一輪。
    const [before, after] = [baseline, candidate].map((side) => {
      const summaries = side.map((report) => summarize(report.metrics[name]))
      const pooled = side.flatMap((report) => report.metrics[name].samples)
      return {
        values: kind === 'exact' ? pooled : summaries.map((summary) => summary.value),
        count: summaries.reduce((sum, summary) => sum + summary.count, 0),
        failures: summaries.reduce((sum, summary) => sum + summary.failures, 0),
        median: pooled.length ? median(pooled) : null,
        p95: pooled.length ? percentile95(pooled) : null,
      }
    })
    const enough =
      before.values.length >= MINIMUM_ROUNDS &&
      before.values.length === after.values.length &&
      [before, after].every(
        (side) =>
          !side.values.includes(null) &&
          (kind !== 'timing' || side.count >= MINIMUM_TIMING_SAMPLES),
      )
    let verdict = 'insufficient'
    if (after.failures > before.failures) verdict = 'failures_increased'
    else if (enough) {
      const differences = after.values.map((value, index) => value - before.values[index])
      const noise = Math.max(...before.values) - Math.min(...before.values)
      const consistent = differences.every(
        (value) => value !== 0 && Math.sign(value) === Math.sign(differences[0]),
      )
      if (!consistent || Math.abs(median(differences)) <= noise) verdict = 'no_stable_difference'
      else
        verdict = differences[0] < 0 === !['fps', 'mbps'].includes(unit) ? 'improved' : 'regressed'
    }
    metrics[name] = { unit, baseline: before, candidate: after, verdict }
  }
  const judged = Object.values(metrics).some((metric) => metric.verdict !== 'insufficient')
  return { status: judged ? 'comparable' : 'insufficient', metrics, missing }
}

// 沿 manifest 走訪靜態 import 與 CSS；以實際檔案去重，動態載入不屬首頁入口成本。
export function entrySizes(directory, manifest, entry) {
  if (!manifest[entry]) throw new Error('找不到前端入口')
  const visited = new Set()
  const files = new Set([entry])
  const pending = [entry]
  while (pending.length) {
    const key = pending.pop()
    if (visited.has(key)) continue
    visited.add(key)
    const chunk = manifest[key]
    files.add(chunk.file)
    for (const style of chunk.css ?? []) files.add(style)
    pending.push(...(chunk.imports ?? []))
  }
  const sizes = [...files].map((file) => {
    const content = readFileSync(join(directory, file))
    return [content.length, gzipSync(content, { level: 9 }).length]
  })
  return {
    files: files.size,
    raw: sizes.reduce((sum, [raw]) => sum + raw, 0),
    gzip: sizes.reduce((sum, [, gzip]) => sum + gzip, 0),
  }
}

// 所有參數採白名單並補上預設；同一次影像實驗只允許改變一個負載因素。
export function parseArguments(argv) {
  // 所有參數錯誤共用同一份用法說明。
  const fail = () => {
    throw new Error(USAGE)
  }
  // 有界整數。
  const integer = (minimum, maximum) => (text) => {
    if (!/^\d{1,5}$/.test(text) || Number(text) < minimum || Number(text) > maximum) fail()
    return Number(text)
  }
  // 固定選項；保留選項原本的型別。
  const choice =
    (...values) =>
    (text) =>
      values.map(String).includes(text) ? values.find((value) => String(value) === text) : fail()
  // 非空字串。
  const text = (value) => value || fail()
  const common = { source: [text, process.cwd()], output: [text, undefined] }
  const scenarios = {
    idle: {
      ...common,
      deployment: [choice('single', 'split')],
      seconds: [integer(300, 3600), 300],
    },
    video: {
      ...common,
      resolution: [choice('1280x720', '1920x1080', '3840x2160'), '1920x1080'],
      transport: [choice('tcp', 'ws'), 'tcp'],
      mode: [choice('first-frame', 'endurance', 'cycles'), 'first-frame'],
      samples: [integer(1, FULL_CYCLES), undefined],
      minutes: [integer(1, FULL_MINUTES), FULL_MINUTES],
      users: [choice(1, 2, 4), 1],
      tabs: [choice(1, 2, 4), 1],
      rtt: [integer(0, 1000), 0],
      mbps: [integer(0, 1000), 0],
    },
    query: { ...common, samples: [integer(1, 1000), 20] },
    bundle: common,
    compare: { baseline: [text], candidate: [text], vary: [choice(...VARIABLES), undefined] },
  }
  const [scenario, ...rest] = argv
  if (!Object.hasOwn(scenarios, scenario ?? '')) fail()
  const definitions = scenarios[scenario]
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index].replace(/^--/, '')
    if (!rest[index].startsWith('--') || !Object.hasOwn(definitions, name) || name in options)
      fail()
    options[name] = definitions[name][0](rest[index + 1] ?? '')
  }
  for (const [name, definition] of Object.entries(definitions)) {
    if (name in options) continue
    // 沒有預設值的選項為必要參數。
    if (definition.length === 1) fail()
    options[name] = definition[1]
  }
  if (scenario === 'video') {
    options.samples ??= options.mode === 'cycles' ? FULL_CYCLES : 7
    const changed = [options.users > 1, options.tabs > 1, options.rtt > 0, options.mbps > 0]
    const count = changed.filter(Boolean).length
    if (count > 1 || (count && options.mode !== 'first-frame')) fail()
  }
  return { scenario, options }
}

// 執行外部工具；失敗只留下固定分類，標準錯誤可能含路徑或設定，不帶進報告。
function run(status, reason, command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    })
  } catch {
    throw new Stop(status, reason)
  }
}

// 直接讀 cgroup v2，不受 docker stats 取樣與四捨五入影響；記憶體扣除可回收的檔案快取。
export function containerUsage(id) {
  const root = [
    `/sys/fs/cgroup/system.slice/docker-${id}.scope`,
    `/sys/fs/cgroup/docker/${id}`,
  ].find(existsSync)
  if (!root) throw new Stop('blocked', 'cgroup_unavailable')
  // 讀取 cgroup 鍵值檔中的單一數字。
  const field = (file, name) =>
    Number(readFileSync(join(root, file), 'utf8').match(new RegExp(`^${name} (\\d+)$`, 'm'))[1])
  return {
    cpuUs: field('cpu.stat', 'usage_usec'),
    memoryMiB:
      (Number(readFileSync(join(root, 'memory.current'), 'utf8')) -
        field('memory.stat', 'inactive_file')) /
      1048576,
  }
}

// 宿主整體忙碌時間（USER_HZ 為 100），用來判斷其他工作是否污染量測。
export function hostBusyUs() {
  const values = readFileSync('/proc/stat', 'utf8').split('\n', 1)[0].trim().split(/\s+/).slice(1)
  const [user, nice, system, , , irq, softirq, steal] = values.map(Number)
  return (user + nice + system + irq + softirq + steal) * 10000
}

// 取得待測程式版本；只有會影響產品的路徑變更才標示 modified。
function describeSource(source) {
  // 在待測來源執行唯讀 git 查詢。
  const git = (...args) => run('blocked', 'source_unavailable', 'git', ['-C', source, ...args])
  return {
    revision: git('rev-parse', 'HEAD').trim(),
    modified:
      git(
        ...['status', '--porcelain', '--', 'src/RdWeb.Api', 'frontend/src', 'deploy'],
        ...['frontend/package.json', 'frontend/pnpm-lock.yaml', 'frontend/vite.config.ts'],
      ) !== '',
  }
}

// 匿名主機條件：只取規格，不含主機名稱、帳號或位址。
function hostEnvironment() {
  return {
    cpu: cpus()[0]
      .model.replace(/[^\w .,:+/()-]/g, ' ')
      .trim(),
    cores: cpus().length,
    memoryGiB: Math.round(totalmem() / 1073741824),
    node: process.version,
  }
}

// 容器情境共用的前置檢查；缺少 Docker 時整個情境為阻塞。
function dockerVersion() {
  return run('blocked', 'docker_unavailable', 'docker', [
    ...['version', '--format', '{{.Server.Version}}'],
  ]).trim()
}

// 以正式 compose 建立隔離的無人使用部署，預熱後逐容器量測。
// 使用獨立專案、子網、映像標籤與 runner 擁有的資料目錄，不碰正式或其他測試的資源。
async function idle(options, work, signal) {
  const docker = dockerVersion()
  run('blocked', 'sudo_unavailable', 'sudo', ['-n', 'true'])
  const { revision } = describeSource(options.source)
  const single = options.deployment === 'single'
  const services = single ? ['rdweb'] : ['backend', 'web']
  const project = 'rdweb-perf-idle'
  const owned = run('blocked', 'docker_unavailable', 'docker', [
    ...['ps', '--all', '--quiet', '--filter', 'label=com.docker.compose.project=' + project],
  ])
  if (owned) throw new Stop('blocked', 'project_in_use')
  const directory = join(options.source, 'deploy', single ? 'single' : 'prod')
  run('blocked', 'secrets_unavailable', 'sudo', [
    // 本情境不登入，一次性密碼只隨輸出丟棄。
    ...[
      '-n',
      'sh',
      join(directory, 'gen-secrets.sh'),
      '--generate-password',
      join(work, 'secrets'),
    ],
  ])
  // 後端啟動時會收緊資料目錄權限，目錄必須屬於容器的 app 使用者。
  run('blocked', 'sudo_unavailable', 'sudo', [
    ...['-n', 'install', '-d', '-o', '1654', '-g', '1654', '-m', '0700', join(work, 'data')],
  ])
  writeFileSync(
    join(work, 'perf.conf'),
    [
      'APP_PUBLIC_URL=https://perf.invalid/',
      'APP_BASE_PATH=/',
      'OUTER_PROXY_ADDRESSES=172.31.83.10',
      'RDWEB_BIND=127.0.0.1:18083',
      'RDWEB_SUBNET=172.31.83.0/24',
      'RDWEB_WEB_ADDRESS=172.31.83.250',
      'RDWEB_SECRETS_DIR=' + join(work, 'secrets'),
    ].join('\n'),
  )
  // 各版本使用專屬映像標籤，不覆寫正式或其他測試的映像。
  const tag = (service) => `rdweb-perf-${service}:${revision.slice(0, 12)}`
  writeFileSync(
    join(work, 'override.json'),
    JSON.stringify({
      services: Object.fromEntries(
        services.map((service, index) => [
          service,
          {
            image: tag(service),
            ...(index === 0
              ? { volumes: [{ type: 'bind', source: join(work, 'data'), target: '/app/data' }] }
              : {}),
          },
        ]),
      ),
    }),
  )
  // 固定專案與設定檔的 compose 呼叫。
  const compose = (reason, ...args) =>
    run('blocked', reason, 'docker', [
      ...['compose', '-p', project, '-f', join(directory, 'compose.yml')],
      ...['-f', join(work, 'override.json'), '--env-file', join(work, 'perf.conf'), ...args],
    ])
  try {
    compose('build_failed', 'build')
    compose('deployment_unhealthy', 'up', '-d', '--wait', '--wait-timeout', '180')
    const containers = services.map((service) => ({
      service,
      id: compose('container_unavailable', 'ps', '--quiet', service).trim(),
    }))
    // 健康檢查只保留最近五筆，須在期間內持續收集開始時間與結果。
    const probes = new Map()
    // 收集預熱後開始的健康檢查結果。
    const collect = (since) => {
      for (const { service, id } of containers)
        for (const entry of JSON.parse(
          run('failed', 'container_unavailable', 'docker', [
            ...['inspect', '--format', '{{json .State.Health.Log}}', id],
          ]),
        ))
          if (Date.parse(entry.Start) >= since)
            probes.set(service + entry.Start, { service, ok: entry.ExitCode === 0 })
    }
    await delay(120000, undefined, { signal })
    const since = Date.now()
    // 同時讀取宿主與各容器的累計值。
    const read = () => ({
      at: performance.now(),
      host: hostBusyUs(),
      usage: containers.map(({ id }) => containerUsage(id)),
    })
    const first = read()
    const metrics = {}
    for (const service of services) {
      metrics[service + '_cpu'] = { unit: 'percent', kind: 'sampled', samples: [], failures: 0 }
      metrics[service + '_memory'] = { unit: 'MiB', kind: 'sampled', samples: [], failures: 0 }
    }
    metrics.host_other_cpu = { unit: 'percent', kind: 'sampled', samples: [], failures: 0 }
    // 某服務成功或失敗的健康檢查次數。
    const count = (service, ok) =>
      [...probes.values()].filter((probe) => probe.service === service && probe.ok === ok).length
    let previous = first
    // 時間與每個服務的五次健康週期都要滿足；健康檢查停擺時以兩倍時間為上限。
    while (
      performance.now() - first.at < options.seconds * 1000 ||
      services.some((service) => count(service, true) + count(service, false) < 5)
    ) {
      if (performance.now() - first.at > options.seconds * 2000)
        throw new Stop('failed', 'health_cycles_missing')
      await delay(5000, undefined, { signal })
      const current = read()
      const elapsedUs = (current.at - previous.at) * 1000
      let own = 0
      services.forEach((service, index) => {
        const used = current.usage[index].cpuUs - previous.usage[index].cpuUs
        own += used
        metrics[service + '_cpu'].samples.push((used / elapsedUs) * 100)
        metrics[service + '_memory'].samples.push(current.usage[index].memoryMiB)
      })
      const other = Math.max(0, current.host - previous.host - own)
      metrics.host_other_cpu.samples.push((other / elapsedUs) * 100)
      previous = current
      collect(since)
    }
    const totalUs = (previous.at - first.at) * 1000
    services.forEach((service, index) => {
      // CPU 以整段累計時間為代表值，避免短暫的健康檢查尖峰被中位數略過。
      const used = previous.usage[index].cpuUs - first.usage[index].cpuUs
      metrics[service + '_cpu'].value = (used / totalUs) * 100
      metrics[service + '_health'] = {
        unit: 'count',
        kind: 'sampled',
        samples: [count(service, true) + count(service, false)],
        failures: count(service, false),
      }
    })
    const failed = [...probes.values()].some((probe) => !probe.ok)
    return {
      status: failed ? 'failed' : 'passed',
      ...(failed ? { reason: 'health_check_failed' } : {}),
      environment: { docker },
      load: { deployment: options.deployment, seconds: options.seconds },
      metrics,
    }
  } finally {
    compose('cleanup_failed', 'down')
  }
}

// 交由 E2E runner 準備官方受控端並以真實畫面量測；沒有結果檔即代表 runtime 不可用。
async function video(options, work, signal) {
  const docker = dockerVersion()
  const result = join(work, 'video.json')
  const child = spawn('bash', ['frontend/e2e/scripts/run-performance-video.sh'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      RDWEB_PERF_RESULT: result,
      RDWEB_PERF_SOURCE: options.source,
      RDWEB_PERF_RESOLUTION: options.resolution,
      RDWEB_PERF_TRANSPORT: options.transport,
      RDWEB_PERF_MODE: options.mode,
      RDWEB_PERF_SAMPLES: String(options.samples),
      RDWEB_PERF_MINUTES: String(options.minutes),
      RDWEB_PERF_USERS: String(options.users),
      RDWEB_PERF_TABS: String(options.tabs),
      RDWEB_PERF_RTT: String(options.rtt),
      RDWEB_PERF_MBPS: String(options.mbps),
    },
  })
  // runner 自行清理容器，因此只轉送終止並等待它結束。
  const stop = () => child.kill('SIGTERM')
  signal.addEventListener('abort', stop)
  const code = await new Promise((done) => {
    child.once('error', () => done(1))
    child.once('exit', (value) => done(value ?? 1))
  })
  signal.removeEventListener('abort', stop)
  if (!existsSync(result)) throw new Stop('blocked', 'video_runtime_unavailable')
  const measured = JSON.parse(readFileSync(result, 'utf8'))
  // 主動停止會讓測試端以失敗收尾，仍以中斷分類；runner 清理失敗則不可列為通過。
  if (signal.aborted) Object.assign(measured, { status: 'interrupted', reason: 'signal' })
  else if (code !== 0 && measured.status === 'passed')
    Object.assign(measured, { status: 'failed', reason: 'runner_failed' })
  return {
    ...measured,
    environment: { docker, ...measured.environment },
    load: {
      mode: options.mode,
      resolution: options.resolution,
      transport: options.transport,
      content: 'xclock 1Hz + ico',
      ...(options.mode === 'endurance' ? { minutes: options.minutes } : {}),
      users: options.users,
      tabs: options.tabs,
      rttMs: options.rtt,
      mbps: options.mbps,
    },
  }
}

// 在暫存 SQLite 寫入固定規模的合成資料，以真實程序與 HTTP 驗證內容、權限後才採計耗時。
async function query(options, work, signal) {
  const targets = 1000
  const audits = 100000
  const favorites = 40
  const granted = 100
  const dotnet = run('blocked', 'dotnet_unavailable', 'dotnet', ['--version'], {
    cwd: options.source,
  }).trim()
  const api = join(options.source, 'src', 'RdWeb.Api')
  run('blocked', 'build_failed', 'dotnet', ['build', api, '-c', 'Release', '--nologo'], {
    cwd: options.source,
  })
  const port = await new Promise((done, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address()
      probe.close(() => done(free))
    })
  })
  const origin = 'http://127.0.0.1:' + port
  const database = join(work, 'data', 'app.db')
  const password = randomBytes(24).toString('base64')
  // 只傳入必要環境，避免呼叫端的 Redis 或正式設定混入量測。
  const server = spawn('dotnet', [join(api, 'bin', 'Release', 'net10.0', 'RdWeb.Api.dll')], {
    cwd: work,
    stdio: 'ignore',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...(process.env.DOTNET_ROOT ? { DOTNET_ROOT: process.env.DOTNET_ROOT } : {}),
      ASPNETCORE_ENVIRONMENT: 'Production',
      ASPNETCORE_URLS: origin,
      APP_PUBLIC_URL: origin,
      DATA_PATH: database,
      SECRET_KEY: randomBytes(32).toString('base64'),
      VAULT_KEY: randomBytes(32).toString('base64'),
      BOOTSTRAP_ADMIN_USERNAME: 'perf-admin',
      BOOTSTRAP_ADMIN_PASSWORD: password,
    },
  })
  const exited = new Promise((done) => server.once('exit', done))
  server.once('error', () => {})
  // 回應內容只在記憶體驗證；量測含讀完本文的時間。
  const call = async (path, token, body) => {
    const started = performance.now()
    const response = await fetch(origin + '/api/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Origin: origin,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const content = await response.text()
    const elapsed = performance.now() - started
    return { status: response.status, elapsed, json: content ? JSON.parse(content) : null }
  }
  try {
    let ready = false
    for (let attempt = 0; attempt < 120 && !ready; attempt++) {
      await delay(500, undefined, { signal })
      if (server.exitCode !== null) break
      ready = await call('health').then(
        ({ status }) => status === 200,
        () => false,
      )
    }
    if (!ready) throw new Stop('blocked', 'api_unavailable')
    // 帳號準備任一步失敗都不能繼續量測，否則權限驗證會變成未登入的假結果。
    const prepare = async (path, token, body) => {
      const response = await call(path, token, body)
      if (response.status >= 400) throw new Stop('failed', 'account_setup_failed')
      return response.json?.access_token
    }
    const admin = await prepare('auth/login', null, { username: 'perf-admin', password })
    // 操作員走正式建立與首次改密碼流程，權限驗證才等同實際帳號。
    const username = 'perf-operator'
    const initial = password + '-initial'
    await prepare('users', admin, { username, password: initial, role: 'operator' })
    const first = await prepare('auth/login', null, { username, password: initial })
    const change = { current_password: initial, new_password: password }
    const reader = await prepare('auth/password', first, change)
    await seedDatabase(database, { targets, audits, favorites, granted })

    // 固定名稱讓分頁內容可逐筆核對。
    const pad = (index) => 'perf-target-' + String(index).padStart(4, '0')
    const names = (items) => items.map((item) => item.name)
    const pageOf = (start) => Array.from({ length: 20 }, (_, index) => pad(start + index))
    const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right)
    // 稽核須由新到舊。
    const newest = (items) => items.every((item, i) => !i || items[i - 1].time >= item.time)
    // 每類查詢固定頁碼與身分；內容或權限不符即視為失敗，不採計其耗時。
    const cases = {
      targets_first: [
        'targets?page=1',
        admin,
        (body) => body.count === targets && equal(names(body.items), pageOf(0)),
      ],
      targets_last: [
        'targets?page=50',
        admin,
        (body) => body.count === targets && equal(names(body.items), pageOf(980)),
      ],
      targets_operator: [
        'targets?page=1',
        reader,
        (body) => body.count === granted && equal(names(body.items), pageOf(0)),
      ],
      workspace: [
        'me/workspace',
        admin,
        (body) =>
          body.visible_count === targets &&
          body.favorite_count === favorites &&
          body.favorites.items.length === 20 &&
          body.recent.length === 20,
      ],
      audit_week: [
        'audit?page=1',
        admin,
        // 合成稽核平均分布於 30 天，另容許本次登入等少量真實紀錄。
        (body) =>
          Math.abs(body.total - (audits * 7) / 30) <= 20 &&
          body.items.length === 50 &&
          newest(body.items),
      ],
      audit_filtered: [
        'audit?page=20&action=ConnectionStarted&result=Success',
        admin,
        (body) =>
          body.items.length === 50 &&
          newest(body.items) &&
          body.items.every((item) => item.action === 'ConnectionStarted'),
      ],
    }
    const notes = []
    const summary = await call('admin/operations/summary', admin)
    if (summary.status === 404) notes.push('operations_summary_not_available')
    else
      cases.operations_summary = [
        'admin/operations/summary',
        admin,
        (body) =>
          body.target_count === targets &&
          body.buckets.length === 7 &&
          body.events.length === 5 &&
          body.buckets.every((bucket) => bucket.connections_started > 0),
      ]
    for (const [path, token, expected] of [
      ['targets', undefined, 401],
      ['audit', reader, 403],
      ...(notes.length ? [] : [['admin/operations/summary', reader, 403]]),
    ])
      if ((await call(path, token)).status !== expected)
        throw new Stop('failed', 'query_permission_mismatch')
    const metrics = {}
    for (const name of Object.keys(cases))
      metrics[name] = { unit: 'ms', kind: 'timing', samples: [], failures: 0 }
    // 前五輪只預熱；各查詢交錯執行，避免單一時段的干擾集中在同一類。
    for (let round = -5; round < options.samples; round++)
      for (const [name, [path, token, valid]] of Object.entries(cases)) {
        signal.throwIfAborted()
        const response = await call(path, token)
        if (response.status !== 200 || !valid(response.json)) metrics[name].failures++
        else if (round >= 0) metrics[name].samples.push(response.elapsed)
      }
    metrics.database_size = {
      unit: 'MiB',
      kind: 'sampled',
      samples: [statSync(database).size / 1048576],
      failures: 0,
    }
    const failed = Object.values(metrics).some((metric) => metric.failures)
    return {
      status: failed ? 'failed' : 'passed',
      ...(failed ? { reason: 'query_content_mismatch' } : {}),
      environment: { dotnet },
      load: { targets, audits },
      notes,
      metrics,
    }
  } finally {
    if (server.exitCode === null && server.pid) {
      server.kill('SIGTERM')
      await exited
    }
  }
}

// 直接寫入固定且可重現的合成資料；識別與時間格式沿用 EF Core 對 SQLite 的文字格式。
async function seedDatabase(path, { targets, audits, favorites, granted }) {
  const { DatabaseSync } = await import('node:sqlite')
  // 後端仍在執行並可能寫入，第一個讀取就要能等待鎖。
  const database = new DatabaseSync(path, { timeout: 10000 })
  try {
    const now = Date.now()
    // 距今指定毫秒數的 UTC 時間文字。
    const stamp = (offset) =>
      new Date(now - offset).toISOString().replace('T', ' ').replace('Z', '0000')
    const id = () => randomUUID().toUpperCase()
    // 讀回正式流程建立的帳號識別。
    const user = (name) => database.prepare('SELECT id FROM users WHERE username = ?').get(name).id
    const [admin, operator] = [user('perf-admin'), user('perf-operator')]
    // 以具名欄位新增一列；表名與欄名皆為程式內固定值。
    const insert = (table, row) =>
      database
        .prepare(
          `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
            .map(() => '?')
            .join(', ')})`,
        )
        .run(...Object.values(row))
    // 所有實體共用的欄位。
    const base = () => ({ id: id(), created_at: stamp(0), updated_at: stamp(0), version: 1 })
    database.exec('BEGIN IMMEDIATE')
    const server = { ...base(), name: 'perf-server', id_server: 'id.invalid:21116' }
    insert('rustdesk_servers', {
      ...server,
      relay_server: 'relay.invalid:21117',
      public_key: 'public-fixture',
      transport: 'tcp',
      enabled: 1,
      allow_private_network: 0,
    })
    const ids = []
    for (let index = 0; index < targets; index++) {
      const row = base()
      ids.push(row.id)
      insert('targets', {
        ...row,
        server_id: server.id,
        name: 'perf-target-' + String(index).padStart(4, '0'),
        rust_desk_id: String(100000000 + index),
        group_name: 'group-' + (index % 20),
        tags: '[]',
        created_by: admin,
      })
      if (index < granted)
        insert('target_permissions', {
          ...base(),
          target_id: row.id,
          user_id: operator,
          can_connect: 1,
          can_view_password: 0,
          can_edit: 0,
        })
      if (index < favorites)
        insert('favorite_targets', { ...base(), user_id: admin, target_id: row.id })
      if (index < 20)
        insert('recent_targets', {
          ...base(),
          user_id: admin,
          target_id: row.id,
          connected_at: stamp(index * 60000),
        })
    }
    const actions = ['ConnectionStarted', 'ConnectionEnded', 'Login', 'TargetChanged', 'Login']
    const statement = database.prepare(
      `INSERT INTO audit_logs (id, created_at, updated_at, version, ts, user_id, action, object_type,
        object_id, source_ip, user_agent, result, detail) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (let index = 0; index < audits; index++) {
      const action = actions[index % actions.length]
      const at = stamp(Math.floor((index * 30 * 86400000) / audits) + 1000)
      statement.run(
        ...[id(), at, at, at, index % 3 ? admin : operator, action],
        ...(action === 'Login' ? [null, null] : ['target', ids[index % targets]]),
        ...['192.0.2.1', 'public-agent', index % 10 === 4 ? 'Failure' : 'Success', '{}'],
      )
    }
    database.exec('COMMIT')
  } finally {
    database.close()
  }
}

// 相同設定連續建置三次，輸出到暫存目錄，不覆寫既有 dist。
async function bundle(options, work) {
  const frontend = join(options.source, 'frontend')
  const vite = join(frontend, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!existsSync(vite)) throw new Stop('blocked', 'frontend_dependencies_missing')
  run('blocked', 'proto_unavailable', process.execPath, ['scripts/generate-rustdesk-proto.mjs'], {
    cwd: frontend,
  })
  const builds = [1, 2, 3].map((round) => {
    const output = join(work, 'dist-' + round)
    run(
      ...['failed', 'build_failed', process.execPath],
      [vite, 'build', '--mode', 'production', '--manifest', '--emptyOutDir', '--outDir', output],
      { cwd: frontend },
    )
    const manifest = JSON.parse(readFileSync(join(output, '.vite', 'manifest.json'), 'utf8'))
    return entrySizes(output, manifest, 'index.html')
  })
  // 逐次列出三次建置的值。
  const metric = (unit, key) => ({
    unit,
    kind: 'exact',
    samples: builds.map((build) => build[key]),
    failures: 0,
  })
  return {
    status: 'passed',
    load: { entry: 'index.html' },
    metrics: {
      index_raw: metric('bytes', 'raw'),
      index_gzip: metric('bytes', 'gzip'),
      index_files: metric('count', 'files'),
    },
  }
}

// 終端摘要只由已驗證的報告欄位組成。
function printReport(report) {
  // 沒有樣本時顯示「無」，不以零代替。
  const number = (value) => (value === null ? '無' : String(Math.round(value * 100) / 100))
  const reason = report.reason ? `（${report.reason}）` : ''
  console.log(
    `情境 ${report.scenario}；版本 ${report.revision.slice(0, 7)}${report.modified ? '（含未提交修改）' : ''}；狀態 ${report.status}${reason}`,
  )
  for (const [label, values] of [
    ['環境', report.environment],
    ['負載', report.load],
  ])
    console.log(
      `${label}：${Object.entries(values)
        .map(([name, value]) => `${name}=${value}`)
        .join('、')}`,
    )
  if (report.notes.length) console.log('註記：' + report.notes.join('、'))
  for (const [name, metric] of Object.entries(report.metrics)) {
    const { unit, kind, count, failures, value, p95, min, max } = summarize(metric)
    if (kind === 'exact') console.log(`${name}：${metric.samples.join('、')} ${unit}`)
    else
      console.log(
        `${name}：代表值 ${number(value)} ${unit}、中位數 ${number(summarize(metric).median)}、p95 ${number(p95)}、最小 ${number(min)}、最大 ${number(max)}、樣本 ${count}、失敗 ${failures}`,
      )
    if (kind === 'timing' && count < MINIMUM_TIMING_SAMPLES)
      console.log(`  本輪有效樣本不足 ${MINIMUM_TIMING_SAMPLES} 筆，單獨使用僅供觀察。`)
  }
}

// 讀回報告時重新驗證；檔案屬外部輸入，格式錯誤視為參數錯誤。
function compare({ baseline, candidate, vary }) {
  // 讀入一側的各輪報告。
  const load = (paths) =>
    paths.split(',').map((path) => createReport(JSON.parse(readFileSync(path, 'utf8'))))
  const result = compareReports(load(baseline), load(candidate), vary)
  if (result.status === 'unusable') console.log('無法使用：' + result.reasons.join('、'))
  else if (result.status === 'not_comparable') console.log('不可比較：' + result.fields.join('、'))
  else {
    const verdicts = {
      improved: '改善',
      regressed: '退步',
      no_stable_difference: '無穩定差異',
      failures_increased: '失敗增加',
      insufficient: '樣本不足，僅供觀察',
    }
    // 依輪次列出代表值。
    const list = (values) =>
      values.map((value) => (value === null ? '無' : Math.round(value * 100) / 100)).join('／')
    for (const [name, metric] of Object.entries(result.metrics))
      console.log(
        `${name}（${metric.unit}）：基準 ${list(metric.baseline.values)}；候選 ${list(metric.candidate.values)}；合併中位數 ${list([metric.baseline.median])}→${list([metric.candidate.median])}；p95 ${list([metric.baseline.p95])}→${list([metric.candidate.p95])}；失敗 ${metric.baseline.failures}→${metric.candidate.failures}；${verdicts[metric.verdict]}`,
      )
    if (result.missing.length) console.log('僅單側具備：' + result.missing.join('、'))
  }
  return result.status === 'comparable' ? 0 : 4
}

// 參數錯誤在任何副作用前結束；量測結果一律寫成報告，包含阻塞與中斷。
async function main(argv) {
  let parsed
  try {
    parsed = parseArguments(argv)
  } catch (error) {
    console.error(error.message)
    return 2
  }
  const { scenario, options } = parsed
  if (scenario === 'compare') {
    try {
      return compare(options)
    } catch {
      console.error('報告無法讀取或格式不符。')
      return 2
    }
  }
  options.source = resolve(options.source)
  const controller = new globalThis.AbortController()
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => controller.abort())
  let source
  try {
    // 開始時就固定版本；長時量測期間工作樹可能變動。
    source = describeSource(options.source)
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    console.error('無法讀取待測來源的 Git 版本。')
    return EXIT.blocked
  }
  const work = mkdtempSync('/tmp/rdweb-perf.')
  let measured
  try {
    measured = await { idle, video, query, bundle }[scenario](options, work, controller.signal)
  } catch (error) {
    if (controller.signal.aborted) measured = { status: 'interrupted', reason: 'signal' }
    else if (error instanceof Stop) measured = { status: error.status, reason: error.reason }
    else throw error
  } finally {
    // 部署情境的秘密與資料屬於容器使用者；只刪除本次以 mkdtemp 建立的目錄。
    if (scenario === 'idle' && existsSync(join(work, 'secrets')))
      execFileSync('sudo', ['-n', 'rm', '-rf', '--', work])
    else rmSync(work, { recursive: true, force: true })
  }
  const report = createReport({
    ...measured,
    scenario,
    ...source,
    environment: { ...hostEnvironment(), ...measured.environment },
  })
  const output =
    options.output ??
    join(
      'artifacts/performance',
      `${scenario}-${report.revision.slice(0, 7)}-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.json`,
    )
  mkdirSync(dirname(resolve(output)), { recursive: true })
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  printReport(report)
  return EXIT[report.status]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.argv.slice(2))
