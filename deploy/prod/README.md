# RustDesk Web Console 正式部署（Docker）

本文件說明如何在既有 Docker 主機、既有 nginx（提供 HTTPS）後方長期部署 RustDesk Web Console，以及日常維運（更新、備份、還原、金鑰保管）。所有指令都以本目錄提供的腳本為準。

## 架構

```text
瀏覽器 ──HTTPS──▶ 既有 nginx（外層，TLS）──HTTP──▶ web 容器（nginx，靜態檔＋轉送）──▶ backend 容器（ASP.NET Core）
                                                                                          │
                                                                    另一台主機的 hbbs／hbbr ◀┘
```

- 一個 compose 專案（`rdweb`）包含 `backend` 與 `web` 兩個容器，以 compose 與本目錄腳本整體操作，不需要分別管理兩個容器。
- 資料：SQLite 資料庫在 named volume `rdweb_rdweb-data`（容器內 `/app/data/app.db`）。
- 秘密：`secret_key`、`vault_key`、`bootstrap_admin_password` 以 Docker secrets 檔案掛載到 `/run/secrets`，不放在環境變數值、映像或命令列。
- 兩個容器都以非 root 執行、去除全部 Linux capability；backend 使用唯讀根檔案系統。
- web 只綁 `127.0.0.1:8080`（可調），由既有 nginx 轉入；backend 不對外發布，且只信任 web 容器固定位址（`RDWEB_WEB_ADDRESS`）轉來的用戶端 IP。

## 需求

- Linux Docker 主機，Docker Engine 與 Docker Compose v2（需支援 `docker compose up --wait`）。
- 可用 `sudo` 執行腳本（秘密檔需設定為容器使用者擁有）。
- 既有 nginx 已能提供 HTTPS（憑證由你既有的方式管理）。
- `git`；主機能連到 GitHub（或你的鏡像）取得原始碼與建置時的套件。
- Docker 主機能連到 RustDesk 伺服器（hbbs／hbbr）的 TCP 21116／21117；若伺服器使用 WebSocket，則為 21118／21119。

## 預設路徑

| 用途                   | 路徑                               |
| ---------------------- | ---------------------------------- |
| 原始碼（git checkout） | `/opt/rdweb`                       |
| 非秘密設定             | `/etc/rdweb/rdweb.conf`            |
| 秘密檔目錄             | `/etc/rdweb/secrets/`（root 0700） |
| 備份輸出               | `/var/backups/rdweb/`              |
| 資料                   | Docker volume `rdweb_rdweb-data`   |

設定檔與備份都放在 checkout 之外，更新時工作樹保持乾淨。腳本可用環境變數 `RDWEB_CONF`、`RDWEB_BACKUP_DIR` 改用其他位置。

## 首次安裝

1. 取得指定版本的原始碼（以 tag 為單位部署）：

   ```sh
   sudo git clone https://github.com/carpmhw/RustDeskWebConsole.git /opt/rdweb
   cd /opt/rdweb
   sudo git checkout <tag>
   ```

2. 建立非秘密設定，依註解修改 `APP_PUBLIC_URL`、`APP_BASE_PATH`、`OUTER_PROXY_ADDRESSES` 等：

   ```sh
   sudo install -d -m 0755 /etc/rdweb
   sudo cp deploy/prod/rdweb.conf.example /etc/rdweb/rdweb.conf
   sudo editor /etc/rdweb/rdweb.conf
   ```

   - `APP_PUBLIC_URL` 必須是使用者瀏覽器看到的完整網址，路徑須與 `APP_BASE_PATH` 一致，例如 `https://remote.example.com/rdweb`。
   - `OUTER_PROXY_ADDRESSES` 見下方〈外層 nginx〉。

3. 產生秘密檔（不會覆寫既有檔案）：

   ```sh
   sudo sh deploy/prod/gen-secrets.sh
   ```

   依提示輸入兩次初始管理員密碼（至少 12 字元）；或加 `--generate-password` 由腳本產生並只顯示一次。之後請**另外離線保存 `vault_key`**：遺失後已加密的 TOTP 與目標密碼將無法解開，資料庫備份也無法單獨還原這些資料。

