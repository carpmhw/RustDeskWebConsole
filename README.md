<div align="center">
  <img src="frontend/public/favicon.svg" alt="RustDesk Web Console 圖示" width="64" />
  <h1>RustDesk Web Console</h1>
  <p>自架式 RustDesk 瀏覽器遠端主控台</p>
  <p>
    <a href="#功能">功能</a> ·
    <a href="#架構">架構</a> ·
    <a href="#正式部署">正式部署</a> ·
    <a href="#快速啟動開發環境">快速啟動</a> ·
    <a href="#本機開發與驗證">本機開發</a>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later-blue" alt="License: AGPL-3.0-or-later" /></a>
    <img src="https://img.shields.io/badge/.NET-10-512BD4?logo=dotnet&logoColor=white" alt=".NET 10" />
    <img src="https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white" alt="Vue 3" />
    <img src="https://img.shields.io/badge/SQLite-003B57?logo=sqlite&logoColor=white" alt="SQLite" />
    <img src="https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white" alt="Docker" />
    <img src="https://img.shields.io/badge/RustDesk-hbbs%2Fhbbr-024EFF?logo=rustdesk&logoColor=white" alt="RustDesk hbbs/hbbr" />
  </p>
</div>

RustDesk Web Console 使用瀏覽器管理並連線至既有 RustDesk 受控端。前端以 Vue 3 建置，後端使用 ASP.NET Core；RustDesk hbbs／hbbr 仍由你自行部署與管理，本專案不取代 RustDesk server。

> [!IMPORTANT]
> 專案仍在開發中：正式部署（M4）已完成，尚未發布（M5）。目前驗收過的受控端組合為 Windows 11（RustDesk 1.5.5）與 Linux X11（RustDesk 1.5.0），瀏覽器為 Chromium 與 Microsoft Edge；其他用戶端版本、作業系統與瀏覽器尚未驗證。

## 功能

**登入與帳號**

- 帳密登入、TOTP 多因素驗證與備援碼；角色分為管理員、操作員、檢視者。
- 首次登入須變更初始密碼；可檢視與登出登入中的裝置，閒置逾時（預設 60 分鐘）自動登出；單一管理員可用 `recover-admin` 救援。
- 選用 Cloudflare Turnstile 登入保護（預設停用）：啟用後每次帳密登入都須先通過驗證，登入與雙重驗證在獨立登入頁完成，主控台不載入 Cloudflare 內容；設定見部署文件。

**遠端連線**

- 即時影像、縮放、全螢幕、畫質選項與專注模式。專注或全螢幕時，點左側把手可展開或收合懸浮工具列，不改變遠端畫面大小。焦點在工具列內時可按 Esc 收合。
- 工具列的「連線資訊」可展開本次連線的歷時、首幀耗時、編碼、解析度、實際呈現 FPS、自動重試次數與最近中斷原因，以及瀏覽器端每秒量測的接收流量、解碼與繪製時間、丟棄張數和解碼佇列。資訊只在本機顯示，不上傳也不保存。
- 鍵鼠輸入（含拖曳、滾輪、常用快捷鍵與本機中文輸入法），Windows 受控端另有 Ctrl+Alt+Del。
- 手動雙向文字剪貼簿，單次最多 32 KiB，不自動同步。
- 網路中斷時有限次自動重連；權限撤銷、帳號停用或被管理員中斷時不重連。
- 連線失敗時顯示最後確認的階段、原因與建議處理，並可手動複製診斷資訊提供給管理員。內容只有階段、固定錯誤碼、嘗試次數與 UTC 時間，不含目標、帳號、位址或原始錯誤，也不會自動上傳。
- 支援 TCP／WebSocket relay 與反向代理子路徑。

**目標與個人工作區**

- 管理 RustDesk server、目標與存取控制清單（ACL）；目標密碼由後端 Vault 保護，敏感操作需重新驗證。
- 目標可搜尋、依群組整理、批次刪除，並以 CSV 匯入／匯出 metadata（不含密碼與 ACL）。
- 總覽提供快速搜尋、我的最愛與最近連線（最多 20 個），依帳號跨裝置同步並即時套用目前權限；最近連線僅供個人排序，不作稽核用途。
- 目標清單顯示本人最近連線、伺服器名稱與備註；本人時間取自上述最近 20 個目標，被擠出或清除後顯示「無紀錄」，不代表從未連線。管理員另見作用中連線數與保存期內最近一次橋接結束的時間及結果；這些只反映本站的橋接，不代表目標是否在線或曾成功登入。

**系統管理（管理員）**

