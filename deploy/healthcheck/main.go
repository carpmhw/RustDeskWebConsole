// rdweb-api-healthcheck：正式部署的後端週期性健康探測。
// 以靜態執行檔取代每次另啟 .NET 的 healthcheck CLI；判定條件與 CLI 相同，但拒絕轉址並略過環境代理。
// 不讀取任何設定或秘密、不寫檔、不輸出；結果只以退出碼表示（0 成功、1 失敗）。
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"time"
)

const (
	healthURL = "http://127.0.0.1:8080/api/v1/health"
	// 整個請求含讀取的期限；留給 Docker 5 秒逾時約 1 秒餘裕，避免以逾時而非退出碼判定。
	probeTimeout = 4 * time.Second
	maxBodyBytes = 4096
)

// 程式入口：目的地固定，不接受參數或環境變數覆寫。
func main() {
	os.Exit(run(healthURL, probeTimeout))
}

// 對 url 發出一次 GET，只有 2xx、完整內容不超過上限、為單一 JSON 物件且頂層 status 精確為字串 "ok" 才回傳 0。
// 刻意不跟隨轉址（直接端點沒有合法轉址需求），並以 Proxy: nil 忽略容器可能帶入的代理設定。
// JSON 以 map 解析而非 struct，避免 encoding/json 對欄位名稱不分大小寫的比對。
func run(url string, timeout time.Duration) int {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	client := &http.Client{
		Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 1
	}
	response, err := client.Do(request)
	if err != nil {
		return 1
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return 1
	}
	// 多讀一個位元組才能分辨「恰為上限」與「超過上限」；讀取錯誤（中斷、逾時）一律失敗。
	body, err := io.ReadAll(io.LimitReader(response.Body, maxBodyBytes+1))
	if err != nil || len(body) > maxBodyBytes {
		return 1
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	var document map[string]json.RawMessage
	if decoder.Decode(&document) != nil || document == nil {
		return 1
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return 1
	}
	var status string
	raw, found := document["status"]
	// null 解析為空字串，與非字串型別同樣不等於 "ok"。
	if !found || json.Unmarshal(raw, &status) != nil || status != "ok" {
		return 1
	}
	return 0
}
