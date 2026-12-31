import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  blockedReason,
  caseEnvironment,
  classify,
  executeCase,
  expandSuite,
  exitCode,
  reconcile,
  runSuite,
  SUITES,
} from './regression-suites.mjs'

const entry = resolve('tools/regression-suites.mjs')
const passedOutput = '  3 passed (1.0s)\n'

// 以固定結果替代真正runner，只驗對帳；每筆執行都留下紀錄。
function recorder(outcomes = {}) {
  const calls = []
  return {
    calls,
    // 未指定的組合視為正常通過。
    execute: async (item) => {
      calls.push(item.id)
      return outcomes[item.id] ?? { code: 0, output: passedOutput }
    },
  }
}

// 以替身取代所有可能啟動環境的程式，任何呼叫都會留下檔案。
function withStubs(action) {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-suites-'))
  try {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    for (const name of ['docker', 'bash', 'sh', 'corepack', 'sudo'])
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> ${root}/called\nexit 1\n`, {
        mode: 0o755,
      })
    return action(root, (...args) =>
      spawnSync(process.execPath, [entry, ...args], {
        encoding: 'utf8',
        env: { PATH: bin },
      }),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 名稱錯誤、缺少或多餘的參數都在啟動任何環境之前拒絕。
test('unknown suites and options are rejected before any environment starts', () =>
  withStubs((root, run) => {
    for (const args of [
      [],
      ['unknown'],
      ['constructor'],
      ['deploy', '--unknown'],
      ['deploy', 'longrun'],
      ['--dry-run'],
    ]) {
      const result = run(...args)
      assert.equal(result.status, 2, args.join(' '))
      assert.match(result.stderr, /daily\|deploy\|longrun\|compat/)
    }
    assert.throws(() => expandSuite('unknown'))
    assert.equal(existsSync(join(root, 'called')), false)
  }))

// 預覽列出每個組合與實際指令，不啟動程序，也不把任何項目標為通過。
test('dry run lists every combination without side effects', () =>
  withStubs((root, run) => {
    for (const suite of Object.keys(SUITES)) {
      const result = run(suite, '--dry-run')
      assert.equal(result.status, 0, result.stderr)
      for (const item of expandSuite(suite)) {
        assert.ok(result.stdout.includes(item.id))
        assert.ok(result.stdout.includes(item.command))
      }
      assert.doesNotMatch(result.stdout, /：通過/)
    }
    assert.equal(existsSync(join(root, 'called')), false)
  }))

// 每個組合都註明平台、版本、瀏覽器與驗證種類，識別碼不重複，且引用的runner確實存在。
test('every combination is fully described and points to existing runners', () => {
  for (const suite of Object.keys(SUITES)) {
    const cases = expandSuite(suite)
    assert.equal(new Set(cases.map((item) => item.id)).size, cases.length)
    for (const item of cases) {
      for (const key of ['id', 'platform', 'version', 'browser', 'kind', 'command'])
        assert.ok(item[key], `${item.id} ${key}`)
      for (const [path] of item.command.matchAll(/(?:frontend|tools|deploy)\/[\w./-]+\.\w+/g))
        assert.ok(existsSync(path), path)
    }
  }
})

// 完整部署必須是兩種部署各六組；日常只有代表路徑，並標明不是完整矩陣。
test('deploy covers both six-way matrices while daily names its representative path', () => {
  const deploy = expandSuite('deploy')
  for (const [prefix, variable] of [
    ['split', 'RDWEB_M4'],
    ['single', 'RDWEB_SINGLE'],
  ]) {
    const paths = deploy
      .filter((item) => item.env[variable + '_BASES'])
      .map((item) => [item.id, item.env[variable + '_BASES'], item.env[variable + '_MODES']])
    assert.deepEqual(
      paths,
      ['/', '/rdweb', '/a/b/c'].flatMap((base) =>
        ['preserve', 'strip'].map((mode) => [`deploy/${prefix}:${base}+${mode}`, base, mode]),
      ),
    )
  }
  assert.ok(deploy.some((item) => item.command.includes('test-single-supervise.mjs')))
  const daily = expandSuite('daily')
  assert.ok(daily.some((item) => item.id.includes('/a/b/c+preserve')))
  assert.equal(
    daily.some((item) => /deploy/.test(item.command)),
    false,
  )
  assert.match(SUITES.daily.note, /不代表完整部署矩陣/)
})

// 退出碼與實際執行的案例數共同決定結果；沒有案例通過或非預期略過都是漏跑，不是成功。
test('results need both a clean exit and executed cases', () => {
  const item = { skips: false }
  for (const [outcome, status, options = item] of [
    [{ code: 0, output: passedOutput }, 'passed'],
    [{ code: 0, output: '\u001b[32m  4 passed\u001b[39m (2s)\n' }, 'passed'],
    [{ code: 0, output: 'ℹ pass 5\nℹ skipped 0\n' }, 'passed'],
    [{ code: 0, output: '# pass 5\n# skipped 0\n' }, 'passed'],
    [{ code: 0, output: '' }, 'not-run'],
    [{ code: 0, output: 'ℹ pass 0\n' }, 'not-run'],
    [{ code: 0, output: '  1 skipped\n  3 passed (1s)\n' }, 'not-run'],
    [{ code: 0, output: '  1 skipped\n  3 passed (1s)\n' }, 'passed', { skips: true }],
    [{ code: 0, output: '  3 skipped\n' }, 'not-run', { skips: true }],
    // 同一 runner 分多次執行 Playwright 時，任一次全部略過都不能靠其他次的通過數掩蓋。
    [{ code: 0, output: '  1 passed (1s)\n  9 skipped\n' }, 'not-run', { skips: true }],
    [{ code: 1, output: passedOutput }, 'failed'],
    [{ code: 2, output: passedOutput }, 'blocked'],
    [{ code: null, output: passedOutput }, 'failed'],
  ])
    assert.equal(classify(options, outcome).status, status, JSON.stringify(outcome))
})

// 單一組合失敗或阻塞不影響其他組合執行；每一種非通過結果都使整體非零。
test('failed blocked and missing combinations never produce success', async () => {
  const cases = expandSuite('deploy')
  const all = recorder()
  const passed = await runSuite(cases, { execute: all.execute, blocked: async () => null })
  assert.deepEqual(
    all.calls,
    cases.map((item) => item.id),
  )
  assert.equal(exitCode(reconcile(cases, passed)), 0)
  for (const [code, status, expected] of [
    [1, 'failed', 1],
    [2, 'blocked', 3],
  ]) {
    const port = recorder({ [cases[3].id]: { code, output: '' } })
    const rows = reconcile(
      cases,
      await runSuite(cases, { execute: port.execute, blocked: async () => null }),
    )
    assert.equal(port.calls.length, cases.length)
    assert.equal(rows[3].status, status)
    assert.equal(rows.filter((row) => row.status === 'passed').length, cases.length - 1)
    assert.equal(exitCode(rows), expected)
  }
  // 結果缺席或屬於清單外的組合都不得被當成通過。
  const missing = reconcile(cases, passed.slice(1))
  assert.equal(missing[0].status, 'not-run')
  assert.equal(exitCode(missing), 3)
  assert.throws(() => reconcile(cases, [...passed, { id: 'deploy/unknown', status: 'passed' }]))
  assert.throws(() => reconcile(cases, [...passed, passed[0]]))
  assert.notEqual(exitCode([]), 0)
})

// 中斷後不再啟動其餘組合；未輪到的列為未執行，整體不得成功。
test('interruption stops before the next combination', async () => {
  const cases = expandSuite('longrun')
  const port = recorder()
  const rows = reconcile(
    cases,
    await runSuite(cases, {
      execute: port.execute,
      blocked: async () => null,
      stopped: () => port.calls.length === 1,
    }),
  )
  assert.deepEqual(port.calls, [cases[0].id])
  assert.deepEqual(
    rows.map((row) => row.status),
    ['passed', ...cases.slice(1).map(() => 'not-run')],
  )
  assert.equal(exitCode(rows), 3)
})

// 缺少Windows runtime時真機列阻塞且不啟動；Linux契約通過不能替代，整體仍為非零。
test('missing windows runtime blocks real machine cases even when contracts pass', async () => {
  const cases = expandSuite('compat')
  const windows = cases.filter((item) => item.requires?.includes('windows-runtime'))
  assert.ok(windows.length >= 2)
  assert.ok(windows.every((item) => item.kind === '真機' && item.platform === 'Windows 11'))
  const contracts = cases.filter((item) => item.kind === '契約')
  assert.ok(contracts.length > 0)
  const port = recorder()
  const rows = reconcile(
    cases,
    await runSuite(cases, {
      execute: port.execute,
      blocked: (item) =>
        item.requires?.includes('windows-runtime') ? blockedReason(item, {}) : null,
    }),
  )
  for (const item of windows) {
    assert.equal(rows.find((row) => row.id === item.id).status, 'blocked')
    assert.equal(port.calls.includes(item.id), false)
  }
  for (const item of contracts)
    assert.equal(rows.find((row) => row.id === item.id).status, 'passed')
  assert.equal(exitCode(rows), 3)
})

// 共用CI即使帶有完整Windows設定也不啟動真機，且原因不含任何設定值。
test('shared runners never start real machine cases', async () => {
  const runtime = Object.fromEntries(
    'ID_TCP RELAY_TCP ID_WS RELAY_WS PUBLIC_KEY TARGET_ID PASSWORD'
      .split(' ')
      .map((name) => ['RDWEB_WINDOWS_' + name, 'public-private-value']),
  )
  for (const [name, value] of Object.entries({ X: 10, Y: 10, WIDTH: 400, HEIGHT: 300 }))
    runtime['RDWEB_WINDOWS_EDITOR_' + name] = String(value)
  const item = { ...expandSuite('compat').find((value) => value.kind === '真機') }
  item.requires = ['windows-runtime']
  assert.equal(await blockedReason(item, runtime), null)
  for (const env of [
    { ...runtime, CI: 'true' },
    { ...runtime, RDWEB_WINDOWS_EDITOR_X: '-1' },
  ]) {
    const reason = await blockedReason(item, env)
    assert.ok(reason)
    assert.doesNotMatch(reason, /public-private-value/)
  }
})

// 呼叫端遺留的矩陣變數不得縮小範圍；Windows設定只交給真機組合。
test('caller environment cannot shrink the selected matrix', () => {
  const caller = {
    PATH: '/bin',
    RDWEB_M4_BASES: '/x',
    RDWEB_E2E_MATRIX: 'proxy',
    RDWEB_WINDOWS_PASSWORD: 'public-private-value',
    APP_BASE_PATH: '/x',
    PREFIX_MODE: 'strip',
  }
  const deploy = expandSuite('deploy').find((item) => item.env.RDWEB_M4_BASES === '/a/b/c')
  assert.deepEqual(caseEnvironment(deploy, caller), { PATH: '/bin', ...deploy.env })
  const windows = expandSuite('compat').find((item) => item.kind === '真機')
  assert.deepEqual(caseEnvironment(windows, caller), {
    PATH: '/bin',
    RDWEB_WINDOWS_PASSWORD: 'public-private-value',
    ...windows.env,
  })
})

// 真實子程序的輸出與退出碼會完整帶回，供後續判定。
test('child exit code and output are preserved', async () => {
  const outcome = await executeCase(
    { id: 'public', env: { PUBLIC_VALUE: '2' }, command: 'echo "  $PUBLIC_VALUE passed"; exit 7' },
    { env: { PATH: process.env.PATH }, write: () => {} },
  )
  assert.deepEqual(outcome, { code: 7, output: '  2 passed\n' })
})