- 使用者管理：建立、停用、改角色、重設密碼與雙重驗證、雙重驗證政策。
- 作用中連線：檢視、可選每 30 秒自動更新、強制中斷，並可設定閒置逾時（預設 30 分鐘）與單次連線上限（預設 8 小時）。
- 總覽的維運區：使用者與目標總數、作用中連線、近 24 小時登入失敗、近七日趨勢、最近重要事件，以及各伺服器上一次手動 TCP 測試。趨勢以查詢當時往前推七個連續 24 小時區間計算，資料來自本站的資料庫、稽核紀錄與作用中連線；伺服器測試是歷史結果，不代表目前狀態。總覽不提供備份、還原驗證或新版本資訊。
- 稽核紀錄：登入、MFA、設定與目標變更、密碼顯示及連線起訖；可篩選、匯出 CSV，保留天數可設定（預設 365 天）。

**介面**

- 中英文介面，可設定主題與時區偏好。

### 已知限制

- 瀏覽器或作業系統保留的組合鍵（例如部分 Win、Alt+Tab）無法全部轉送；中文輸入只送出確認後的文字，不同步遠端輸入法。
- 「連線資訊」只反映瀏覽器端：靜止畫面的 FPS 會降到 0，不代表斷線或網路不佳；分頁在背景時仍會持續接收畫面並占用流量；繪製時間是瀏覽器繪製呼叫的耗時，不含 GPU 合成。目前沒有網路延遲與波動數值，畫質為手動選擇，不會依網路狀況自動切換檔位。
- 從外網或 VPN 連線時，主控台會依受控端回報的延遲調整影像節奏，網路平穩時張數不受往返延遲限制，連線後約需數秒才達到流暢。頻寬突然不足時會自動收回，期間畫面可能短暫落後，張數也會降低；若持續不足，請改選較低的畫質。早於 RustDesk 1.2.0 或無法辨識版本的受控端，張數仍受往返延遲限制。
- 連線診斷只指出最後確認的階段，不判定故障位置：受控端離線、ID 不存在與 hbbs／hbbr 故障都顯示為建立通道失敗，須由管理員另行檢查。
- 連線異常中斷時，若遠端滑鼠鍵仍處於按下狀態，RustDesk 受控端只會釋放修飾鍵，滑鼠鍵可能需要在遠端再點一次。
- 網頁閒置登出在下一次換發登入憑證時判斷，實際登出時間可能比設定晚最多約 15 分鐘；KV 使用記憶體時，後端重啟會遺失「遠端連線剛結束」的紀錄，剛結束長時間連線的人可能在重啟後被要求重新登入。
- 閒置逾時由瀏覽器依本機鍵盤、滑鼠操作判斷，只用來回收無人使用的連線，不是資安控制；遭竄改的用戶端可以不遵守。單次連線時間上限與管理員強制中斷由伺服器執行。
- Windows 的 Ctrl+Alt+Del 需要受控端系統允許服務送出 SAS（`SoftwareSASGeneration`）；本專案不修改 Windows 原則。
- 啟用 Turnstile 時，新登入需要瀏覽器與後端都能連到 Cloudflare，服務中斷期間無法登入（既有工作階段不受影響）；登入頁與主控台是同源的不同文件，不是跨來源隔離，第三方腳本可接觸登入頁（含雙重驗證步驟）。

## 架構

```text
瀏覽器（Vue 3）
    │ HTTPS／WebSocket
    ▼
web（Nginx 靜態前端與 API／WebSocket 代理）
    │
    ▼
API（ASP.NET Core）── SQLite（正式資料）
    │                └─ 行程內 KV（可選 Redis）
    └─ TCP／WebSocket → 已設定的 hbbs／hbbr → RustDesk 受控端
```

瀏覽器不會指定任意遠端主機；後端只連線至管理員設定並通過驗證的 RustDesk server。SQLite 為單一 API 執行個體設計；Redis 只替換短期 KV，不會讓 SQLite 支援多個 API 執行個體。

## 正式部署

在既有 Docker 主機與既有 nginx（HTTPS）後方長期部署、更新、備份與還原，有兩種形態，功能與資安設定相同：

- 兩容器（`backend`＋`web`）：見 [`deploy/prod/README.md`](deploy/prod/README.md)。
- 單容器（nginx 與後端同一映像，只有一個 compose 服務）：見 [`deploy/single/README.md`](deploy/single/README.md)。

## 快速啟動（開發環境）

需要 Docker Compose 與 Node.js 24（含 Corepack）。以下指令使用 Bash，在專案根目錄執行：

```sh
# 產生僅供本機開發使用的兩把獨立金鑰
export SECRET_KEY="$(node -p "require('node:crypto').randomBytes(32).toString('base64')")"
export VAULT_KEY="$(node -p "require('node:crypto').randomBytes(32).toString('base64')")"
export BOOTSTRAP_ADMIN_USERNAME=admin

# 密碼不會顯示在終端
read -r -s -p '初始管理員密碼（至少 12 字元）: ' BOOTSTRAP_ADMIN_PASSWORD
printf '\n'
export BOOTSTRAP_ADMIN_PASSWORD

APP_BASE_PATH=/rdweb LOG_TIME_ZONE=Asia/Taipei \
  docker compose -f deploy/dev/docker-compose.spikes.yml up -d --build --wait
```

