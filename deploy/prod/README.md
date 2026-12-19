# RustDesk Web Console 正式部署（兩容器）

瀏覽器經外層 nginx（HTTPS）連到 `web`，再由 `web` 轉送 API 與 WebSocket 到 `backend`。只有 `web` 發布主機連接埠。兩個容器都以非 root 執行，移除所有 Linux capability；後端根檔案系統唯讀。

只需要一個服務時，請看[單容器部署](../single/README.md)。以下指令適用於兩容器版。

## 需求

- Linux、sudo、Git、Docker Engine、支援 `up --wait` 的 Docker Compose v2 以上，以及已備妥 HTTPS 憑證的 nginx。
- 建置主機可取得原始碼、映像和套件。後端可連到既有 hbbs／hbbr 的實際監聽埠（常見 TCP 21116／21117 或 WebSocket 21118／21119）。

## 首次安裝

### 1. 取得原始碼與設定

以下使用 Bash。已有 checkout 時先確認版本，勿覆寫現有設定。新安裝可直接建置目前取出的版本；如有指定版本，先切換至已確認的 tag 或 commit。

```bash
sudo git clone https://github.com/carpmhw/RustDeskWebConsole.git /opt/rdweb
cd /opt/rdweb
sudo install -d -m 0755 /etc/rdweb
sudo cp deploy/prod/rdweb.conf.example /etc/rdweb/rdweb.conf
sudo editor /etc/rdweb/rdweb.conf
```

