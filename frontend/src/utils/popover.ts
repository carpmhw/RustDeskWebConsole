// 原生 popover 位於 top layer，不受捲動容器裁切；開啟後依觸發鈕位置以 fixed 定位並夾在視窗內。
// 不依賴 CSS anchor positioning，讓尚未支援的瀏覽器也有一致位置；關閉事件不處理。
export function placePopover(event: Event): void {
  const menu = event.target as HTMLElement
  if ((event as ToggleEvent).newState !== 'open') return
  const trigger = document.querySelector<HTMLElement>(`[popovertarget="${menu.id}"]`)
  if (!trigger) return
  const anchor = trigger.getBoundingClientRect()
  const margin = 8
  const left = Math.max(margin, Math.min(anchor.left, innerWidth - menu.offsetWidth - margin))
  const below = anchor.bottom + 4
  const top =
    below + menu.offsetHeight > innerHeight - margin
      ? Math.max(margin, anchor.top - menu.offsetHeight - 4)
      : below
  menu.style.left = left + 'px'
  menu.style.top = top + 'px'
}