開啟 <http://127.0.0.1:18080/rdweb/>，並使用剛設定的管理員帳密登入。停止開發服務：

```sh
docker compose -f deploy/dev/docker-compose.spikes.yml down
```

> [!WARNING]
> `deploy/dev/docker-compose.spikes.yml` 僅供本機開發與驗收，HTTP 入口綁定 `127.0.0.1`，且未掛載持久化資料 volume。請勿直接公開到網際網路，也不要用它保存正式資料。正式對外服務需要 HTTPS；瀏覽器影像解碼等能力需要安全內容環境（HTTPS 或 localhost）。

## 設定摘要

| 變數                                                   | 用途                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `APP_BASE_PATH`                                        | 應用程式子路徑，例如 `/rdweb`；須與反向代理設定一致。                               |
| `SECRET_KEY`、`VAULT_KEY`                              | 必填且彼此獨立的 Base64 隨機 32-byte 金鑰；沒有預設值。                             |
| `BOOTSTRAP_ADMIN_USERNAME`、`BOOTSTRAP_ADMIN_PASSWORD` | 建立首位管理員；密碼至少 12 個字元。                                                |
| `DATA_PATH`                                            | SQLite 資料庫路徑，預設 `data/app.db`。                                             |
| `REDIS_URL`                                            | 選用 Redis KV；未設定時使用行程內記憶體 KV。                                        |
| `LOG_TIME_ZONE`                                        | JSON log 時區，預設 `UTC`；頁面預設時區為 `Asia/Taipei`。                           |
| `TURNSTILE_ENABLED` 與 `TURNSTILE_*`                   | 選用登入 Turnstile，預設停用；秘密以 `TURNSTILE_SECRET_KEY_FILE` 提供，見部署文件。 |

金鑰與初始密碼請透過程序環境或正式的祕密管理機制注入，不要寫入 `.env`、命令列、Git 或日誌。若需要持久資料，請自行確保 SQLite 資料檔、金鑰和備份的安全保存；目前的 `deploy/dev` Compose 不提供正式部署與備份流程。

## 本機開發與驗證

需要 .NET 10 SDK（依 `global.json`）、Node.js 24（含 Corepack）、`frontend/package.json` 指定的 pnpm、curl 7.83 以上及 Docker Compose。以下指令皆從專案根目錄執行，依變更範圍選用；開發規範見 [`AGENTS.md`](AGENTS.md)。

### 還原與建置

```sh
dotnet tool restore
dotnet restore RdWeb.sln --locked-mode
(cd frontend && corepack pnpm install --frozen-lockfile)
dotnet build RdWeb.sln -c Release --no-restore
```

### 後端一般測試

先啟動測試用 Redis；此篩選會排除需要官方 RustDesk runtime fixture 的案例：

```sh
docker compose -f deploy/dev/docker-compose.redis-test.yml up -d --wait
TEST_REDIS_URL=redis://127.0.0.1:16379 \
  dotnet test RdWeb.sln -c Release --no-build --filter "Category!=RustDeskReal"
docker compose -f deploy/dev/docker-compose.redis-test.yml down
```

### 前端檢查

```sh
(cd frontend && corepack pnpm lint)
(cd frontend && corepack pnpm test)
(cd frontend && corepack pnpm build)
```

### 真實整合與瀏覽器測試

前端 E2E 案例、設定、專用工具與 Docker 環境集中於 [`frontend/e2e/`](frontend/e2e/README.md)。真實 relay、瀏覽器登入、影像與輸入測試使用該目錄的隔離 runner；依測試需求先安裝 Chromium，並準備對應的 Docker／官方 fixture 環境。直接執行 `pnpm e2e` 不會自動準備這些環境。

Windows 真機、SAS 與 IME 測試需要操作者提供 runtime 與對應環境；Linux 測試不能代表 Windows 或完整跨平台支援。已接入 CI 的檢查以 [GitHub Actions workflow](.github/workflows/ci.yml) 為準。

## 專案結構

| 路徑                             | 內容                                                 |
| -------------------------------- | ---------------------------------------------------- |
| `src/RdWeb.Api/`                 | ASP.NET Core API、認證、資料儲存與 RustDesk relay。  |
| `src/RdWeb.Tests/`               | xUnit 單元與整合測試。                               |
| `frontend/`                      | Vue 介面、瀏覽器 API 與 RustDesk Protocol Worker。   |
| `frontend/e2e/`                  | E2E 案例、設定、fixture、工具與專用容器環境。        |
| `deploy/dev/`                    | 共用開發 Compose、API／web 映像與 Redis 測試環境。   |
| `deploy/prod/`、`deploy/single/` | 正式部署：兩容器與單容器的 compose、維運腳本與文件。 |
| `tools/`                         | 共用 fixture、回歸與授權檢查工具。                   |

協定來源與雜湊見 [RustDesk 上游來源說明](src/RdWeb.Api/RustDesk/Protos/UPSTREAM.md)；第三方套件與來源資訊見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
