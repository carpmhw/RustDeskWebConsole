import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import {
  compareReports,
  createReport,
  entrySizes,
  median,
  parseArguments,
  percentile95,
  summarize,
} from './performance.mjs'

const range = Array.from({ length: 20 }, (_, index) => index + 1)

// 合成首幀報告；各案例只覆寫要驗證的條件。
function videoReport(samples, { environment, load, ...rest } = {}) {
  return createReport({
    scenario: 'video',
    revision: 'a'.repeat(40),
    modified: false,
    status: 'passed',
    environment: { cpu: 'Public CPU', cores: 8, browser: '160.0.0.0', ...environment },
    load: { resolution: '1920x1080', transport: 'tcp', users: 1, ...load },
    metrics: { first_frame: { unit: 'ms', kind: 'timing', samples, failures: 0 } },
    ...rest,
  })
}

// 三輪、每輪 7 筆且中位數固定的合成首幀，合計 21 筆達到比較門檻。
function rounds(medians, options) {
  return medians.map((value) => videoReport(Array(7).fill(value), options))
}

// 以隔離目錄執行 CLI，不讀寫儲存庫的既有報告。
function cli(args, env = process.env) {
  const result = spawnSync(process.execPath, ['tools/performance.mjs', ...args], {
    encoding: 'utf8',
    env,
    timeout: 60000,
  })
  assert.ifError(result.error)
  return result
}

// 偶數筆取中間兩筆平均，第 95 百分位採最近秩，不做內插；輸入順序不影響結果。
test('中位數與最近秩第 95 百分位', () => {
  assert.equal(median(range), 10.5)
  assert.equal(percentile95(range), 19)
  assert.equal(median([...range].reverse()), 10.5)
  assert.equal(percentile95([7]), 7)
})

// 失敗另計而不混入時序；沒有樣本時統計值為 null，不得以零代替未知。
test('失敗與無樣本分開呈現', () => {
  assert.deepEqual(summarize({ unit: 'ms', kind: 'timing', samples: range, failures: 2 }), {
    unit: 'ms',
    kind: 'timing',
    count: 20,
    failures: 2,
    value: 10.5,
    median: 10.5,
    p95: 19,
    min: 1,
    max: 20,
  })
  const empty = summarize({ unit: 'ms', kind: 'timing', samples: [], failures: 3 })
  assert.deepEqual([empty.count, empty.failures, empty.median, empty.p95], [0, 3, null, null])
})

// 缺值、非數字與負數代表量測錯誤，必須中止而不是默默排除或當成零。
test('缺值與無效樣本一律拒絕', () => {
  for (const samples of [[1, undefined], [null], [Number.NaN], ['3'], [-1], undefined])
    assert.throws(() => summarize({ unit: 'ms', kind: 'timing', samples, failures: 0 }))
  assert.throws(() => summarize({ unit: 'ms', kind: 'timing', samples: [1], failures: -1 }))
})

// 只接受固定情境與白名單參數；未知參數、缺值與越界值都不可默默採用預設值。
test('錯誤參數在執行前拒絕', () => {
  assert.equal(parseArguments(['idle', '--deployment', 'single']).options.deployment, 'single')
  assert.equal(parseArguments(['video']).options.resolution, '1920x1080')
  for (const args of [
    [],
    ['unknown'],
    ['idle'],
    ['idle', '--deployment', 'other'],
    ['idle', '--deployment', 'single', '--seconds', '299'],
    ['video', '--resolution', '1920x1081'],
    ['video', '--users', '6'],
    ['video', '--users', '2', '--rtt', '100'],
    ['video', '--samples'],
    ['query', '--password', 'x'],
    ['bundle', 'extra'],
    ['compare', '--baseline', 'a.json'],
    ['compare', '--baseline', 'a.json', '--candidate', 'b.json', '--vary', 'resolution'],
  ])
    assert.throws(() => parseArguments(args), /^Error: 用法/, args.join(' '))
  assert.equal(cli(['unknown']).status, 2)
})

// 報告只重建允許欄位；帶有位址、識別或憑證的欄位與可疑文字不可寫入。
test('報告不含未允許欄位與敏感文字', () => {
  const report = videoReport(range, {
    password: 'public-secret',
    environment: { hostname: 'private-host' },
    load: { url: 'https://private.example' },
  })
  const text = JSON.stringify(report)
  for (const hidden of ['public-secret', 'private-host', 'private.example', 'hostname', 'password'])
    assert.equal(text.includes(hidden), false, hidden)
  for (const cpu of ['http://private.example', 'line\nbreak', 'a@b.example', 'x'.repeat(200)])
    assert.throws(() => videoReport(range, { environment: { cpu } }))
  assert.throws(() => videoReport(range, { reason: 'Error: free text' }))
})