4. 建置映像、建立初始管理員（一次性指令，帳號為 `rdweb.conf` 的 `BOOTSTRAP_ADMIN_USERNAME`），再啟動服務：

   ```sh
   sudo docker compose -p rdweb -f deploy/prod/compose.yml --env-file /etc/rdweb/rdweb.conf build
   sudo docker compose -p rdweb -f deploy/prod/compose.yml -f deploy/prod/compose.bootstrap.yml \
     --env-file /etc/rdweb/rdweb.conf run --rm --no-deps backend bootstrap create-admin
   sudo docker compose -p rdweb -f deploy/prod/compose.yml --env-file /etc/rdweb/rdweb.conf \
     up -d --wait --wait-timeout 300
   ```

   首次建置需下載映像與套件，時間較長。建立管理員的指令成功時不輸出內容（結束碼 0），已有管理員時不會覆寫。`compose.bootstrap.yml` 只用於這一次的 `run`，不要拿來 `up`：長駐容器會持續掛載密碼檔，之後刪檔再重啟就無法啟動。

5. 設定外層 nginx（下一節），重新載入 nginx，以瀏覽器開啟 `APP_PUBLIC_URL` 登入。

6. 首次登入後，到「帳號安全」綁定雙重驗證；需要時可在同頁「變更密碼」。然後刪除初始密碼檔：

   ```sh
   sudo rm /etc/rdweb/secrets/bootstrap_admin_password
   ```

### 另一種方式：進入執行中的容器建立管理員

已刪除密碼檔、或要在服務執行中手動補建管理員時，可進入 backend 容器執行同一指令。密碼在容器內以不回顯方式輸入，不要用 `exec -e BOOTSTRAP_ADMIN_PASSWORD=…`（密碼會留在主機命令列與 shell history）：

```sh
rdweb-compose exec -it backend sh
```

在容器內：

```sh
stty -echo; printf '密碼：'; read -r p; stty echo; echo
BOOTSTRAP_ADMIN_USERNAME=admin BOOTSTRAP_ADMIN_PASSWORD="$p" dotnet RdWeb.Api.dll bootstrap create-admin; echo "exit=$?"
unset p; exit
```

- `exit=0`：成功；已有管理員時也回 0，且不覆寫既有帳號。
- `exit=1`：帳號（3–128 個英數字或 `._-`）或密碼（12–1024 字元）格式不符，或資料庫無法開啟。
- `rdweb-compose` 別名見〈日常操作〉。

### 資料改放主機指定目錄（選用）

預設資料放在 Docker volume。若要改放主機目錄（例如 `/srv/rdweb/data`），請不要直接修改 `compose.yml`（受 git 追蹤，改了會讓 `update.sh` 因工作樹不乾淨而拒絕更新），改用 checkout 外的覆寫檔：

1. 建立目錄，擁有者必須是容器使用者 1654、權限 0700（backend 會檢查並設定資料目錄權限，非擁有者會啟動失敗並顯示 `應用儲存初始化失敗（database／permission）`）：

   ```sh
   sudo install -d -o 1654 -g 1654 -m 0700 /srv/rdweb/data
   ```

2. 建立 `/etc/rdweb/compose.override.yml`：

   ```yaml
   services:
     backend:
       volumes:
         - type: bind
           source: /srv/rdweb/data
           target: /app/data
   ```

   SELinux 主機（RHEL、Rocky、Fedora 等）需在 bind 加上 `bind: { selinux: Z }`；Ubuntu／Debian 不需要。

3. 之後所有 compose 指令都加上 `-f /etc/rdweb/compose.override.yml`（放在 `-f …/compose.yml` 之後），例如別名改為：

   ```sh
   alias rdweb-compose='sudo docker compose -p rdweb -f /opt/rdweb/deploy/prod/compose.yml -f /etc/rdweb/compose.override.yml --env-file /etc/rdweb/rdweb.conf'
   ```

4. 維運腳本以 `RDWEB_COMPOSE_EXTRA` 指定覆寫檔。`sudo` 會清除環境變數，必須寫在 `sudo env` 之後，**每次都要帶**；漏帶時 `restore.sh` 會還原到預設 volume 而不是你的目錄：

   ```sh
   sudo env RDWEB_COMPOSE_EXTRA=/etc/rdweb/compose.override.yml sh /opt/rdweb/deploy/prod/backup.sh
   sudo env RDWEB_COMPOSE_EXTRA=/etc/rdweb/compose.override.yml sh /opt/rdweb/deploy/prod/restore.sh <備份檔>
   sudo env RDWEB_COMPOSE_EXTRA=/etc/rdweb/compose.override.yml sh /opt/rdweb/deploy/prod/update.sh <tag>
   ```

   首次安裝第 4 步的三個指令也要加上 `-f /etc/rdweb/compose.override.yml`。

