# 前端端對端測試

所有 E2E 專用來源集中在此；沿用 `frontend/package.json` 的依賴，不需另外安裝套件。

| 目錄          | 內容                                                      |
| ------------- | --------------------------------------------------------- |
| `management/` | 真實 API／Nginx 的認證、管理與 subpath 案例及共用 helpers |
| `real/`       | 真實 RustDesk 登入、影像、輸入、剪貼簿與重連驗收          |
| `ui/`         | 公開 UI harness 與瀏覽器案例                              |
| `codecs/`     | 公開影像 fixture 的原生 WebCodecs harness                 |
| `proxy/`      | loopback 代理工具的 Vitest 與 Playwright 案例             |
| `config/`     | 各 suite 的 Playwright、Vite、Vitest 與 TypeScript 設定   |
| `scripts/`    | 隔離 runner、診斷、工具回歸與 Windows 校準來源            |
| `fixtures/`   | E2E 專用公開測試資料                                      |
| `docker/`     | 測試專用 Compose、RustDesk 映像與入口腳本                 |

產品單元測試仍在 `frontend/src/`；與單元測試共用的公開 codec／clipboard fixture 留在 `frontend/src/rdweb/__fixtures__/`。共用開發環境及 Redis Compose 留在 `deploy/dev/`。

## 常用指令

以下均從儲存庫根目錄執行。`pnpm e2e` 預設只選 management，不會混入其他 suite：

```sh
# 收集管理案例，不啟動服務或瀏覽器
(cd frontend && corepack pnpm e2e --list)

# 真實認證／代理驗收：runner 準備隔離服務及程序環境
bash frontend/e2e/scripts/test-subpaths.sh

# 公開 UI harness：先建置再執行，不連真實 API 或 RustDesk
(cd frontend && corepack pnpm exec vite build --config e2e/config/vite.ui.config.ts)
(cd frontend && corepack pnpm exec playwright test --config e2e/config/playwright.ui.config.ts)

# 公開 codec harness：先驗證／準備固定來源 fixture
node frontend/scripts/prepare-codec-fixtures.mjs
(cd frontend && corepack pnpm exec playwright test --config e2e/config/playwright.codecs.config.ts)

# 代理工具測試與專用型別檢查
(cd frontend && corepack pnpm exec vitest run --config e2e/config/vitest.reconnect-proxy.config.ts)
(cd frontend && corepack pnpm exec tsc --project e2e/config/tsconfig.reconnect.json)
(cd frontend && corepack pnpm exec vue-tsc --noEmit --project e2e/config/tsconfig.ui.json)

# 目錄、runner 與測試註冊回歸；不連操作者的真機
node --test frontend/e2e/scripts/test-e2e-layout.mjs frontend/e2e/scripts/test-m3b3-runner.mjs frontend/e2e/scripts/test-input-registration.mjs
```

其他真實驗收入口為 `scripts/test-m3a-relay.sh`、`test-m3b1-login.sh`、`test-m3b2-video.sh`、`test-m3b3-input.sh` 與各 reconnect runner。直接呼叫 Playwright 不會自動準備官方 runtime、登入憑證或隔離服務；Windows runtime 必須由操作者透過程序環境提供。Windows 真機執行期間，受控端不得有其他控制連線，也不要操作受控端滑鼠鍵盤；記事本移動或縮放後須重新量測幾何（`scripts/measure-windows-editor-geometry.ps1`）。Windows 受控端以新版記事本進行文字 oracle 時，須先在記事本設定關閉「拼字檢查」與「自動更正」；開啟時記事本會在英文字後接空白時偶發吞掉下一個字，與 RdWeb 傳送無關。RustDesk 開源版受控端每次連線都會讓連線管理視窗搶前景，約 3 秒後自動縮小；Windows 路徑在影像就緒後固定等待 `WINDOWS_CM_SETTLE_MS`（`real/windows-timing.ts`）再操作記事本。記事本在點擊後套用 Ctrl+A 較慢，Windows oracle 的連續組合鍵之間固定間隔 `WINDOWS_CHORD_GAP_MS`，模擬真人按鍵節奏。同一點 500ms 內的連續點擊會被判為雙擊而選字，Windows oracle 首次點擊編輯區（`windowsClickAnchor`），之後的接收／貼上前改點記事本標題列空白處（`windowsTitleBarAnchor`，相距 40px），避免負載下點擊晚於 Ctrl+A 被處理而取消全選；錨點偏移依 Windows 11 記事本分頁列＋選單列、約 125% 縮放量測，版面或縮放不同須重新量測。`scripts/test-*.mjs` 包含需要 Docker、PowerShell 或真實 runtime 的診斷，不應將整個 glob 視為一般單元測試。

