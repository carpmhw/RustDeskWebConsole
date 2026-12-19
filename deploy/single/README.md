# RustDesk Web Console 單容器部署（Docker）

Compose 專案 `rdweb-single` 只有 `rdweb` 一個服務。外層 nginx 終止 HTTPS，轉到主機 `127.0.0.1:8080`，再由容器內 nginx（8000）轉至後端（`127.0.0.1:8080`）。容器以 UID 1654 執行，根檔案系統唯讀，移除所有 Linux capability。

先確認[主機需求](../prod/README.md#需求)。若已有兩容器版資料，直接看[搬移步驟](#從兩容器版搬到單容器版)，避免重新建立金鑰或管理員。

## 首次安裝

### 1. 取得原始碼與設定

以下使用 Bash。已有 `/opt/rdweb` 時跳過 clone，先確認 checkout 版本，勿覆寫既有設定。

```bash
sudo git clone https://github.com/carpmhw/RustDeskWebConsole.git /opt/rdweb
cd /opt/rdweb
sudo install -d -m 0755 /etc/rdweb
sudo cp deploy/single/single.conf.example /etc/rdweb/single.conf
sudo editor /etc/rdweb/single.conf
```

依[設定範例](single.conf.example)填入瀏覽器完整 HTTPS 網址 `APP_PUBLIC_URL`、對應路徑 `APP_BASE_PATH`（如 `/rdweb` 或 `/`）及 `OUTER_PROXY_ADDRESSES`。設定檔只放非秘密值。

### 2. 準備指令

每次開新終端都要重新定義下列函數，並填回正在使用的覆寫檔。`single_extra` 使用不含空白的絕對路徑，預設為空。

```bash
single_dir=/opt/rdweb/deploy/single
single_conf=/etc/rdweb/single.conf
single_extra=()
# 以單容器專案名稱和設定操作，避免誤用兩容器版資料。
rdweb-single() {
  local file files=(-f "$single_dir/compose.yml")
  for file in "${single_extra[@]}"; do files+=(-f "$file"); done
  sudo docker compose -p rdweb-single --env-file "$single_conf" "${files[@]}" "$@"
}
# 維運腳本需沿用相同的設定檔與覆寫順序。
single-maint() {
  sudo env RDWEB_CONF="$single_conf" RDWEB_COMPOSE_EXTRA="${single_extra[*]}" sh "$single_dir/$1.sh" "${@:2}"
}
```

### 3. 建立秘密與初始管理員

全新安裝才執行。`gen-secrets.sh` 拒絕覆寫既有檔案。輸入 12–1024 字元密碼，或加 `--generate-password` 產生只顯示一次的密碼。自訂 `RDWEB_SECRETS_DIR` 時同步把目錄傳給腳本。

```bash
sudo sh "$single_dir/gen-secrets.sh"
rdweb-single build
rdweb-single -f "$single_dir/compose.bootstrap.yml" run --rm --no-deps rdweb bootstrap create-admin
rdweb-single up -d --wait --wait-timeout 300
```

`compose.bootstrap.yml` 只用於一次性 `run`，不可用於 `up`。帳號取自 `BOOTSTRAP_ADMIN_USERNAME`，已有管理員不覆寫。**離線保存 `vault_key`、`secret_key`，與資料庫備份分開。** 設定外層 nginx，確認可登入並在「帳號安全」綁定 MFA，再執行 `sudo rm /etc/rdweb/secrets/bootstrap_admin_password`（自訂目錄請替換路徑）。

## 外層 nginx

沿用[外層 nginx 範例與設定](../prod/README.md#外層-nginx)，`__UPSTREAM__` 使用 `single.conf` 的 `RDWEB_BIND`。本版預設子網 `172.31.82.0/24`，同主機代理來源通常為 `172.31.82.1`。修改子網時同步更新 `OUTER_PROXY_ADDRESSES`，不需固定容器 IP。不同主機時只允許可信代理連入。

啟動後依[新增 RustDesk 伺服器](../prod/README.md#新增-rustdesk-伺服器)設定 hbbs／hbbr。

## 登入 Cloudflare Turnstile（選用）

預設停用。先閱讀[信任範圍與啟用步驟 1–3](../prod/README.md#登入-cloudflare-turnstile選用)：帳密和 MFA 共用獨立登入文件，主控台不載入 Cloudflare。設定寫入 `/etc/rdweb/single.conf`，Secret key 放在 `RDWEB_SECRETS_DIR/turnstile_secret_key`（UID 1654、0400），靜態網站不提供該檔。

步驟 4 改用以下指令，往後開新終端時也要保留這個覆寫檔：

```bash
single_extra+=("$single_dir/compose.turnstile.yml")
rdweb-single up -d --wait
```

以新瀏覽器工作階段確認安全驗證、MFA 與登入後整頁切換。輪替 Secret key 後執行 `rdweb-single up -d --wait --force-recreate rdweb`。若大量登入失敗，先限制管理入口至可信網路，再設 `TURNSTILE_ENABLED=false`，從 `single_extra` 移除 Turnstile 檔並執行 `rdweb-single up -d --wait`，確認登入與 MFA 恢復。

## 日常操作

```bash
rdweb-single ps
rdweb-single logs --tail 200 rdweb
rdweb-single stop                  # 需要停機時
rdweb-single up -d --wait          # 啟動或套用設定
```

SQLite 位於 `rdweb-single_rdweb-data` 的 `/app/data/app.db`。日誌包含後端 JSON（預設 UTC）與 nginx 錯誤訊息。

### 健康檢查

後端就緒後才啟動 nginx。任一程序意外結束，入口腳本會停止另一程序並以非零碼退出，由 `unless-stopped` 重啟。週期檢查每 30 秒驗證後端及 nginx（逾時 10 秒、寬限 20 秒），連續 4 次失敗標為 `unhealthy`，此狀態本身不觸發重啟。

手動執行 `rdweb-single exec rdweb /usr/local/bin/rdweb-healthcheck.sh`，結束碼 0 表示兩者都健康。只檢查後端可用 `rdweb-single exec rdweb dotnet /app/RdWeb.Api.dll healthcheck`。

## 更新、備份、還原

| 操作                               | 指令                                     | 注意事項                                            |
| ---------------------------------- | ---------------------------------------- | --------------------------------------------------- |
| [線上備份](../prod/README.md#備份) | `single-maint backup`                    | 預設 `/var/backups/rdweb-single/`，不含部署金鑰。   |
| [離線還原](../prod/README.md#還原) | `single-maint restore /絕對路徑/備份.db` | 取代資料庫並中斷連線；還原後核對權限及登入裝置。    |
| [更新](../prod/README.md#更新)     | `single-maint update TAG`                | 限既有 Git tag，先備份再切版，等待健康上限 120 秒。 |

回退時切回舊版本，以 `rdweb-single build` 重建，再用 `single-maint restore --yes --skip-backup /更新前的備份.db`。腳本印出的回退提示未包含自訂覆寫檔。排程另須傳入自訂 `RDWEB_CONF`、`RDWEB_BACKUP_DIR` 和 `RDWEB_COMPOSE_EXTRA`。

## 從兩容器版搬到單容器版

兩種部署使用不同的 volume，預設占用同一主機連接埠。**不可同時使用同一個 SQLite 檔，也不要執行 `down -v`。**

1. 依上方步驟 1、2 準備 `single.conf` 與函數。沿用原秘密目錄、`VAULT_KEY_VERSION`、公開網址及掛載路徑，但代理來源要用新網路的 gateway。若啟用 Turnstile，同步設定並加入單容器覆寫檔，先不要啟動。
2. 只執行 `rdweb-single build`，跳過產生秘密與建立管理員。確認目的端為空；若已有資料，先另行備份。
3. 暫停使用者寫入，使用[兩容器版函數](../prod/README.md#2-準備指令與秘密)執行 `rdweb-maint backup`，記下輸出路徑。確認備份成功後執行 `rdweb-compose stop`，保留原 volume。
4. 執行 `single-maint restore --skip-backup /原部署的備份.db`。腳本會自動啟動單容器服務。確認登入、MFA、目標解密與遠端連線正常；`RDWEB_BIND` 不變時可沿用外層代理上游。

反向搬移時對調來源與目的端。若需回退，先停止新服務，並確認原資料仍有相符的金鑰、版本與映像。

## 管理員救援與金鑰輪替

- [管理員救援](../prod/README.md#管理員忘記密碼或遺失雙重驗證裝置)：以 `rdweb-single exec -it rdweb sh` 進入容器，沿用容器內指令。需切斷所有遠端連線時用 `rdweb-single restart rdweb`。
- [輪替金鑰](../prod/README.md#金鑰保管與輪替)：先 `single-maint backup`，沿用產生新金鑰的步驟。將 `rdweb-compose` 換成 `rdweb-single`、`backend rotate-key` 換成 `rdweb rotate-key`，版本寫入 `single.conf`。成功後換檔、重建並測試。若共用秘密目錄，另一部署的舊資料須配回原金鑰及版本才可啟動。

## 疑難排解

反覆重啟時先看 `rdweb-single logs rdweb`。若顯示「後端在就緒前結束」，檢查秘密檔、權限與公開網址。若稽核只顯示代理 IP，核對 gateway 及 `OUTER_PROXY_ADDRESSES`。其他問題見[共用疑難排解](../prod/README.md#疑難排解)。