### 帳號與密碼管理

- **同事帳號**：管理員在「使用者」頁新增帳號（可「自動產生」初始密碼，只顯示一次），以其他管道交給同事。被建立或被管理員重設密碼的帳號，首次登入後必須先設定新密碼才能使用其他功能。
- **自己變更密碼**：任何角色都可在「帳號安全」頁的「變更密碼」輸入目前密碼與新密碼；完成後其他已登入的裝置會被登出。
- **雙重驗證政策**：管理員在「使用者」頁設定「不要求／只要求管理員／要求所有人」，需再次驗證後立即生效。
- **登入裝置**：管理員在「使用者」頁按該帳號的「登入裝置」，可看到他登入中的裝置並登出單一或全部（例如同事遺失電腦時），只需確認，帳號與密碼不變，進行中的遠端連線一併中斷，稽核會記錄執行的管理員。使用者也可在「帳號安全」頁「登出其他所有裝置」。
- **網頁閒置登出**：「使用者」頁下方設定閒置時間（0 或 30–1440 分鐘，預設 60；0 表示關閉），儲存需再次驗證。超過時間沒有使用的登入，下次操作時需重新登入；實際登出可能再晚最多約 15 分鐘，遠端連線進行中視為使用中。

### 管理員忘記密碼或遺失雙重驗證裝置

還有其他管理員時，請他在「使用者」頁重設你的密碼（及雙重驗證）。只有一位管理員時，在 Docker 主機上執行救援指令（能 `exec` 進容器即代表已具主機權限，網頁上沒有此功能）：

```sh
rdweb-compose exec -it backend sh
```

在容器內（新密碼以不回顯方式輸入，不會留在主機命令列或 shell history）：

```sh
stty -echo; printf '新密碼：'; read -r p; stty echo; echo
RECOVER_ADMIN_PASSWORD="$p" dotnet RdWeb.Api.dll recover-admin <管理員帳號> --reset-totp; echo "exit=$?"
unset p; exit
```

- 只重設密碼時省略 `--reset-totp`；加上時會同時清除驗證器與備援碼。
- 成功輸出 `{"status":"ok","totp_reset":true}`（或 `false`），帳號會被重新啟用、所有登入工作階段失效，並要求下次登入後先設定新密碼；若系統要求雙重驗證，接著重新綁定。
- 指令在服務之外執行，無法中斷**已在進行中的遠端連線**。若懷疑帳號外洩，完成後執行 `rdweb-compose restart backend` 立即中斷所有進行中的連線（其他使用者需重新連線）。
- `exit=1` 時錯誤輸出為固定分類：`not_admin`（帳號不存在或不是管理員）、`invalid_password`（密碼須 12–1024 字元），或資料庫錯誤分類。
- 密碼不可放在 `recover-admin` 的命令列參數；也可改用 `RECOVER_ADMIN_PASSWORD_FILE` 指向容器內的檔案。

## 外層 nginx

`nginx/` 提供兩份範例，放在既有 nginx 的 `http {}` 內（例如 `/etc/nginx/conf.d/rdweb.conf`）：

| 範例                   | 適用情況                                   |
| ---------------------- | ------------------------------------------ |
| `preserve-prefix.conf` | 外層把含子路徑的原始路徑轉給 web（建議）。 |
| `strip-prefix.conf`    | 外層在轉送前去掉子路徑。                   |

兩者對應用程式的效果相同，擇一即可。替換範例中的佔位字：

- `__SERVER_NAME__`：對外網域。
- `__CERT__`、`__KEY__`：既有 TLS 憑證與私鑰路徑。
- `__BASE__`：`APP_BASE_PATH`，不含結尾斜線，例如 `/rdweb`；部署在網域根目錄時改為空字串，並刪除標示「子路徑專用」的那一行。
- `__UPSTREAM__`：`rdweb.conf` 的 `RDWEB_BIND`，預設 `127.0.0.1:8080`。

若你的 nginx 已有相同網域的 `server`，只要把範例中的 `map` 與 `location` 區塊併入既有設定即可。範例已包含 WebSocket 升級、3600 秒逾時與關閉緩衝，這些是遠端桌面長連線所必需。

### `OUTER_PROXY_ADDRESSES`（真實用戶端 IP）