## 可選回歸套件

`tools/regression-suites.mjs` 依固定套件名稱逐組執行既有 runner，最後列出每個組合的平台、版本、瀏覽器、驗證種類與結果。各 runner 仍可單獨執行。

```sh
# 先預覽組合與實際指令，不啟動任何環境
node tools/regression-suites.mjs deploy --dry-run

# 執行；同一主機一次只跑一個套件
node tools/regression-suites.mjs deploy
```

| 套件      | 範圍                                                                                   | 必要環境                                     |
| --------- | -------------------------------------------------------------------------------------- | -------------------------------------------- |
| `daily`   | 公開 UI harness，以及管理功能在 `/a/b/c + preserve` 的代表路徑；不代表完整部署矩陣     | Docker、Playwright Chromium                  |
| `deploy`  | 兩容器與單容器各六組（三個 base path × `preserve`／`strip`），另含單容器監督行為       | 同上，另需免密碼 sudo                        |
| `longrun` | `/rdweb + preserve` 的重連安全、長時、ingress 與連續 50 次可靠性                       | Docker、Playwright Chromium                  |
| `compat`  | Linux X11／1.5.0 與 Windows 11／1.5.1，各以 Chromium、Edge 執行；另列 Windows 工具契約 | 同上，另需 Microsoft Edge 與 Windows runtime |

| 結果   | 意義                                                                                          |
| ------ | --------------------------------------------------------------------------------------------- |
| 通過   | runner 正常結束，且確實有案例通過                                                             |
| 失敗   | runner 回報失敗或無法啟動，包含缺少 Docker、Playwright Chromium 等工具                        |
| 阻塞   | 缺少 Microsoft Edge 或 Windows runtime，或 runner 以退出碼 2 拒絕；不代表產品失敗，也不算通過 |
| 未執行 | 中斷後未輪到、沒有案例通過，或出現非預期略過                                                  |

- 單一組合失敗不會中止其餘組合。退出碼：`0` 全部通過、`1` 有失敗、`2` 參數錯誤、`3` 沒有失敗但有阻塞或未執行、`130` 中斷。中斷後會等目前組合結束並清理才停止，請勿強制終止。
- 驗證種類分為 `模擬`、`契約`、`隔離整合` 與 `真機`。契約檢查只確認 Windows 工具本身，不能代替真機；缺少 Windows runtime 時，真機組合一律列為阻塞。
- 入口會忽略呼叫端遺留的矩陣變數，避免範圍被縮小；`RDWEB_WINDOWS_*` 只交給真機組合。
- 部署 runner 依階段略過不適用的案例，略過數會列在結果中；其他套件出現略過即視為未執行。
- 執行期間避免同一主機的其他專案建立或移除 Docker 網路。Chromium 偵測到網路介面變動時，會以 `ERR_NETWORK_CHANGED` 中斷尚未取得連線的請求，本機位址也受影響，可能使任一案例逾時。遇到這類失敗應先核對時間，再於主機空閒時完整重跑，不放寬等待或自動重試。
- `longrun` 只判定行為。效能須以下一節的工具在相同條件下比較，沒有基準時不判定改善或退步。可靠性報告已存在時 runner 會拒絕覆寫，須先將 `artifacts/m3b3-linux-reliability.json` 移到其他位置。
- GitHub 手動執行 workflow 時可選 `daily`、`deploy` 或 `longrun`，預設 `full` 維持原本的發布前驗證。`compat` 含真機，只能由操作者在本機執行。單一套件的彙總檢查名稱為 `regression-suite`，不能代替 `main` 的必要檢查 `build-test`。

