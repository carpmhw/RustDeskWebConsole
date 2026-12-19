import { createApp } from 'vue'
import App from './App.vue'
import { createPinia } from 'pinia'
import { i18n } from './i18n'
import { router } from './router'
import { installUserInvalidSync } from './utils/userInvalid'
import './styles.css'

installUserInvalidSync(document)
createApp(App).use(createPinia()).use(i18n).use(router).mount('#app')
// 進入往返快取前先隱藏畫面，恢復時重新載入以重新確認身分，避免舊的受保護畫面或回呼復活。
window.addEventListener('pagehide', (event) => {
  if (event.persisted) document.body.hidden = true
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload()
})