web 容器只採信這裡列出的來源所送來的 `X-Forwarded-For`，藉此把真實用戶端 IP 交給後端做限流與稽核；其他來源送來的 `X-Forwarded-For` 一律不採信。值為逗號分隔的 IPv4／IPv6 位址或 CIDR，不接受 `0.0.0.0/0`、`::/0`。

- **nginx 與本服務在同一台主機**，連到 `127.0.0.1:8080`：容器看到的來源是 compose 網路的 gateway，預設 `172.31.80.1`（即 `RDWEB_SUBNET` 的 `.1`）。使用範例預設值即可。
- **nginx 在另一台主機**：把 `RDWEB_BIND` 改為本機對內網卡位址（例如 `192.168.1.20:8080`），並以防火牆限制只有 nginx 主機能連入；`OUTER_PROXY_ADDRESSES` 設為 nginx 主機的 IP。

設定錯誤時服務仍可使用，但稽核與限流看到的會是 nginx 的位址而非用戶端位址。

## 登入 Cloudflare Turnstile（選用）

預設停用。停用時不需要任何新設定或秘密檔，登入頁與主控台都不會連線 Cloudflare，離線或受限網路的部署不受影響。啟用後，每次帳密登入都必須先通過 Cloudflare Turnstile（免費方案的 Managed Widget），後端驗證通過才會檢查密碼；直接呼叫 API 也一樣，因此自行撰寫的登入腳本或舊版前端必須更新後才能在啟用後登入。

### 前置條件

- 在 Cloudflare 主控台建立 Turnstile Widget，模式選 **Managed**，Hostname 只登記使用者實際開啟的網域（`APP_PUBLIC_URL` 的主機名稱）。網域不需要使用 Cloudflare DNS 或 CDN。
- 瀏覽器與 Docker 主機都要能以 HTTPS 連到 `https://challenges.cloudflare.com`：瀏覽器載入驗證元件，backend 呼叫固定的 Siteverify 端點。
- 對外服務需為 HTTPS（`APP_PUBLIC_URL` 使用 `https://`）。

### 設定欄位

| 設定                          | 位置             | 說明                                                                                     |
| ----------------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| `TURNSTILE_ENABLED`           | `rdweb.conf`     | `true` 或 `false`（預設）；backend 與 web 共用，其他值會讓服務拒絕啟動。                 |
| `TURNSTILE_SITE_KEY`          | `rdweb.conf`     | Widget 的 Site key，屬公開值，會出現在登入頁。                                           |
| `TURNSTILE_EXPECTED_HOSTNAME` | `rdweb.conf`     | 單一主機名稱，不含協定、埠、路徑或萬用字元；驗證結果的主機不同（大小寫除外）即拒絕登入。 |
| `TURNSTILE_THEME`             | `rdweb.conf`     | `auto`（預設）、`light` 或 `dark`。                                                      |
| `turnstile_secret_key`        | 秘密目錄內的檔案 | Widget 的 Secret key；只以唯讀秘密檔掛給 backend，web 容器取不到。                       |

Secret key 不可寫進 `rdweb.conf`、環境變數值或命令列。

### 啟用

1. 建立秘密檔。執行後貼上 Secret key 並按 Enter（輸入不會顯示）：

   ```sh
   sudo sh -c 'umask 077; stty -echo; IFS= read -r key; stty echo; printf "%s" "$key" > /etc/rdweb/secrets/turnstile_secret_key; chown 1654:1654 /etc/rdweb/secrets/turnstile_secret_key; chmod 0400 /etc/rdweb/secrets/turnstile_secret_key'
   ```

2. 編輯 `/etc/rdweb/rdweb.conf`：`TURNSTILE_ENABLED=true`，並填入 `TURNSTILE_SITE_KEY`、`TURNSTILE_EXPECTED_HOSTNAME`（必要時 `TURNSTILE_THEME`）。
3. 疊加 `compose.turnstile.yml` 套用。之後的日常操作與更新也都要帶這個 overlay，建議改用下列別名：

   ```sh
   alias rdweb-compose='sudo docker compose -p rdweb -f /opt/rdweb/deploy/prod/compose.yml -f /opt/rdweb/deploy/prod/compose.turnstile.yml --env-file /etc/rdweb/rdweb.conf'
   rdweb-compose up -d --wait
   # backup.sh／restore.sh／update.sh 每次都以 RDWEB_COMPOSE_EXTRA 疊加同一檔案（已有其他覆寫檔時以空白分隔一併列出）
   sudo env RDWEB_COMPOSE_EXTRA=/opt/rdweb/deploy/prod/compose.turnstile.yml sh /opt/rdweb/deploy/prod/update.sh <新 tag>
   ```