## 效能與資源量測

`tools/performance.mjs` 以隔離資源重跑固定負載，輸出終端摘要與允許欄位的 JSON 報告。報告預設寫入受 Git 忽略的 `artifacts/performance/`，不含主機名稱、位址、完整命令、畫面或憑證。此工具供人工對照，不列入 CI。

```sh
# 前端首頁入口：同設定建置三次；需先安裝 frontend 依賴
node tools/performance.mjs bundle

# 查詢：暫存 SQLite 內 1,000 目標與 100,000 筆合成稽核；需要 .NET SDK
node tools/performance.mjs query

# 閒置：以正式 compose 建置並預熱兩分鐘，再取樣至少五分鐘與五個健康週期；需要 Docker、cgroup v2 與免密碼 sudo
node tools/performance.mjs idle --deployment single
node tools/performance.mjs idle --deployment split

# 影像：官方 Linux 受控端的真實首幀、FPS 與用量；需要 Docker、cgroup v2 與 Playwright Chromium
node tools/performance.mjs video --resolution 1920x1080
node tools/performance.mjs video --users 4 --samples 8
node tools/performance.mjs video --rtt 100
node tools/performance.mjs video --mode cycles
node tools/performance.mjs video --mode endurance

# 比較：兩側各三輪、環境與負載相同；進階實驗以 --vary 明示唯一變因
node tools/performance.mjs compare --baseline a1.json,a2.json,a3.json --candidate b1.json,b2.json,b3.json
```

- 對照舊版時，以 `git worktree add --detach <目錄> <版本>` 建立隔離來源並安裝其前端依賴，再加上 `--source <目錄>`；不切換目前工作樹。基準與候選交替執行各三輪，期間避免其他高負載工作。
- 退出碼：`0` 完成或可比較、`1` 失敗或中斷、`2` 參數或報告錯誤、`3` 缺少必要環境、`4` 不可比較或樣本不足。時序比較每側至少需 20 筆有效樣本，三輪同方向且差幅高於基準輪間波動才標示改善或退步。
- 首幀從主控台取得目標開始，到真實影格首次繪製且公開時鐘內容可辨識為止；逾時計為失敗，不混入耗時。CPU 百分比以單一核心為 100%。
- 連線間隔配合正式的登入與連線驗證限流。每位使用者每分鐘最多建立 5 次連線，`--tabs` 共用同一帳號，因此 `--tabs 4` 須搭配 `--samples 4`，否則超出的連線會計為失敗。`--mode endurance` 以一般點擊維持使用中，並由正式的八小時上限結束；`--minutes` 或 `--samples` 縮短的長時／連斷測試只供確認流程，一律標示為中斷。
- 閒置情境使用專案 `rdweb-perf-idle`、子網 `172.31.83.0/24` 與埠 `18083`；影像情境使用埠 `18080`／`18081` 與既有測試 stack，已有同名容器時不會接管。結束後移除本次容器與暫存目錄，volumes 與 `rdweb-perf-*` 映像保留供重跑，可在確認後以 `docker image rm` 個別移除。

## 路徑與安全界線

- pnpm／Vite 的工作目錄維持 `frontend/`；Playwright 設定以 `config/` 為基準選取案例，webServer 明確回到 frontend 工作目錄。
- 測試產物仍留在既有忽略的 `frontend/test-results/`、`frontend/.cache/` 或根目錄 `artifacts/`，不與來源 fixture 混放。
- Docker build context 為儲存庫根目錄；console overlay 搭配 `deploy/dev/docker-compose.spikes.yml` 使用，不改共用開發 stack。
- 真實驗收維持禁止 trace、screenshot、video 與自動 DOM snapshot；不得保存憑證或真實剪貼簿內容。runner 只清理自己啟動的資源，預設保留 volumes。
- 登入 Turnstile 預設停用，既有 runner 不需要其秘密或外網。後端 Siteverify 判讀由 xUnit 以注入的 HTTP handler 驗證；不得以官方測試金鑰或成功捷徑代替真實網域驗證，啟用時的瀏覽器流程只能使用模擬元件，並同樣禁止保存認證頁 trace 或畫面。
- 兩個部署 runner 每組另以正式 overlay 切換為啟用、驗證後回復停用：runner 產生隨機秘密檔，測試 override 把後端的 `challenges.cloudflare.com` 指向容器回環，因此啟用時新登入固定得到 `turnstile_unavailable`，完整「驗證通過後登入」只能在獲准的真實測試網域驗證。此案例涵蓋登入文件與主控台的 CSP、無跨來源隔離標頭、既有工作階段經登入文件交接、主控台對 Cloudflare 零請求、WebSocket 與遠端影像、登出，以及容器環境、掛載與 log 不含秘密。

