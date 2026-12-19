import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const gatewayDir = resolve('deploy/dev')

// 建立本測試擁有的暫存目錄與假靜態檔，結束後一律清除。
function fixture(action) {
  const root = mkdtempSync(join(tmpdir(), 'rdweb-gateway-'))
  try {
    const html = join(root, 'html')
    mkdirSync(join(html, 'assets'), { recursive: true })
    writeFileSync(join(html, 'index.html'), '<head><base href="/" /></head>')
    writeFileSync(join(html, 'login.html'), '<head><base href="/" /><!--login--></head>')
    writeFileSync(join(html, 'favicon.svg'), '<svg/>')
    writeFileSync(join(html, 'assets', 'app.js'), 'export {}')
    return action(root, html)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 以 sh source 共用閘道腳本並呼叫驗證與渲染；只傳入明確列出的環境變數。
function render(root, html, overrides = {}) {
  const env = {
    PATH: process.env.PATH,
    GATEWAY_DIR: gatewayDir,
    GATEWAY_HTML_SOURCE: html,
    GATEWAY_RUNTIME_DIR: join(root, 'runtime'),
    GATEWAY_NGINX_CONF: join(root, 'nginx.conf'),
    GATEWAY_LISTEN_PORT: '8000',
    GATEWAY_UPSTREAM: '127.0.0.1:8080',
    APP_BASE_PATH: '/rdweb',
    ...overrides,
  }
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key]
  const result = spawnSync(
    'sh',
    ['-c', `. "$GATEWAY_DIR/render-gateway.sh" && gateway_validate_base && gateway_render`],
    { env, encoding: 'utf8' },
  )
  return { status: result.status, stderr: result.stderr }
}

// listen 與 upstream 由呼叫端決定，兩容器與單容器共用同一份範本。
test('template takes listen port and upstream from the caller', () => {
  fixture((root, html) => {
    assert.deepEqual(render(root, html), { status: 0, stderr: '' })
    const conf = readFileSync(join(root, 'nginx.conf'), 'utf8')
    assert.match(conf, /^\s*listen 8000;$/m)
    assert.match(conf, /^\s*proxy_pass http:\/\/127\.0\.0\.1:8080;$/m)
    assert.match(conf, new RegExp(`^\\s*root ${join(root, 'runtime')};$`, 'm'))
    assert.doesNotMatch(conf, /\$\{/)
  })
})

// 執行期檔案只寫入暫存目錄，映像內靜態目錄維持原樣（容器可唯讀）。
test('runtime files are written outside the static directory', () => {
  fixture((root, html) => {
    assert.equal(render(root, html, { DEFAULT_DISPLAY_TIME_ZONE: 'Asia/Tokyo' }).status, 0)
    const runtime = join(root, 'runtime')
    assert.equal(
      readFileSync(join(runtime, 'index.html'), 'utf8'),
      '<head><base href="/rdweb/" /></head>',
    )
    assert.equal(
      readFileSync(join(runtime, 'config.js'), 'utf8'),
      'window.RDWEB_CONFIG = {basePath:"/rdweb",defaultDisplayTimeZone:"Asia/Tokyo"};\n',
    )
    assert.equal(readFileSync(join(html, 'index.html'), 'utf8'), '<head><base href="/" /></head>')
    for (const name of ['assets', 'favicon.svg']) {
      assert.ok(lstatSync(join(runtime, name)).isSymbolicLink(), name)
      assert.equal(readlinkSync(join(runtime, name)), join(html, name))
    }
  })
})

// 根路徑部署的 base 為空字串，index 維持根 base href。
test('root base path keeps the root base href', () => {
  fixture((root, html) => {
    assert.equal(render(root, html, { APP_BASE_PATH: '/' }).status, 0)
    assert.equal(
      readFileSync(join(root, 'runtime', 'index.html'), 'utf8'),
      '<head><base href="/" /></head>',
    )
  })
})

// 不合法的掛載路徑或顯示時區以 exit 2 拒絕，不回顯輸入、不產生設定。
test('invalid base path or zone is rejected without echo', () => {
  fixture((root, html) => {
    for (const overrides of [
      { APP_BASE_PATH: 'rdweb' },
      { APP_BASE_PATH: '/a//b' },
      { APP_BASE_PATH: '/a/../b' },
      { APP_BASE_PATH: '/a b' },
      { DEFAULT_DISPLAY_TIME_ZONE: 'Asia/Taipei;x' },
    ]) {
      const result = render(root, html, overrides)
      assert.equal(result.status, 2, JSON.stringify(overrides))
      for (const value of Object.values(overrides))
        assert.ok(!result.stderr.includes(value), JSON.stringify(overrides))
      assert.throws(() => lstatSync(join(root, 'nginx.conf')))
    }
  })
})

const TURNSTILE = 'https://challenges.cloudflare.com'

// 解析 CSP 為指令→來源陣列，便於逐項比較。
function directives(policy) {
  return Object.fromEntries(
    policy.split(';').map((part) => {
      const [name, ...sources] = part.trim().split(/\s+/)
      return [name, sources]
    }),
  )
}

// 取出設定檔中所有 Content-Security-Policy 標頭值。
function policies(conf) {
  return [...conf.matchAll(/add_header Content-Security-Policy "([^"]+)" always;/g)].map(
    (match) => match[1],
  )
}

// 取出登入文件 location 區塊的內容；不存在時回 null。
function loginBlock(conf) {
  const match = conf.match(/location ~ \^\(\/rdweb\)\?\/login\/\?\$ \{([\s\S]*?)\n {4}\}/)
  return match ? match[1] : null
}

// 停用或未設定時維持原 CSP，不出現第三方來源；內部登入 HTML 一律不可直接取得。
test('turnstile disabled keeps the original policy and hides the internal login html', () => {
  fixture((root, html) => {
    for (const value of [undefined, '', 'false', 'FALSE']) {
      assert.equal(render(root, html, { TURNSTILE_ENABLED: value }).status, 0, String(value))
      const conf = readFileSync(join(root, 'nginx.conf'), 'utf8')
      assert.ok(!conf.includes(TURNSTILE), String(value))
      assert.equal(policies(conf).length, 1)
      assert.equal(loginBlock(conf), null)
      assert.match(conf, /location ~ \^\(\/rdweb\)\?\/login\\\.html\$ \{ return 404; \}/)
      assert.doesNotMatch(conf, /\$\{/)
    }
  })
})

// 非法開關以 exit 2 拒絕，不回顯輸入、不產生設定。
test('invalid turnstile switch is rejected without echo', () => {
  fixture((root, html) => {
    for (const value of ['yes', '1', 'public-switch-marker']) {
      const result = render(root, html, { TURNSTILE_ENABLED: value })
      assert.equal(result.status, 2, value)
      assert.ok(result.stderr.includes('TURNSTILE_ENABLED'))
      assert.ok(!result.stderr.includes('public-switch-marker'))
      assert.throws(() => lstatSync(join(root, 'nginx.conf')))
    }
  })
})

// 啟用時只有精確的登入入口回應登入文件，CSP 僅在 script-src／frame-src 增加指定來源，其餘安全標頭完整。
test('turnstile enabled maps only the login entry to the login document', () => {
  fixture((root, html) => {
    assert.equal(render(root, html, { TURNSTILE_ENABLED: 'true' }).status, 0)
    const conf = readFileSync(join(root, 'nginx.conf'), 'utf8')
    const block = loginBlock(conf)
    assert.ok(block, 'login location')
    assert.match(block, /try_files \/login\.html =404;/)
    for (const header of [
      'X-Content-Type-Options nosniff',
      'X-Frame-Options DENY',
      'Cache-Control no-store',
      'Referrer-Policy no-referrer',
    ])
      assert.ok(block.includes(`add_header ${header} always;`), header)
    const [base, login] = policies(conf)
    assert.equal(policies(conf).length, 2)
    assert.ok(!base.includes(TURNSTILE))
    const expected = directives(base)
    expected['script-src'] = [...expected['script-src'], TURNSTILE]
    expected['frame-src'] = ["'self'", TURNSTILE]
    assert.deepEqual(directives(login), expected)
    assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(login))
    assert.equal(conf.split(TURNSTILE).length - 1, 2)
    assert.ok(block.includes(TURNSTILE))
    assert.equal(
      readFileSync(join(root, 'runtime', 'login.html'), 'utf8'),
      '<head><base href="/rdweb/" /><!--login--></head>',
    )
    assert.ok(!lstatSync(join(root, 'runtime', 'login.html')).isSymbolicLink())
  })
})

// 閘道渲染不讀取也不輸出 Turnstile 秘密；執行期根目錄只連結映像內靜態檔，取不到秘密路徑。
test('gateway never exposes the turnstile secret', () => {
  fixture((root, html) => {
    const marker = 'public-turnstile-secret-marker'
    assert.equal(
      render(root, html, {
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SECRET_KEY: marker,
        TURNSTILE_SECRET_KEY_FILE: '/run/secrets/turnstile_secret_key',
      }).status,
      0,
    )
    const conf = readFileSync(join(root, 'nginx.conf'), 'utf8')
    assert.ok(!conf.includes(marker))
    assert.ok(!conf.includes('/run/secrets'))
    const runtime = join(root, 'runtime')
    for (const name of readdirSync(runtime)) {
      const path = join(runtime, name)
      if (lstatSync(path).isSymbolicLink()) assert.ok(readlinkSync(path).startsWith(html), name)
      else assert.ok(!readFileSync(path, 'utf8').includes(marker), name)
    }
  })
})
