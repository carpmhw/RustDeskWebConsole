import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

// 兩種部署的維運腳本以同一組案例驗證：目錄、compose 專案名稱與服務名稱各自不同。
const variants = [
  { name: 'prod', dir: resolve('deploy/prod'), project: 'rdweb', service: 'backend' },
  { name: 'single', dir: resolve('deploy/single'), project: 'rdweb-single', service: 'rdweb' },
]

// 建立本測試擁有的暫存根目錄，結束後一律清除。
function fixture(action) {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-deploy-'))
  try {
    return action(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 於 bin 目錄寫入可執行替身；替身把呼叫參數逐行附加到 calls.log。
function stub(root, name, body) {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const path = join(bin, name)
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "${join(root, 'calls.log')}"\n${body}\n`,
  )
  chmodSync(path, 0o755)
}

// 讀取替身呼叫紀錄；尚無紀錄時回空陣列。
function calls(root) {
  const path = join(root, 'calls.log')
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
}

// 對單一部署方式註冊全部腳本行為案例。
function suite(v) {
  // 以替身優先的 PATH 執行該部署方式的腳本。
  function runScript(root, script, args, { input = '', env = {} } = {}) {
    const result = spawnSync('sh', [join(v.dir, script), ...args], {
      input,
      encoding: 'utf8',
      env: { PATH: `${join(root, 'bin')}:${process.env.PATH}`, ...env },
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  // 模擬 root 執行 gen-secrets.sh 所需的 id 與 chown 替身。
  function rootStubs(root, uid = '0') {
    stub(root, 'id', `echo ${uid}`)
    stub(root, 'chown', 'exit 0')
  }

  // 非 root 執行時拒絕且不建立任何檔案。
  test(`${v.name}: gen-secrets refuses non-root`, () => {
    fixture((root) => {
      rootStubs(root, '1000')
      const dir = join(root, 'secrets')
      const result = runScript(root, 'gen-secrets.sh', ['--generate-password', dir])
      assert.equal(result.status, 2)
      assert.equal(existsSync(dir), false)
    })
  })

  // 產生兩把獨立 32 bytes 金鑰與密碼，權限 0400／目錄 0700，擁有者交給容器 app uid，輸出不含金鑰。
  test(`${v.name}: gen-secrets creates private files owned by app uid without printing keys`, () => {
    fixture((root) => {
      rootStubs(root)
      const dir = join(root, 'secrets')
      const result = runScript(root, 'gen-secrets.sh', ['--generate-password', dir])
      assert.equal(result.status, 0, result.stderr)
      assert.equal(statSync(dir).mode & 0o777, 0o700)
      const keys = ['secret_key', 'vault_key'].map((name) => {
        const path = join(dir, name)
        assert.equal(statSync(path).mode & 0o777, 0o400, name)
        const value = readFileSync(path, 'utf8')
        assert.equal(Buffer.from(value.trim(), 'base64').length, 32, name)
        assert.ok(!result.stdout.includes(value.trim()) && !result.stderr.includes(value.trim()))
        return value
      })
      assert.notEqual(keys[0], keys[1])
      const password = readFileSync(join(dir, 'bootstrap_admin_password'), 'utf8')
      assert.ok(password.length >= 12)
      assert.equal(statSync(join(dir, 'bootstrap_admin_password')).mode & 0o777, 0o400)
      for (const name of ['secret_key', 'vault_key', 'bootstrap_admin_password'])
        assert.ok(calls(root).includes(`chown 1654:1654 ${join(dir, name)}`), name)
      assert.deepEqual(
        readFileSync(join(dir, 'secret_key'), 'utf8').includes('\n'),
        false,
        '金鑰檔不含換行',
      )
    })
  })

  // 任一目標檔已存在時拒絕，既有檔案內容與修改時間不變。
  test(`${v.name}: gen-secrets refuses to overwrite existing secrets`, () => {
    fixture((root) => {
      rootStubs(root)
      const dir = join(root, 'secrets')
      assert.equal(runScript(root, 'gen-secrets.sh', ['--generate-password', dir]).status, 0)
      const before = ['secret_key', 'vault_key', 'bootstrap_admin_password'].map((name) => {
        const path = join(dir, name)
        return [readFileSync(path, 'utf8'), statSync(path).mtimeMs]
      })
      const result = runScript(root, 'gen-secrets.sh', ['--generate-password', dir])
      assert.equal(result.status, 2)
      const after = ['secret_key', 'vault_key', 'bootstrap_admin_password'].map((name) => {
        const path = join(dir, name)
        return [readFileSync(path, 'utf8'), statSync(path).mtimeMs]
      })
      assert.deepEqual(after, before)
    })
  })

  // 互動輸入的密碼須兩次一致且至少 12 字元；失敗時不留下任何秘密檔。
  test(`${v.name}: gen-secrets validates typed password`, () => {
    fixture((root) => {
      rootStubs(root)
      for (const input of ['short\nshort\n', 'long-enough-1\nlong-enough-2\n', '']) {
        const dir = join(root, `secrets-${calls(root).length}`)
        const result = runScript(root, 'gen-secrets.sh', [dir], { input })
        assert.equal(result.status, 2, JSON.stringify(input))
        assert.equal(existsSync(join(dir, 'secret_key')), false)
        assert.equal(existsSync(join(dir, 'bootstrap_admin_password')), false)
      }
      const dir = join(root, 'secrets-ok')
      const result = runScript(root, 'gen-secrets.sh', [dir], {
        input: 'typed-password-ok\ntyped-password-ok\n',
      })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(readFileSync(join(dir, 'bootstrap_admin_password'), 'utf8'), 'typed-password-ok')
      assert.ok(!result.stdout.includes('typed-password-ok'))
    })
  })

  // 建立 docker／git 替身與設定檔；替身行為由環境變數控制，供維運腳本序列測試。
  function opsFixture(root) {
    stub(
      root,
      'docker',
      `case "$*" in
    *" exec -T ${v.service} dotnet RdWeb.Api.dll backup "*) exit \${STUB_BACKUP_EXIT:-0} ;;
    *" cp ${v.service}:"*) eval "last=\\\${$#}"; : > "$last"; exit \${STUB_CP_EXIT:-0} ;;
    *" run "*" restore "*) exit \${STUB_RESTORE_EXIT:-0} ;;
    *" up -d"*) exit \${STUB_UP_EXIT:-0} ;;
    *" build"*) exit \${STUB_BUILD_EXIT:-0} ;;
  esac`,
    )
    stub(
      root,
      'git',
      `case "$*" in
    *"status --porcelain"*) printf '%s' "\${STUB_GIT_DIRTY:-}" ;;
    *"rev-parse"*"refs/tags/"*) exit \${STUB_TAG_EXIT:-0} ;;
    *"describe"*) echo v0.9.0 ;;
  esac`,
    )
    stub(root, 'chown', 'exit 0')
    const conf = join(root, 'rdweb.conf')
    writeFileSync(conf, 'APP_PUBLIC_URL=https://example.test/\n')
    return { RDWEB_CONF: conf }
  }

  // 只保留 docker／git 呼叫的子命令部分，方便比對順序；本部署的服務名稱正規化為 SERVICE，
  // 腳本若誤用另一種部署的服務名稱會留下原字而比對失敗。
  function sequence(root) {
    const prefix = new RegExp(`^docker compose -p ${v.project} --env-file \\S+ -f \\S+ `)
    return calls(root)
      .filter((line) => line.startsWith('docker ') || line.startsWith('git '))
      .map((line) =>
        line
          .replace(prefix, 'compose ')
          .replaceAll(` ${v.service} `, ' SERVICE ')
          .replaceAll(` ${v.service}:`, ' SERVICE:'),
      )
  }

  // backup 以 CLI 建立快照、複製到主機並設為 0600，最後清除容器內暫存。
  test(`${v.name}: backup.sh snapshots, copies out with 0600 and removes container copy`, () => {
    fixture((root) => {
      const env = opsFixture(root)
      const out = join(root, 'backups')
      const result = runScript(root, 'backup.sh', [out], { env })
      assert.equal(result.status, 0, result.stderr)
      const steps = sequence(root)
      assert.match(
        steps[0],
        /^compose exec -T SERVICE dotnet RdWeb\.Api\.dll backup \/app\/data\/backups\/rdweb-\d{8}T\d{6}Z-\d+\.db$/,
      )
      const name = steps[0].split('/').pop()
      assert.equal(steps[1], `compose cp SERVICE:/app/data/backups/${name} ${join(out, name)}`)
      assert.equal(steps[2], `compose exec -T SERVICE rm -f /app/data/backups/${name}`)
      assert.equal(statSync(join(out, name)).mode & 0o777, 0o600)
    })
  })

  // CLI 備份失敗時以非 0 結束，且主機不留下檔案。
  test(`${v.name}: backup.sh fails without leaving host file when CLI fails`, () => {
    fixture((root) => {
      const env = { ...opsFixture(root), STUB_BACKUP_EXIT: '1' }
      const out = join(root, 'backups')
      const result = runScript(root, 'backup.sh', [out], { env })
      assert.notEqual(result.status, 0)
      assert.equal(
        sequence(root).some((step) => step.includes(' cp ')),
        false,
      )
      assert.equal(existsSync(out) ? readdirSync(out).length : 0, 0)
    })
  })

  // 未確認時不動任何服務。
  test(`${v.name}: restore.sh does nothing without confirmation`, () => {
    fixture((root) => {
      const env = opsFixture(root)
      const file = join(root, 'a.db')
      writeFileSync(file, 'x')
      const result = runScript(root, 'restore.sh', [file], { env, input: 'no\n' })
      assert.equal(result.status, 1)
      assert.deepEqual(sequence(root), [])
    })
  })

  // 還原順序：先備份現況、停止、以唯讀掛載執行 restore、再啟動並等待健康。
  test(`${v.name}: restore.sh backs up, stops, restores read-only and starts again`, () => {
    fixture((root) => {
      const env = { ...opsFixture(root), RDWEB_BACKUP_DIR: join(root, 'backups') }
      const file = join(root, 'a.db')
      writeFileSync(file, 'x')
      const result = runScript(root, 'restore.sh', ['--yes', file], { env })
      assert.equal(result.status, 0, result.stderr)
      const steps = sequence(root)
      assert.match(steps[0], /backup \/app\/data\/backups\//)
      const stop = steps.indexOf('compose stop')
      assert.ok(stop > 0)
      assert.match(
        steps[stop + 1],
        /^compose run --rm --no-deps -T -v \S+:\/restore\.db:ro SERVICE restore \/restore\.db$/,
      )
      assert.equal(steps[stop + 2], 'compose up -d --wait --wait-timeout 120')
      assert.ok(calls(root).some((line) => /^chown 1654:1654 /.test(line)))
    })
  })

  // restore 回 3（備份較新於目前程式）時仍重新啟動原服務並以 3 結束。
  test(`${v.name}: restore.sh restarts services and exits 3 on newer schema`, () => {
    fixture((root) => {
      const env = {
        ...opsFixture(root),
        STUB_RESTORE_EXIT: '3',
        RDWEB_BACKUP_DIR: join(root, 'backups'),
      }
      const file = join(root, 'a.db')
      writeFileSync(file, 'x')
      const result = runScript(root, 'restore.sh', ['--yes', file], { env })
      assert.equal(result.status, 3)
      assert.match(result.stderr, /較新/)
      assert.equal(sequence(root).at(-1), 'compose up -d --wait --wait-timeout 120')
    })
  })

  // 工作樹不乾淨或 tag 不存在時拒絕更新，且不備份、不切換版本。
  test(`${v.name}: update.sh refuses dirty tree and unknown tag`, () => {
    fixture((root) => {
      const env = opsFixture(root)
      const dirty = runScript(root, 'update.sh', ['v1.0.0'], {
        env: { ...env, STUB_GIT_DIRTY: ' M file' },
      })
      assert.equal(dirty.status, 2)
      const unknown = runScript(root, 'update.sh', ['v9.9.9'], {
        env: { ...env, STUB_TAG_EXIT: '1' },
      })
      assert.equal(unknown.status, 2)
      assert.equal(
        sequence(root).some((step) => step.startsWith('compose') || step.includes('checkout')),
        false,
      )
    })
  })

  // 成功更新序列為 fetch → backup → checkout → build → up；備份失敗則不 checkout。
  test(`${v.name}: update.sh runs fetch, backup, checkout, build and up in order`, () => {
    fixture((root) => {
      const env = { ...opsFixture(root), RDWEB_BACKUP_DIR: join(root, 'backups') }
      const result = runScript(root, 'update.sh', ['v1.0.0'], { env })
      assert.equal(result.status, 0, result.stderr)
      const steps = sequence(root)
      const index = (pattern) => steps.findIndex((step) => pattern.test(step))
      const order = [
        index(/^git .*fetch --tags/),
        index(/backup \/app\/data\/backups\//),
        index(/^git .*checkout -q v1\.0\.0$/),
        index(/^compose build$/),
        index(/^compose up -d --wait --wait-timeout 120$/),
      ]
      assert.ok(
        order.every((value) => value >= 0),
        JSON.stringify(steps),
      )
      assert.deepEqual(
        [...order].sort((a, b) => a - b),
        order,
      )
    })
    fixture((root) => {
      const env = {
        ...opsFixture(root),
        STUB_BACKUP_EXIT: '1',
        RDWEB_BACKUP_DIR: join(root, 'backups'),
      }
      const result = runScript(root, 'update.sh', ['v1.0.0'], { env })
      assert.notEqual(result.status, 0)
      assert.equal(
        sequence(root).some((step) => step.includes('checkout')),
        false,
      )
    })
  })

  // 建置或啟動失敗時，提示「切回前一版本 → 重新建置 → 以更新前備份離線還原」的完整順序與實際備份路徑。
  test(`${v.name}: update.sh prints rollback steps with the pre-update backup on failure`, () => {
    for (const failure of ['STUB_BUILD_EXIT', 'STUB_UP_EXIT']) {
      fixture((root) => {
        const backups = join(root, 'backups')
        const env = { ...opsFixture(root), [failure]: '1', RDWEB_BACKUP_DIR: backups }
        const result = runScript(root, 'update.sh', ['v1.0.0'], { env })
        assert.equal(result.status, 1, failure)
        const [backup] = readdirSync(backups)
        assert.ok(backup, failure)
        const checkout = result.stderr.indexOf('checkout -q v0.9.0')
        const build = result.stderr.indexOf(' build', checkout)
        const restore = result.stderr.indexOf(
          `restore.sh --yes --skip-backup ${join(backups, backup)}`,
        )
        assert.ok(checkout >= 0 && build > checkout && restore > build, result.stderr)
      })
    }
  })

  // 額外 compose 檔依序疊加在 compose.yml 之後，供主機自訂設定或 E2E 使用。
  test(`${v.name}: lib.sh appends RDWEB_COMPOSE_EXTRA files after compose.yml`, () => {
    fixture((root) => {
      const env = { ...opsFixture(root), RDWEB_COMPOSE_EXTRA: '/x/a.yml /x/b.yml' }
      assert.equal(runScript(root, 'backup.sh', [join(root, 'backups')], { env }).status, 0)
      const first = calls(root).find((line) => line.startsWith('docker '))
      assert.match(
        first,
        new RegExp(
          `^docker compose -p ${v.project} --env-file \\S+ -f \\S+/compose\\.yml -f /x/a\\.yml -f /x/b\\.yml exec `,
        ),
      )
    })
  })

  // 同一秒內連續備份（例如還原前自動備份緊接手動備份）不得因檔名相同而失敗。
  test(`${v.name}: backup.sh twice within the same second creates two files`, () => {
    fixture((root) => {
      const env = opsFixture(root)
      const out = join(root, 'backups')
      assert.equal(runScript(root, 'backup.sh', [out], { env }).status, 0)
      assert.equal(runScript(root, 'backup.sh', [out], { env }).status, 0)
      assert.equal(readdirSync(out).length, 2)
    })
  })
}

for (const variant of variants) suite(variant)

// 新 named volume 只會繼承映像內既有目錄的擁有者；資料目錄必須是 Dockerfile 預先建立且屬於 app 的路徑。
test('prod data volume mounts the app-owned directory created by the image', () => {
  const compose = readFileSync('deploy/prod/compose.yml', 'utf8')
  const dockerfile = readFileSync('deploy/dev/Dockerfile.api', 'utf8')
  assert.match(
    dockerfile,
    /mkdir -p \/app\/data && chown app:app \/app\/data && chmod 700 \/app\/data/,
  )
  assert.match(compose, /^\s+- rdweb-data:\/app\/data$/m)
  assert.match(compose, /^\s+DATA_PATH: \/app\/data\/app\.db$/m)
  const backup = readFileSync('deploy/prod/backup.sh', 'utf8')
  assert.doesNotMatch(backup, /[^p]\/data\/backups/)
})

// backend 只信任 web 容器的固定位址（不是整個子網），避免同網路其他來源偽造 X-Forwarded-For。
test('backend trusts only the fixed web container address', () => {
  const compose = readFileSync('deploy/prod/compose.yml', 'utf8')
  const address = '${RDWEB_WEB_ADDRESS:-172.31.80.250}'
  assert.ok(compose.includes(`TRUSTED_PROXIES: ${address}\n`))
  assert.ok(compose.includes(`ipv4_address: ${address}\n`))
  assert.ok(!/TRUSTED_PROXIES: \$\{RDWEB_SUBNET/.test(compose))
  assert.match(
    readFileSync('deploy/prod/rdweb.conf.example', 'utf8'),
    /^RDWEB_WEB_ADDRESS=172\.31\.80\.250$/m,
  )
})

// 取出 compose 檔中指定服務的某個區塊（例如 healthcheck），以逐行文字比對契約。
function serviceBlock(compose, service, key) {
  const lines = compose.split('\n')
  const start = lines.indexOf(`  ${service}:`)
  assert.ok(start >= 0, `找不到服務 ${service}`)
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line))
  const body = lines.slice(start + 1, end < 0 ? undefined : end)
  const from = body.indexOf(`    ${key}:`)
  assert.ok(from >= 0, `${service} 缺少 ${key}`)
  const rest = body.slice(from + 1)
  const to = rest.findIndex((line) => !line.startsWith('      '))
  return rest.slice(0, to < 0 ? undefined : to).map((line) => line.trim())
}

// 兩容器 backend 改用輕量探測、30 秒週期與 4 次門檻，逾時與啟動寬限不變；web 探測與等待條件維持原樣。
test('prod backend uses the lightweight probe while web keeps its checks and dependency', () => {
  const compose = readFileSync('deploy/prod/compose.yml', 'utf8')
  assert.deepEqual(serviceBlock(compose, 'backend', 'healthcheck'), [
    'test: [CMD, /usr/local/bin/rdweb-api-healthcheck]',
    'interval: 30s',
    'timeout: 5s',
    'retries: 4',
    'start_period: 10s',
  ])
  assert.deepEqual(serviceBlock(compose, 'web', 'healthcheck'), [
    'test: [CMD, curl, --fail, --silent, --output, /dev/null, http://127.0.0.1:8080/]',
    'interval: 10s',
    'timeout: 5s',
    'retries: 6',
  ])
  assert.deepEqual(serviceBlock(compose, 'web', 'depends_on'), [
    'backend:',
    'condition: service_healthy',
  ])
})

// 單容器同樣改為 30 秒週期與 4 次門檻；仍經健康腳本同時檢查後端與 nginx，逾時與啟動寬限不變。
test('single rdweb health check runs every 30s with four retries', () => {
  assert.deepEqual(
    serviceBlock(readFileSync('deploy/single/compose.yml', 'utf8'), 'rdweb', 'healthcheck'),
    [
      'test: [CMD, /usr/local/bin/rdweb-healthcheck.sh]',
      'interval: 30s',
      'timeout: 10s',
      'retries: 4',
      'start_period: 20s',
    ],
  )
})

// 兩份正式 Dockerfile 以同一個 digest 鎖定的 Go 映像與同一來源建置探測程式，只複製執行檔。
test('both production images build the probe from the same source and pinned Go image', () => {
  const stages = ['deploy/dev/Dockerfile.api', 'deploy/single/Dockerfile.single'].map((path) => {
    const dockerfile = readFileSync(path, 'utf8')
    const from = /^FROM --platform=\$BUILDPLATFORM (golang:\S+) AS healthcheck$/m.exec(dockerfile)
    assert.ok(from, path)
    assert.match(from[1], /@sha256:[0-9a-f]{64}$/, path)
    assert.match(dockerfile, /^COPY deploy\/healthcheck\/ \.\/$/m, path)
    assert.match(dockerfile, /CGO_ENABLED=0 /, path)
    assert.match(
      dockerfile,
      /^COPY --from=healthcheck \/out\/rdweb-api-healthcheck \/usr\/local\/bin\/$/m,
      path,
    )
    return from[1]
  })
  assert.equal(stages[0], stages[1], 'Go 建置映像不一致')
})

// 單容器資料 volume 同樣掛在映像預建、屬於 app 的 0700 目錄。
test('single data volume mounts the app-owned directory created by the image', () => {
  const compose = readFileSync('deploy/single/compose.yml', 'utf8')
  const dockerfile = readFileSync('deploy/single/Dockerfile.single', 'utf8')
  assert.match(
    dockerfile,
    /mkdir -p \/app\/data \\\n\s+&& chown app:app \/app\/data \\\n\s+&& chmod 700/,
  )
  assert.match(compose, /^\s+- rdweb-data:\/app\/data$/m)
  assert.match(compose, /^\s+DATA_PATH: \/app\/data\/app\.db$/m)
})

// 單容器後端只信任同容器 nginx（127.0.0.1），且 compose 不得覆寫可信代理或監聽位址。
test('single backend trusts only loopback and compose cannot override it', () => {
  const compose = readFileSync('deploy/single/compose.yml', 'utf8')
  const entrypoint = readFileSync('deploy/single/rdweb-entrypoint.sh', 'utf8')
  assert.doesNotMatch(compose, /TRUSTED_PROXIES|ASPNETCORE_URLS|ASPNETCORE_HTTP_PORTS/)
  assert.match(entrypoint, /^export TRUSTED_PROXIES=127\.0\.0\.1$/m)
  assert.match(entrypoint, /^export ASPNETCORE_URLS=http:\/\/127\.0\.0\.1:8080$/m)
})

// 單容器使用獨立設定檔、專案與子網；子網與兩容器版錯開，範例的外層代理位址即其 gateway。
test('single deployment uses its own config, project and subnet', () => {
  const compose = readFileSync('deploy/single/compose.yml', 'utf8')
  const lib = readFileSync('deploy/single/lib.sh', 'utf8')
  const example = readFileSync('deploy/single/single.conf.example', 'utf8')
  assert.match(compose, /^name: rdweb-single$/m)
  assert.match(lib, /^RDWEB_CONF=\$\{RDWEB_CONF:-\/etc\/rdweb\/single\.conf\}$/m)
  assert.match(lib, /^RDWEB_PROJECT=\$\{RDWEB_PROJECT:-rdweb-single\}$/m)
  assert.ok(compose.includes('subnet: ${RDWEB_SUBNET:-172.31.82.0/24}'))
  assert.match(example, /^RDWEB_SUBNET=172\.31\.82\.0\/24$/m)
  assert.match(example, /^OUTER_PROXY_ADDRESSES=172\.31\.82\.1$/m)
  assert.match(example, /^RDWEB_SECRETS_DIR=\/etc\/rdweb\/secrets$/m)
  assert.doesNotMatch(example, /RDWEB_WEB_ADDRESS/)
})

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
const turnstileVariants = [
  { name: 'prod', dir: 'deploy/prod', backend: 'backend', web: 'web' },
  { name: 'single', dir: 'deploy/single', backend: 'rdweb', web: null },
]

// 以隔離的 env-file 與暫存秘密目錄渲染 compose 設定；不啟動容器、不讀取宿主 rdweb 設定。
function composeConfig(root, dir, overlay, settings) {
  const secrets = join(root, 'secrets')
  mkdirSync(secrets, { recursive: true })
  const envFile = join(root, 'test.conf')
  writeFileSync(
    envFile,
    Object.entries({
      APP_PUBLIC_URL: 'https://remote.example.test/rdweb',
      APP_BASE_PATH: '/rdweb',
      OUTER_PROXY_ADDRESSES: '172.31.80.1',
      RDWEB_SECRETS_DIR: secrets,
      ...settings,
    })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
  )
  const files = [join(dir, 'compose.yml'), ...(overlay ? [join(dir, 'compose.turnstile.yml')] : [])]
  const result = spawnSync(
    'docker',
    [
      'compose',
      '-p',
      'rdweb-turnstile-config-test',
      ...files.flatMap((file) => ['-f', resolve(file)]),
      '--env-file',
      envFile,
      'config',
      '--format',
      'json',
    ],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME ?? root } },
  )
  return {
    status: result.status,
    stderr: result.stderr,
    config: result.status === 0 ? JSON.parse(result.stdout) : null,
  }
}

for (const v of turnstileVariants) {
  // 停用為預設：不需 overlay 或秘密檔，後端與閘道的開關一致為 false，沒有任何 Turnstile 秘密掛載。
  test(
    `${v.name}: turnstile disabled needs no secret and keeps switches aligned`,
    { skip: !hasCompose },
    () => {
      fixture((root) => {
        const result = composeConfig(root, v.dir, false, {})
        assert.equal(result.status, 0, result.stderr)
        const services = result.config.services
        assert.equal(services[v.backend].environment.TURNSTILE_ENABLED, 'false')
        if (v.web) assert.equal(services[v.web].environment.TURNSTILE_ENABLED, 'false')
        assert.ok(!JSON.stringify(result.config).includes('turnstile_secret_key'))
      })
    },
  )

  // 啟用 overlay：只有後端以 _FILE 取得唯讀秘密，公開欄位必填，web 容器不掛秘密，兩端開關一致。
  test(
    `${v.name}: turnstile overlay mounts the secret only for the backend`,
    { skip: !hasCompose },
    () => {
      fixture((root) => {
        const settings = {
          TURNSTILE_ENABLED: 'true',
          TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
          TURNSTILE_EXPECTED_HOSTNAME: 'remote.example.test',
        }
        const result = composeConfig(root, v.dir, true, settings)
        assert.equal(result.status, 0, result.stderr)
        const services = result.config.services
        const backend = services[v.backend]
        assert.equal(backend.environment.TURNSTILE_ENABLED, 'true')
        assert.equal(backend.environment.TURNSTILE_SITE_KEY, settings.TURNSTILE_SITE_KEY)
        assert.equal(
          backend.environment.TURNSTILE_EXPECTED_HOSTNAME,
          settings.TURNSTILE_EXPECTED_HOSTNAME,
        )
        assert.equal(backend.environment.TURNSTILE_THEME, 'auto')
        assert.equal(
          backend.environment.TURNSTILE_SECRET_KEY_FILE,
          '/run/secrets/turnstile_secret_key',
        )
        assert.ok(!('TURNSTILE_SECRET_KEY' in backend.environment))
        assert.deepEqual(backend.secrets.map((secret) => secret.source).sort(), [
          'secret_key',
          'turnstile_secret_key',
          'vault_key',
        ])
        assert.equal(
          result.config.secrets.turnstile_secret_key.file,
          join(root, 'secrets', 'turnstile_secret_key'),
        )
        if (v.web) {
          const web = services[v.web]
          assert.equal(web.environment.TURNSTILE_ENABLED, 'true')
          assert.equal(web.secrets, undefined)
          assert.ok(!JSON.stringify(web).includes('TURNSTILE_SITE_KEY'))
          assert.ok(!JSON.stringify(web).includes('turnstile_secret_key'))
        }
        const missing = composeConfig(root, v.dir, true, { TURNSTILE_ENABLED: 'true' })
        assert.notEqual(missing.status, 0)
      })
    },
  )

  // compose 檔只引用秘密檔路徑，不以環境變數值、命令列或範例常值提供 Turnstile 秘密。
  test(`${v.name}: turnstile secret never appears as an environment value`, () => {
    for (const file of ['compose.yml', 'compose.turnstile.yml']) {
      const text = readFileSync(join(v.dir, file), 'utf8')
      assert.doesNotMatch(text, /TURNSTILE_SECRET_KEY:/, file)
    }
    const conf = readFileSync(
      join(v.dir, v.name === 'prod' ? 'rdweb.conf.example' : 'single.conf.example'),
      'utf8',
    )
    assert.doesNotMatch(conf, /TURNSTILE_SECRET/)
    assert.match(conf, /^TURNSTILE_ENABLED=false$/m)
  })
}