4. 以新的瀏覽器視窗開啟登入頁：密碼欄下方應出現安全驗證，完成驗證、帳密與雙重驗證後會整頁切換回主控台。

設定不完整（缺值、主機格式錯誤、秘密檔不存在或擁有者不對）時 backend 會拒絕啟動，log 只指出欄位名稱。

### 啟用後的行為與信任範圍

- 只有帳密登入需要驗證；雙重驗證、refresh、改密碼、登出與已建立的工作階段及遠端連線都不需要，Cloudflare 故障也不會撤銷既有登入。
- Cloudflare 判定無效、過期或重複使用時顯示「請重新完成安全驗證」；Siteverify 逾時（5 秒）、連不上或回應異常時顯示「驗證服務暫時無法使用，請稍後重試」並拒絕新登入，不會自動放行。驗證失敗也會計入既有的登入限流，但不計入帳號的密碼錯誤次數。
- `/login` 改由獨立的登入文件回應，帳密與雙重驗證都在這份文件完成；只有這份文件的 CSP 允許 `https://challenges.cloudflare.com` 的腳本與 iframe。登入完成後整頁切換到主控台文件，主控台維持原 CSP，不載入或連線 Cloudflare。
- 這是同源的兩份文件，不是跨來源隔離：Cloudflare 腳本在登入文件內可接觸登入表單、雙重驗證畫面與登入回應；進入雙重驗證時會移除元件，但無法撤銷已執行的程式。可接受此信任範圍再啟用。
- 資料處理：瀏覽器端的 Turnstile 會把瀏覽器與互動訊號送往 Cloudflare；backend 只送出 Secret key 與一次性 token，不送使用者 IP、帳號或密碼。請依組織政策評估 Cloudflare 的隱私條款。
- 外層 nginx 不可自行對 `/login` 加上另一個 `Content-Security-Policy`：瀏覽器會同時套用兩個策略，驗證元件會被擋下。

### 輪替 Secret key

在 Cloudflare 主控台輪替 Secret key 後，依〈啟用〉步驟 1 覆寫秘密檔（先 `sudo rm /etc/rdweb/secrets/turnstile_secret_key`），再 `rdweb-compose up -d --wait --force-recreate backend` 讓 backend 重新讀取。Site key 變更只需修改 `rdweb.conf` 後套用。

### 疑難排解

| 現象                                     | 檢查                                                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| backend 啟動失敗，log 提到 `TURNSTILE_…` | 對應欄位缺值或格式錯誤；啟用時忘了疊加 `compose.turnstile.yml`；秘密檔不存在、為空或擁有者不是 1654。                          |
| 登入頁顯示「無法載入安全驗證」           | 瀏覽器或網路封鎖 `challenges.cloudflare.com`；外層代理對 `/login` 另加了 CSP。可按「重新驗證」重試。                           |
| 一律顯示「請重新完成安全驗證」           | `TURNSTILE_EXPECTED_HOSTNAME` 與使用者開啟的網域不同，或 Widget 未登記該網域；Site key 與 Secret key 不屬於同一個 Widget。     |
| 一律顯示「驗證服務暫時無法使用」         | Docker 主機連不到 `challenges.cloudflare.com`（防火牆、DNS）；Secret key 錯誤。`rdweb-compose logs backend` 只會顯示失敗分類。 |
| 登入頁顯示「登入頁面設定不正確」         | web 與 backend 的 `TURNSTILE_ENABLED` 不一致，或外層代理改寫了 `/login` 路徑；確認兩者都以同一份 `rdweb.conf` 重建。           |

### 停用與受限網路回復

合法使用者普遍無法登入（例如 Cloudflare 中斷或網路政策封鎖）時：

1. 必要時先把管理入口限制在受信任網路（外層 nginx 或防火牆）。
2. 在 `rdweb.conf` 設 `TURNSTILE_ENABLED=false`，改回不含 overlay 的指令套用：`sudo docker compose -p rdweb -f /opt/rdweb/deploy/prod/compose.yml --env-file /etc/rdweb/rdweb.conf up -d --wait`（backend 與 web 會一起重建）。
3. 以新的瀏覽器視窗確認登入頁沒有安全驗證、帳密與雙重驗證可正常使用。資料 volume、限流與雙重驗證設定都會保留；秘密檔可留待再次啟用。

