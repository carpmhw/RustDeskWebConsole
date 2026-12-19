import { ref } from 'vue'
import { START_LOCATION, createRouter, createWebHistory } from 'vue-router'
import { runtimeBase } from '../utils/basePath'
import { useAuthStore } from '../stores/auth'
import { routeDecision, safeNext, type AppRoute } from './policy'
import { consoleDocument, loginDocumentUrl } from '../login/navigation'
import Login from '../views/Login.vue'
import Security from '../views/Security.vue'
import Overview from '../views/Overview.vue'
import Preferences from '../views/Preferences.vue'
import NotFound from '../views/NotFound.vue'
import Servers from '../views/Servers.vue'
import Targets from '../views/Targets.vue'
import Console from '../views/Console.vue'
import SetPassword from '../views/SetPassword.vue'
import Users from '../views/Users.vue'
import Audit from '../views/Audit.vue'
import Connections from '../views/Connections.vue'

export const router = createRouter({
  history: createWebHistory(runtimeBase() || '/'),
  routes: [
    { path: '/', name: 'overview', component: Overview, meta: { auth: true } },
    { path: '/login', name: 'login', component: Login },
    { path: '/security', name: 'security', component: Security, meta: { auth: true } },
    { path: '/password', name: 'password', component: SetPassword, meta: { auth: true } },
    { path: '/users', name: 'users', component: Users, meta: { auth: true } },
    { path: '/audit', name: 'audit', component: Audit, meta: { auth: true } },
    { path: '/connections', name: 'connections', component: Connections, meta: { auth: true } },
    { path: '/preferences', name: 'preferences', component: Preferences, meta: { auth: true } },
    { path: '/servers', name: 'servers', component: Servers, meta: { auth: true } },
    { path: '/targets', name: 'targets', component: Targets, meta: { auth: true } },
    { path: '/console/:targetId', name: 'console', component: Console, meta: { auth: true } },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: NotFound },
  ],
})

// 啟用 Turnstile 時無法確認身分的暫時錯誤：停在無敏感內容的重試畫面，不自動跳轉登入以免循環。
export const handoffFailed = ref(false)

let loginDocument: Promise<boolean | null> | null = null
let leaving = false
// 每份文件最多成功讀取一次登入設定；失敗回 null 並清除快取，由登入頁自行提供重新讀取。
function loginDocumentEnabled(): Promise<boolean | null> {
  loginDocument ??= useAuthStore()
    .loginConfig()
    .then((config) => config.enabled)
    .catch(() => {
      loginDocument = null
      return null
    })
  return loginDocument
}

// 初始化完成前不誤判匿名；任何直接網址都套用同一MFA規則。
// 啟用 Turnstile 時，需要登入的導覽一律整頁前往獨立登入文件，主控台文件不掛載驗證元件。
router.beforeEach(async (to, from) => {
  const auth = useAuthStore()
  if (auth.phase === 'unknown') {
    try {
      await auth.restore()
    } catch (error) {
      auth.notice = auth.errorCode(error)
      if ((await loginDocumentEnabled()) === true) {
        handoffFailed.value = true
        return false
      }
    }
  }
  const decision = routeDecision(
    { phase: auth.phase, user: auth.user },
    to.name as AppRoute,
    to.meta.auth === true,
  )
  const loginBound = decision === 'login' || (decision === null && to.name === 'login')
  if (loginBound) await auth.logoutSettled()
  // 遠端撤銷失敗時留在主控台文件的登入路由，保留登出重試入口，不整頁導覽。
  if (loginBound && !auth.logoutPending && (await loginDocumentEnabled())) {
    if (from === START_LOCATION && to.name === 'login') {
      consoleDocument.loginMisrouted = true
      return true
    }
    // 同一時間可能有多個來源要求前往登入（登出按鈕與匿名監聽），只發出一次整頁導覽。
    if (leaving) return false
    leaving = true
    window.location.replace(
      loginDocumentUrl(
        decision === 'login' ? { next: safeNext(to.name), message: auth.ended } : to.query,
      ),
    )
    return false
  }
  if (decision)
    return { name: decision, query: decision === 'login' ? { next: safeNext(to.name) } : {} }
  return true
})
