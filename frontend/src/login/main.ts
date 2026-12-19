import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { createRouter, createWebHistory } from 'vue-router'
import LoginApp from './LoginApp.vue'
import Login from '../views/Login.vue'
import { i18n } from '../i18n'
import { runtimeBase } from '../utils/basePath'
import { installUserInvalidSync } from '../utils/userInvalid'
import { LOGIN_DOCUMENT } from './navigation'
import '../styles.css'

// 登入文件只含登入流程，不載入任何主控台頁面；其他路徑一律回到登入。
const router = createRouter({
  history: createWebHistory(runtimeBase() || '/'),
  routes: [
    { path: '/login', name: 'login', component: Login },
    { path: '/:pathMatch(.*)*', redirect: { name: 'login' } },
  ],
})
const app = createApp(LoginApp)
  .use(createPinia())
  .use(i18n)
  .use(router)
  .provide(LOGIN_DOCUMENT, true)
installUserInvalidSync(document)
// 離頁時卸載以取消請求、清除輸入與 MFA 票證並移除驗證元件；若從往返快取恢復則重新載入，
// 讓身分與文件邊界重新判斷，舊輸入、票證與回呼不會復活。
window.addEventListener('pagehide', () => {
  document.body.hidden = true
  app.unmount()
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload()
})
void router.isReady().then(() => app.mount('#app'))
