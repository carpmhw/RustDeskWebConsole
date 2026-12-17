#!/bin/sh
# 單容器週期性健康檢查：後端（靜態探測程式，不另啟 .NET）與 nginx（本機 8000）都可用才回傳 0。
# 後端探測 4 秒、nginx 5 秒，合計仍在 compose 的 10 秒逾時內。nginx 檢查明確略過代理環境變數。
# 啟動閘門（rdweb-entrypoint.sh）與手動檢查仍使用 dotnet /app/RdWeb.Api.dll healthcheck。
/usr/local/bin/rdweb-api-healthcheck || exit 1
curl --fail --silent --output /dev/null --max-time 5 --noproxy '*' http://127.0.0.1:8000/ || exit 1