依[設定範例](rdweb.conf.example)修改 `APP_PUBLIC_URL`（例如 `https://remote.example.com/rdweb`）、`APP_BASE_PATH`（對應 `/rdweb`，根目錄用 `/`）及[外層代理位址](#外層-nginx)。設定檔只放非秘密值。

### 2. 準備指令與秘密

下列兩個 Bash 函數供本頁後續指令使用。**每次開新終端都要重新定義，並填回正在使用的覆寫檔**。`extra` 預設為空；如需[自訂資料目錄](#自訂資料目錄)，在首次建置前設定。

```bash
dir=/opt/rdweb/deploy/prod
conf=/etc/rdweb/rdweb.conf
extra=()
# 讓所有 Compose 操作依相同順序套用覆寫檔。
rdweb-compose() {
  local file files=(-f "$dir/compose.yml")
  for file in "${extra[@]}"; do files+=(-f "$file"); done
  sudo docker compose -p rdweb --env-file "$conf" "${files[@]}" "$@"
}
# 維運腳本另讀環境變數，須傳入同一組設定。
rdweb-maint() {
  sudo env RDWEB_CONF="$conf" RDWEB_COMPOSE_EXTRA="${extra[*]}" sh "$dir/$1.sh" "${@:2}"
}
```

覆寫檔使用不含空白的絕對路徑。腳本以空白拆分 `RDWEB_COMPOSE_EXTRA`；排程也要傳入此變數及自訂的 `RDWEB_CONF`、`RDWEB_BACKUP_DIR`。漏帶資料掛載設定可能還原到錯誤的 volume。

```bash
sudo sh "$dir/gen-secrets.sh"
```

輸入 12–1024 字元的初始密碼，或加 `--generate-password` 產生一次性顯示的密碼。腳本拒絕覆寫，預設寫入 `/etc/rdweb/secrets`（目錄 0700、檔案 0400、檔案擁有者 UID 1654）。自訂 `RDWEB_SECRETS_DIR` 時也要把目錄當成腳本參數，並替換下文路徑。

**將 `vault_key` 和 `secret_key` 另行離線保存，與資料庫備份分開。** 遺失 `vault_key` 將無法解密 TOTP 與目標密碼。秘密只透過 Docker secrets 掛入 `/run/secrets`，勿寫進設定檔、命令列、映像或 Git。

### 3. 建置、建立管理員與啟動

```bash
rdweb-compose build
rdweb-compose -f "$dir/compose.bootstrap.yml" run --rm --no-deps backend bootstrap create-admin
rdweb-compose up -d --wait --wait-timeout 300
```

`compose.bootstrap.yml` **只用於這次 `run`，不可用於 `up`**。帳號取自 `BOOTSTRAP_ADMIN_USERNAME`；已有管理員時回傳 0，不覆寫。設定好外層 nginx 後開啟 `APP_PUBLIC_URL`，確認可登入，在「帳號安全」綁定雙重驗證，再執行 `sudo rm /etc/rdweb/secrets/bootstrap_admin_password`。

## 外層 nginx

從 [保留前綴](nginx/preserve-prefix.conf)（建議）或[剝除前綴](nginx/strip-prefix.conf)擇一，依檔頭註解替換網域、憑證、私鑰、`__BASE__` 和 `__UPSTREAM__`（填 `RDWEB_BIND`）。根目錄部署將 `__BASE__` 換成空字串，刪除「子路徑專用」行。放入 `http {}`，已有同網域 `server` 時合併 `map` 和 `location`。先以 `sudo nginx -t` 檢查，再重新載入。

`OUTER_PROXY_ADDRESSES` 只列容器實際看到的可信代理 IP 或 CIDR，以逗號分隔，不接受 `0.0.0.0/0`、`::/0`。設定錯誤會影響限流和稽核來源。

- 同主機：預設綁 `127.0.0.1:8080`，代理來源通常為 Docker gateway `172.31.80.1`。更換 `RDWEB_SUBNET` 時同步調整 gateway 與 `RDWEB_WEB_ADDRESS`（預設 `172.31.80.250`，後端只信任此位址）。
- 不同主機：`RDWEB_BIND` 綁內網位址，防火牆只允許 nginx 主機連入，代理來源填其實際 IP。

其他代理未驗證。須保留 Host、附加 `X-Forwarded-For`、轉送 WebSocket 升級標頭，讀寫逾時至少 3600 秒並關閉回應緩衝。

## 新增 RustDesk 伺服器

管理員在「系統管理 → RustDesk 伺服器」新增 ID 和中繼伺服器，填入實際的 `主機:埠` 及 hbbs 的 `id_ed25519.pub` 公鑰。私網端點須勾選「明確允許私網／同機端點」。

## 日常操作

```bash
rdweb-compose ps
rdweb-compose logs --tail 200 backend web
rdweb-compose stop                  # 需要停機時
rdweb-compose up -d --wait          # 啟動或套用設定
```

後端日誌預設 UTC，可用 `LOG_TIME_ZONE` 調整。SQLite 位於 `rdweb_rdweb-data` 的 `/app/data/app.db`，只執行一個後端實例。

### 健康檢查

`backend` 每 30 秒探測 `/api/v1/health`（逾時 5 秒、寬限 10 秒），要求 HTTP 2xx、最多 4096 位元組且 `status` 為 `ok`。連續 4 次失敗才標為 `unhealthy`，通常需 90–120 秒另加探測時間；恢復後等下一次探測。`web` 在後端首次健康後啟動，每 10 秒檢查一次，連續 6 次失敗才標為不健康。

`unhealthy` 不會觸發 Docker 自動重啟。手動執行 `rdweb-compose exec backend /usr/local/bin/rdweb-api-healthcheck`，結束碼 0 表示健康。更新或回退時，Compose 與映像須使用同一版本。

### 自訂資料目錄

新安裝若改用主機目錄，先執行 `sudo install -d -o 1654 -g 1654 -m 0700 /srv/rdweb/data`，在 checkout 外建立 `/etc/rdweb/compose.override.yml`：

```yaml
services:
  backend:
    volumes:
      - type: bind
        source: /srv/rdweb/data
        target: /app/data
```

需要 SELinux 私有標籤時在 `target` 同層加入 `bind: { selinux: Z }`。將前述 `extra=()` 改為 `extra=(/etc/rdweb/compose.override.yml)`。切換掛載不會搬移既有資料，已有資料請先備份再還原。

## 登入 Cloudflare Turnstile（選用）

預設關閉，無須秘密檔或 Cloudflare 網路。啟用後所有帳密登入（含直接呼叫 API）都須提交有效的 `turnstile_token`。驗證失敗計入限流，不累計錯密；上游故障拒絕新登入，不撤銷既有工作階段。MFA、改密、refresh、登出及遠端連線無須重驗。

**信任範圍：** `/login` 與主控台是同源的獨立文件。只有登入文件允許 Cloudflare 腳本和 iframe；腳本可接觸登入表單、MFA 畫面及登入回應，移除元件無法撤銷已執行的程式。登入完成後整頁切換，主控台維持原 CSP，不載入 Cloudflare。瀏覽器會傳送互動與環境訊號；後端只送 Secret key 和一次性 token，不轉送帳密或使用者 IP。

### 啟用

1. 在 Cloudflare 建立 **Managed** Widget，登記 `APP_PUBLIC_URL` 的主機名稱。無須使用 Cloudflare DNS 或 CDN。瀏覽器和後端均須能以 HTTPS 存取 `challenges.cloudflare.com`。
2. 在部署設定檔設 `TURNSTILE_ENABLED=true`，填入公開的 `TURNSTILE_SITE_KEY` 和 `TURNSTILE_EXPECTED_HOSTNAME`（單一主機名稱，不含協定、埠、路徑或萬用字元）。`TURNSTILE_THEME` 可選 `auto`（預設）、`light`、`dark`。
3. 將 Secret key 存為下列唯讀檔。請在互動終端貼上，輸入不回顯。兩容器版只掛給 `backend`。

```bash
sudo bash -ec '
  umask 077
  cd /etc/rdweb/secrets
  read -rs -p "Turnstile Secret key: " key
  printf "\n"
  test -n "$key"
  tmp=$(mktemp .turnstile.XXXXXX)
  printf "%s" "$key" > "$tmp"
  chmod 0400 "$tmp"
  chown 1654:1654 "$tmp"
  mv "$tmp" turnstile_secret_key
'
```

4. 在既有 `extra` 陣列最後加入 `"$dir/compose.turnstile.yml"`，之後每次開終端都要保留。兩容器版執行：

```bash
extra+=("$dir/compose.turnstile.yml")
rdweb-compose up -d --wait
```

以新瀏覽器工作階段確認密碼欄下方出現驗證，完成登入後回到主控台。勿直接使用 `/login.html`。

### 輪替、故障與停用

- **輪替**：在 Cloudflare 輪替後重做步驟 3，再執行 `rdweb-compose up -d --wait --force-recreate backend`。若 Site key 改變，同步更新設定檔。
- **無法載入**：檢查瀏覽器封鎖、代理重寫 `/login` 或額外 CSP；確認 `web` 與 `backend` 使用同一開關。啟動失敗先查覆寫檔、必填值及秘密檔權限。
- **驗證未通過**：核對 Widget、網域和兩把 key 是否配對。服務暫時無法使用時，檢查後端 DNS、防火牆、Secret key 與 Siteverify 逾時（5 秒）。
- **停用回復**：若大量登入失敗，先限制入口至受信任網路。設定 `TURNSTILE_ENABLED=false`，從 `extra` 移除 Turnstile 檔，保留其他覆寫，重新執行 `rdweb-compose up -d --wait`。確認一般登入與 MFA 恢復，勿刪除資料卷。

## 備份

`rdweb-maint backup` 線上建立 SQLite 快照，預設輸出 `/var/backups/rdweb/rdweb-<UTC 時間>-<編號>.db`（0600），可在 `backup` 後指定目錄。備份含敏感資料，但不含部署金鑰。定期備份並保留相符的 `vault_key`、`VAULT_KEY_VERSION` 和 `secret_key`。

## 還原

執行 `rdweb-maint restore /絕對路徑/備份.db`，輸入 `yes` 確認（`--yes` 略過確認）。腳本先線上備份現況、停機、驗證完整性與版本、取代資料庫並重啟。無法備份或還原到空環境才用 `--skip-backup`。備份版本較新或無法辨識時拒絕還原（結束碼 3）。

**還原會中斷遠端連線，帳號、權限與工作階段紀錄也會回到備份時點。** 不可假設所有登入已撤銷；重新核對帳號及登入裝置，必要時撤銷工作階段。

## 更新

`rdweb-maint update TAG`（將 `TAG` 換成實際存在的 Git tag）。腳本要求工作樹乾淨，抓取並核對 tag、線上備份、切換版本、建置，再等待健康，最長 120 秒。備份失敗不切換版本。

若切換後失敗，依提示切回舊版本，以 `rdweb-compose build` 重建舊映像，再用 `rdweb-maint restore --yes --skip-backup /更新前的備份.db`。**腳本印出的回退指令未帶自訂覆寫檔**，須補回相符設定。新版可能已升級資料庫，不要直接以舊版開啟；備份後的變更會遺失。

## 帳號與密碼管理

「系統管理 → 使用者」可建立帳號、重設密碼與 MFA、撤銷登入裝置、設定 MFA 政策及網頁閒置登出。使用者可在「帳號安全」改密碼及登出其他裝置。稽核匯出、保留期限及遠端連線管控見「系統管理 → 稽核／連線」。

### 管理員忘記密碼或遺失雙重驗證裝置

優先請另一位管理員協助。唯一管理員可用 `rdweb-compose exec -it backend sh` 進入容器，將 `admin` 換成實際帳號後執行下列指令。只改密碼時省略 `--reset-totp`；加上會清除驗證器和備援碼。

```sh
(
  trap 'stty echo' EXIT
  stty -echo || exit 1
  printf '新密碼：'
  IFS= read -r p || exit 1
  RECOVER_ADMIN_PASSWORD="$p" dotnet /app/RdWeb.Api.dll recover-admin admin --reset-totp
)
```

確認成功後用 `exit` 離開容器。帳號會重新啟用、既有登入失效，下次登入須改密碼。CLI 無法切斷進行中的遠端連線；若疑似外洩，在主機執行 `rdweb-compose restart backend`，會中斷所有人的遠端連線。

## 金鑰保管與輪替

`secret_key` 用於簽署權杖。`vault_key` 保護 TOTP 與目標密碼，**不可直接替換**。先 `rdweb-maint backup`，確認成功並保留舊金鑰。以下以版本 1 升至 2 為例，舊版須符合 `VAULT_KEY_VERSION`，新版須更大。

```bash
sudo bash -euo pipefail -c '
  cd /etc/rdweb/secrets
  umask 077
  set -C
  head -c 32 /dev/urandom | base64 | tr -d "\n" > vault_key.new
  chmod 0400 vault_key.new
  chown 1654:1654 vault_key.new
'
rdweb-compose stop
rdweb-compose run --rm --no-deps \
  -e ROTATE_OLD_VERSION=1 -e ROTATE_NEW_VERSION=2 \
  -e ROTATE_OLD_KEY_FILE=/run/secrets/vault_key -e ROTATE_NEW_KEY_FILE=/run/rotate/vault_key.new \
  -v /etc/rdweb/secrets/vault_key.new:/run/rotate/vault_key.new:ro \
  backend rotate-key
```

確認輸出 `status: ok` 及新版本後，將舊 `vault_key` 另存至安全位置，將 `vault_key.new` 改名為 `vault_key`，更新設定檔的 `VAULT_KEY_VERSION`，再執行 `rdweb-compose up -d --wait --force-recreate` 並驗證 TOTP 和目標連線。若輪替未成功，先確認資料庫版本再啟動。保留舊金鑰直到不再需要對應備份。

## 疑難排解

- **啟動失敗**：檢查 `rdweb-compose logs backend web`、設定檔、秘密檔、資料目錄權限（UID 1654、0700）、子網衝突與映像版本。
- **空白頁或 404**：核對代理前綴、`APP_BASE_PATH` 和根目錄專用設定。**403**：核對瀏覽器 Origin 與 `APP_PUBLIC_URL` 的協定、主機及埠。
- **遠端連線立即中斷**：檢查 WebSocket 升級、逾時、私網授權及後端到 hbbs／hbbr 的連通性。