## 新增 RustDesk 伺服器

hbbs／hbbr 在另一台主機。以管理員登入後在「伺服器」頁新增：

- ID 伺服器與中繼伺服器填 `主機:port`（例如 `192.168.1.30:21116`、`192.168.1.30:21117`），公鑰填 hbbs 的 `id_ed25519.pub` 內容。
- 伺服器位址若是私有網段（例如區網 `192.168.x.x`、`10.x.x.x`），必須勾選「明確允許私網／同機端點」；預設會拒絕私網位址。
- 連線失敗時先確認 Docker 主機能連到上述 port（例如 `nc -vz 192.168.1.30 21116`）。

## 日常操作

為方便操作，可設定別名（之後的 `rdweb-compose` 都指這個）：

```sh
alias rdweb-compose='sudo docker compose -p rdweb -f /opt/rdweb/deploy/prod/compose.yml --env-file /etc/rdweb/rdweb.conf'
```

| 操作           | 指令                                                         |
| -------------- | ------------------------------------------------------------ |
| 查看狀態與健康 | `rdweb-compose ps`                                           |
| 查看 log       | `rdweb-compose logs --tail 200 backend web`                  |
| 停止／啟動     | `rdweb-compose stop`／`rdweb-compose up -d --wait`           |
| 修改設定後套用 | 編輯 `/etc/rdweb/rdweb.conf` 後 `rdweb-compose up -d --wait` |

log 為 JSON，預設時間為 UTC（`LOG_TIME_ZONE` 可改）。log 不含密碼、金鑰與票證。

### 健康檢查

- backend 每 30 秒執行映像內的 `/usr/local/bin/rdweb-api-healthcheck`，連續 4 次失敗才判定 `unhealthy`；單次逾時 5 秒，啟動寬限 10 秒。探測直接連容器內的 `/api/v1/health`，只有 HTTP 2xx、內容不超過 4096 位元組且 `status` 為 `ok` 才算成功；不經代理、不跟隨轉址、不輸出回應內容，也不另外啟動 .NET。
- web 維持每 10 秒、連續 6 次失敗的檢查；web 只在 backend 首次健康後才啟動。
- 故障偵測與恢復時間：後端開始故障到顯示 `unhealthy` 約需 90–120 秒，另加每次探測耗時；後端恢復後，最多約再等一個 30 秒週期加探測時間才轉回 `healthy`。`unhealthy` 只是狀態標示，Docker 不會因此自動重啟容器。
- 手動檢查：`rdweb-compose ps` 看目前狀態；`rdweb-compose exec backend /usr/local/bin/rdweb-api-healthcheck; echo $?` 執行與週期探測相同的檢查，`rdweb-compose exec backend dotnet RdWeb.Api.dll healthcheck; echo $?` 執行原本的 .NET 檢查，結束碼 0 表示健康。
- `compose.yml` 與映像必須同一版本：新版 `compose.yml` 會呼叫只存在於新版映像的探測程式，搭配舊映像時 backend 會一直不健康，web 也不會啟動。`update.sh` 會在同一次 `git checkout` 後重新建置，一般更新不需額外處理；回退時依下方〈更新〉的步驟換回舊版 checkout 並重新建置，讓 `compose.yml` 與映像一起回到舊版。

## 更新

```sh
sudo sh /opt/rdweb/deploy/prod/update.sh <新 tag>
```

腳本依序：檢查工作樹乾淨 → `git fetch --tags` → 確認 tag 存在 → 線上備份 → `git checkout <tag>` → 重新建置 → 啟動並等待兩個服務都健康（上限 120 秒）。備份失敗時不會切換版本。

切換版本後若建置或啟動失敗，腳本會印出回到前一版本的三個指令，請依序執行：

1. `git checkout` 回前一版本；
2. 重新建置舊版映像；
3. 以本次更新前的備份執行 `restore.sh --yes --skip-backup <備份檔>`。

新版啟動時可能已升級資料庫，舊版程式不能直接沿用，所以必須先換回舊版映像、再還原更新前的備份；更新開始後新增的資料會遺失。

## 備份

```sh
sudo sh /opt/rdweb/deploy/prod/backup.sh            # 輸出到 /var/backups/rdweb/
sudo sh /opt/rdweb/deploy/prod/backup.sh /其他目錄
```

