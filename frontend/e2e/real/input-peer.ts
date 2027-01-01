// 各平台核准版本：Linux 為 pinned fixture；Windows 真機目前為 1.5.5，核對上游 1.5.1→1.5.5 差異後採用：
// 協定檔與連線管理視窗未變；方向／編輯／Win 鍵改帶延伸旗標、滑鼠修飾鍵對應調整、剪貼簿擁有者標記改為先寫入，
// 三者均須由真機 oracle 實測，不以差異核對代替。
const APPROVED_VERSION = { linux: '1.5.0', windows: '1.5.5' } as const
// 完整platform／version門檻只用於native驗收，錯誤不回顯peer自報摘要。
export function assertInputPeer(metadata: string | null, platform: 'linux' | 'windows'): void {
  const summary = metadata?.trim()
  const separator = summary?.indexOf(' · ') ?? -1
  if (!summary || separator < 1 || separator + 3 >= summary.length)
    throw new Error('input_peer_summary_unavailable')
  const label = platform === 'linux' ? 'Linux' : 'Windows'
  if (summary.slice(0, separator) !== label) throw new Error('input_peer_platform_mismatch')
  if (summary.slice(separator + 3) !== APPROVED_VERSION[platform])
    throw new Error('input_peer_version_mismatch')
}