// 解析度不同時列出不同欄位，且不得附帶任何改善或退步結論。
test('1080p 與 4K 不可比較', () => {
  const result = compareReports(
    rounds([100, 100, 100]),
    rounds([50, 50, 50], { load: { resolution: '3840x2160' } }),
  )
  assert.equal(result.status, 'not_comparable')
  assert.deepEqual(result.fields, ['load.resolution'])
  assert.equal(result.metrics, undefined)
})

// 瀏覽器或主機不同同樣不可比較；同一側各輪條件不一致也不能合併。
test('環境不符或同側條件不一致不可比較', () => {
  const base = rounds([100, 100, 100])
  const other = rounds([90, 90, 90], { environment: { browser: '161.0.0.0' } })
  assert.deepEqual(compareReports(base, other).fields, ['environment.browser'])
  assert.deepEqual(compareReports([base[0], base[1], other[0]], base).fields, [
    'environment.browser',
  ])
  assert.deepEqual(
    compareReports(base, [{ ...base[0], scenario: 'query' }, base[1], base[2]]).fields,
    ['scenario'],
  )
  // 同一側混入不同版本或修改狀態時，三輪已不是同一個待測對象。
  assert.deepEqual(
    compareReports(base, [base[0], base[1], { ...base[2], revision: 'b'.repeat(40) }]).fields,
    ['revision'],
  )
})

// 有效樣本不足或輪數不足只供觀察；失敗與阻塞各自獨立，不冒充可比較。
test('樣本不足、測試失敗與可比較結果分開', () => {
  const base = rounds([100, 100, 100])
  const few = [1, 2, 3].map(() => videoReport(Array(6).fill(90)))
  assert.equal(compareReports(base, few).status, 'insufficient')
  assert.equal(compareReports(base.slice(0, 2), base.slice(0, 2)).status, 'insufficient')
  for (const status of ['blocked', 'failed', 'interrupted']) {
    const broken = [base[0], base[1], videoReport(range, { status, reason: 'peer_missing' })]
    assert.equal(compareReports(base, broken).status, 'unusable')
  }
})

// 三輪同方向且差幅高於基準輪間波動才列穩定差異，失敗增加不得算改善。
test('三輪同方向且超過基準波動才有結論', () => {
  // 取出首幀的單項結論。
  const verdict = (a, b) => compareReports(rounds(a), rounds(b)).metrics.first_frame.verdict
  assert.equal(verdict([100, 104, 102], [80, 82, 81]), 'improved')
  assert.equal(verdict([100, 104, 102], [120, 125, 122]), 'regressed')
  assert.equal(verdict([100, 104, 102], [98, 102, 100]), 'no_stable_difference')
  assert.equal(verdict([100, 104, 102], [80, 110, 80]), 'no_stable_difference')
  const failing = rounds([80, 82, 81])
  failing[2].metrics.first_frame.failures = 1
  assert.equal(
    compareReports(rounds([100, 104, 102]), failing).metrics.first_frame.verdict,
    'failures_increased',
  )
})

// 合併各輪全部樣本計算中位數與 p95；只看各輪代表值會隱藏尾端延遲。
test('比較結果附上合併後的中位數與第 95 百分位', () => {
  const uneven = [range, range, range].map((samples) => videoReport(samples))
  const { baseline } = compareReports(uneven, uneven).metrics.first_frame
  assert.deepEqual([baseline.count, baseline.median, baseline.p95], [60, 10.5, 19])
})

// 越高越好的指標方向相反，FPS 下降不可標成改善。
test('幀率下降視為退步', () => {
  // 建立三輪固定幀率的報告。
  const fps = (value) =>
    [1, 2, 3].map(() =>
      videoReport(Array(7).fill(100), {
        metrics: { fps: { unit: 'fps', kind: 'sampled', samples: [value], failures: 0 } },
      }),
    )
  assert.equal(compareReports(fps(30), fps(20)).metrics.fps.verdict, 'regressed')
})

// 進階實驗須明示唯一變因；其他條件仍須一致，且同時改兩項仍不可比較。
test('只允許一個明示的負載變因', () => {
  const base = rounds([100, 100, 100], { load: { rttMs: 0, mbps: 0 } })
  const slower = rounds([200, 200, 200], { load: { rttMs: 100, mbps: 0 } })
  assert.equal(compareReports(base, slower).status, 'not_comparable')
  assert.equal(compareReports(base, slower, 'rttMs').status, 'comparable')
  const both = rounds([200, 200, 200], { load: { rttMs: 100, mbps: 2 } })
  assert.deepEqual(compareReports(base, both, 'rttMs').fields, ['load.mbps'])
})