## CI 執行範圍

- 一般 PR 與 `dev`／`main` push 執行建置、前後端單元／整合測試、lint、audit 與授權檢查；一般純文件變更只做文件檢查。
- 診斷工具與目錄／runner 契約只在工具、E2E、共用協定 helper、部署、依賴或工具鏈設定變更時執行；發布前驗證一律包含。
- 指向 `main` 的 PR（包含 `dev → main`，即使只有文件變更）以及手動執行 workflow（預設範圍），執行發布前完整驗證；手動執行另可只選一個回歸套件。合併後的 `main` push 不重複啟動 E2E。
- 發布前管理頁測試分為 `management` 與 `proxy`：前者在 `/a/b/c + preserve` 執行非 `@proxy` 的功能與布局案例，後者在三種 base path × 兩種代理模式執行標記 `@proxy` 的真實登入／refresh／logout、資源路徑、Cookie／redirect／WebSocket 契約。
- 官方瀏覽器登入仍走原六組路徑 × TCP／WS；影像、輸入與有限重連的完整功能案例在 `/a/b/c + preserve` 執行，TCP／WS 皆保留。這是 CI 的分層覆蓋策略，不宣稱每個功能都已跑過原六組矩陣。
- reconnect-security、longrun、ingress 與原始 50 次 reliability 依既有 scope 在 `/rdweb + preserve` 執行；不縮短期限、退避、限流或可靠性序列。公開 UI 與 proxy browser harness 也納入發布前檢查。Windows 原生操作、SAS／IME 與文字診斷仍需操作者 runtime，不由 Linux CI 代替。
- `real/reconnect-routing.ts` 只校準 Main 的 Playwright WebSocket route；Dedicated Worker 不受該 API 攔截，Worker 中斷由 `proxy/worker.spec.ts` 的真 loopback 代理驗證，不將 Main route 的結果視為 Worker 通過。
- 未指定 `RDWEB_E2E_MATRIX` 的管理 runner，以及其他 runner 的預設值，仍保留原本完整矩陣，供需要逐項交叉驗收時執行。
- 正式部署：`deploy`（兩容器，`test-m4-deploy.sh`）與 `deploy-single`（單容器，先跑 `tools/test-single-supervise.mjs` 監督行為，再跑 `test-single-deploy.sh`）在 CI 發布前驗證各執行 `/rdweb + preserve` 一組，含重啟、備份還原與映像秘密檢查；單容器另含由兩容器版備份搬移後真實連線，以及兩版安全標頭一致。兩者的六組矩陣於本機發布前驗收執行（使用 `deploy` 回歸套件，或不設 `RDWEB_M4_*`／`RDWEB_SINGLE_*` 直接執行 runner）。

```sh
# 一組完整管理功能／布局（排除由代理矩陣執行的契約）
RDWEB_E2E_MATRIX=management bash frontend/e2e/scripts/test-subpaths.sh

# 六組代理契約
RDWEB_E2E_MATRIX=proxy bash frontend/e2e/scripts/test-subpaths.sh
```

`build-test` 彙總本次範圍內所有必要 job；失敗、取消與非預期略過均不通過。要阻擋未通過的 `main` 合併，儲存庫分支保護／ruleset 仍須將此檢查設為必要並要求最新分支檢查；workflow 本身不會修改儲存庫管理設定。