- 線上備份，服務不中斷；使用 SQLite 備份 API，含尚未寫回主檔的已提交資料，並在完成前檢查完整性。
- 檔名為 `rdweb-<UTC 時間>-<編號>.db`，權限 0600。
- 備份**不含**任何金鑰。還原後要讀取 TOTP 與目標密碼，需要原本的 `vault_key`（以及 `secret_key`，否則所有人需重新登入）。請把 `/etc/rdweb/secrets/` 另外離線保管，不要和資料庫備份放在一起。
- 需要定期備份時，可自行加入 root 的 crontab，例如每日 03:00：`0 3 * * * sh /opt/rdweb/deploy/prod/backup.sh`，並自行清理舊檔。

## 還原

```sh
sudo sh /opt/rdweb/deploy/prod/restore.sh /var/backups/rdweb/rdweb-<時間>-<編號>.db
```

- 會要求輸入 `yes` 確認（`--yes` 可略過）。
- 流程：先線上備份目前資料 → 停止服務 → 驗證備份完整性與資料庫版本 → 取代資料庫 → 啟動並等待健康。
- 備份的資料庫版本比目前程式新時拒絕還原（結束碼 3），現有資料不變；請先更新到相同或更新版本再還原。
- 服務已無法啟動、無法先做線上備份時，可加 `--skip-backup`。
- 已登入的使用者需重新登入；進行中的遠端連線會中斷。

## 稽核紀錄

管理員在導覽列的「稽核」頁查詢與匯出紀錄（登入、雙重驗證、設定與目標變更、目標密碼顯示、每次連線的開始／結束與時長）。

- 匯出的 CSV 同時有 UTC 時間與「顯示偏好」時區的時間；單次最多 50,000 筆，超過時請縮小時間範圍。每次匯出本身也會記入稽核。
- 同頁下方可設定保留天數（30–3650，預設 365），儲存需再次驗證。服務每天自動刪除超過期限的紀錄，刪除後無法復原。
- SQLite 刪除資料後檔案不會自動縮小，空間會留給之後的紀錄重複使用；不縮小不影響正確性。確實需要縮小時，在主機上（需安裝 `sqlite3`）壓縮一份備份再還原，還原期間服務會短暫停止：

  ```sh
  sudo sh /opt/rdweb/deploy/prod/backup.sh            # 記下輸出的備份檔路徑
  sudo cp /var/backups/rdweb/rdweb-<時間>-<編號>.db /var/backups/rdweb/compact.db
  sudo sqlite3 /var/backups/rdweb/compact.db 'VACUUM;'
  sudo sh /opt/rdweb/deploy/prod/restore.sh --yes /var/backups/rdweb/compact.db
  ```

## 作用中連線與連線管控

管理員在導覽列的「連線」頁查看目前的遠端連線（使用者、目標、開始時間、已連線時間、來源 IP、流量），按「重新整理」更新列表。

- 按「中斷」並確認後，該連線立即結束，使用者畫面顯示「已被管理員中斷」，不會自動重連。稽核同時記錄中斷的管理員與被中斷的使用者。
- 同頁下方可設定閒置逾時（0 或 5–480 分鐘，預設 30）與單次連線時間上限（0 或 1–24 小時，預設 8）；0 表示關閉。儲存需再次驗證，新設定只套用於之後建立的連線。
- 閒置由瀏覽器判斷：一段時間沒有鍵盤、滑鼠操作即提示，60 秒內沒有回應就結束連線。這只用來回收無人使用的連線，遭竄改的用戶端可以不遵守；時間上限與強制中斷由伺服器執行。
- 達到時間上限或閒置結束的連線不會自動重連，使用者需要時可手動重新連線，並從頭計時。

## 金鑰保管與輪替

- `secret_key`：簽署登入權杖。更換後所有人需重新登入，不影響資料。
- `vault_key`：加密 TOTP 與目標密碼。**不可直接更換**，必須以 `rotate-key` 重新加密資料庫內容：