// 多個入口共用同一 chunk 或循環引用時只計一次；動態載入不算首頁靜態依賴。
test('前端產物的重複引用不重計', () => {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-perf-'))
  try {
    mkdirSync(join(root, 'assets'))
    const files = {
      'index.html': '<html></html>',
      'assets/a.js': 'a'.repeat(300),
      'assets/shared.js': 'b'.repeat(500),
      'assets/c.js': 'c'.repeat(70),
      'assets/lazy.js': 'd'.repeat(9000),
      'assets/style.css': 'e'.repeat(40),
    }
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content)
    const manifest = {
      'index.html': {
        file: 'assets/a.js',
        imports: ['_shared.js', '_c.js'],
        dynamicImports: ['src/lazy.ts'],
        css: ['assets/style.css'],
      },
      '_shared.js': { file: 'assets/shared.js', css: ['assets/style.css'] },
      '_c.js': { file: 'assets/c.js', imports: ['_shared.js', 'index.html'] },
      'src/lazy.ts': { file: 'assets/lazy.js', imports: ['_shared.js'] },
    }
    const counted = Object.entries(files).filter(([name]) => name !== 'assets/lazy.js')
    assert.deepEqual(entrySizes(root, manifest, 'index.html'), {
      files: 5,
      raw: counted.reduce((sum, [, content]) => sum + content.length, 0),
      gzip: counted.reduce((sum, [, text]) => sum + gzipSync(text, { level: 9 }).length, 0),
    })
    assert.throws(() => entrySizes(root, manifest, 'missing.html'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 缺少容器 runtime 時須列為阻塞並以專用非零碼結束，不得視為通過或一般失敗。
test('缺少 runtime 回報阻塞並以非零結束', () => {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-perf-'))
  try {
    // 只提供 git，確保被阻塞的原因是缺少 Docker 而不是讀不到版本。
    const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    symlinkSync(git, join(root, 'git'))
    for (const args of [['video'], ['idle', '--deployment', 'single']]) {
      const result = cli([...args, '--output', join(root, args[0] + '.json')], {
        PATH: root,
        HOME: root,
      })
      assert.equal(result.status, 3, result.stderr)
      assert.match(result.stdout, /blocked（docker_unavailable）/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 收到終止訊號時，即使測試端因關閉瀏覽器而回報失敗，仍須列為中斷並保留已量到的資料。
test('影像量測中途停止時列為中斷並保留部分結果', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-perf-'))
  try {
    // 以替身 runtime 重現 runner 收到訊號後才寫入失敗分類的時序。
    const partial = {
      status: 'failed',
      reason: 'measurement_failed',
      metrics: { duration: { unit: 'seconds', kind: 'sampled', samples: [90], failures: 0 } },
    }
    writeFileSync(join(root, 'docker'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 })
    writeFileSync(
      join(root, 'bash'),
      `#!/bin/sh\ntrap 'echo "$PARTIAL" > "$RDWEB_PERF_RESULT"; exit 130' TERM\necho ready\nwhile :; do sleep 0.1; done\n`,
      { mode: 0o755 },
    )
    const output = join(root, 'video.json')
    const child = spawn(process.execPath, ['tools/performance.mjs', 'video', '--output', output], {
      env: {
        ...process.env,
        PATH: root + ':' + process.env.PATH,
        PARTIAL: JSON.stringify(partial),
      },
    })
    child.stdout.once('data', () => child.kill('SIGTERM'))
    const code = await new Promise((done) => child.once('exit', done))
    const report = JSON.parse(readFileSync(output, 'utf8'))
    assert.deepEqual([code, report.status, report.reason], [1, 'interrupted', 'signal'])
    assert.deepEqual(report.metrics.duration.samples, [90])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// compare 子命令沿用相同分類：可比較為 0，不可比較或樣本不足為 4。
test('比較命令以退出碼區分結果', () => {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-perf-'))
  try {
    // 寫入三輪報告並回傳逗號分隔的路徑。
    const save = (name, reports) =>
      reports
        .map((report, index) => {
          const path = join(root, `${name}-${index}.json`)
          writeFileSync(path, JSON.stringify(report))
          return path
        })
        .join(',')
    const base = save('base', rounds([100, 104, 102]))
    const better = save('better', rounds([80, 82, 81]))
    const wide = save('wide', rounds([80, 82, 81], { load: { resolution: '3840x2160' } }))
    const ok = cli(['compare', '--baseline', base, '--candidate', better])
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /first_frame.*改善/)
    const mismatch = cli(['compare', '--baseline', base, '--candidate', wide])
    assert.equal(mismatch.status, 4)
    assert.match(mismatch.stdout, /不可比較：load\.resolution/)
    assert.doesNotMatch(mismatch.stdout, /改善|退步/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