```sh
cd /opt/rdweb
sudo sh deploy/prod/backup.sh
# 產生新金鑰（暫存於秘密目錄，擁有者為容器使用者 1654）
sudo sh -c 'umask 077; head -c 32 /dev/urandom | base64 | tr -d "\n" > /etc/rdweb/secrets/vault_key.new; chown 1654:1654 /etc/rdweb/secrets/vault_key.new; chmod 0400 /etc/rdweb/secrets/vault_key.new'
rdweb-compose stop
# 舊版本號為 rdweb.conf 的 VAULT_KEY_VERSION（預設 1），新版本號須更大
rdweb-compose run --rm --no-deps \
  -e ROTATE_OLD_VERSION=1 -e ROTATE_NEW_VERSION=2 \
  -e ROTATE_OLD_KEY_FILE=/run/secrets/vault_key -e ROTATE_NEW_KEY_FILE=/run/rotate/vault_key.new \
  -v /etc/rdweb/secrets/vault_key.new:/run/rotate/vault_key.new:ro \
  backend rotate-key
```

成功時只輸出輪替筆數與新版本號。接著：

1. 把舊金鑰移出（離線保存一段時間後再銷毀）並換上新金鑰：`sudo mv /etc/rdweb/secrets/vault_key /root/vault_key.v1 && sudo mv /etc/rdweb/secrets/vault_key.new /etc/rdweb/secrets/vault_key`。
2. 把 `/etc/rdweb/rdweb.conf` 的 `VAULT_KEY_VERSION` 改為新版本號。
3. `rdweb-compose up -d --wait`，並登入確認目標連線與 TOTP 正常。

輪替失敗時資料庫不變，刪除 `vault_key.new` 後以 `rdweb-compose up -d --wait` 恢復即可。

輪替前的備份是以舊 `vault_key` 加密：日後若要還原輪替前的備份，需先換回對應的舊金鑰與 `VAULT_KEY_VERSION`，因此舊金鑰應保存到不再需要那些備份為止。

## 疑難排解

| 現象                                          | 檢查                                                                                                                                                                                    |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker compose` 提示 `請在 rdweb.conf 設定…` | 指令缺少 `--env-file /etc/rdweb/rdweb.conf`，或設定檔缺少該項。                                                                                                                         |
| backend 一直不健康                            | `rdweb-compose logs backend`；常見原因為秘密檔不存在、權限或擁有者不是 1654、`APP_PUBLIC_URL` 與 `APP_BASE_PATH` 不一致。                                                               |
| 更新或回退後 backend 不健康、log 正常         | `compose.yml` 與映像版本不一致（見〈健康檢查〉）；確認 checkout 版本後執行 `rdweb-compose build` 與 `rdweb-compose up -d --wait`。                                                      |
| `應用儲存初始化失敗（database／permission）`  | 資料目錄（改放主機目錄時）擁有者不是 1654 或無法寫入，執行 `sudo chown -R 1654:1654 <目錄> && sudo chmod 0700 <目錄>`。`database／sqlite` 表示資料庫檔損毀或不是 SQLite，請以備份還原。 |
| web 啟動即結束                                | `rdweb-compose logs web`；`OUTER_PROXY_ADDRESSES` 或 `APP_BASE_PATH` 格式不合法會直接拒絕啟動。                                                                                         |
| 頁面空白或資源 404                            | 外層 nginx 的 `__BASE__` 與 `APP_BASE_PATH` 不一致，或根目錄部署未刪除「子路徑專用」行。                                                                                                |
| 登入或連線一律被拒（HTTP 403）                | 瀏覽器網址與 `APP_PUBLIC_URL`（協定、網域、port）不一致；後端以此檢查 Origin。                                                                                                          |
| 遠端畫面連不上、立即斷線                      | 外層 nginx 缺少 WebSocket 升級標頭或逾時設定；伺服器為私網位址卻未勾選允許私網；Docker 主機連不到 hbbs／hbbr。                                                                          |
| 啟動時報子網衝突                              | 修改 `RDWEB_SUBNET`，並同步 `RDWEB_WEB_ADDRESS`（須在新子網內）與 `OUTER_PROXY_ADDRESSES` 的 gateway 位址。                                                                             |

## 其他反向代理的必要條件（未驗證）

正式驗證只涵蓋 nginx。若改用其他反向代理，至少需要：TLS 終止、轉送 WebSocket 升級（`Upgrade`／`Connection`）、長連線逾時至少 3600 秒並關閉回應緩衝、保留 `Host`、以「附加」方式設定 `X-Forwarded-For`、子路徑保留或剝除擇一並與 `APP_BASE_PATH` 一致，以及把它連到 web 的來源位址填入 `OUTER_PROXY_ADDRESSES`。
