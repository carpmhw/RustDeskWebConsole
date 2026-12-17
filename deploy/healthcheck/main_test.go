package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const testTimeout = 500 * time.Millisecond

// 以固定內容與狀態碼回應的測試伺服器。
func serve(t *testing.T, status int, body string) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

// 產生頂層 status 為 ok、總長度恰為 size 位元組的 JSON 物件。
func paddedOK(size int) string {
	prefix, suffix := `{"status":"ok","pad":"`, `"}`
	return prefix + strings.Repeat("x", size-len(prefix)-len(suffix)) + suffix
}

// 驗證 2xx 且 JSON 正確時成功，包含其他 2xx 與 4096 位元組上限邊界。
func TestAcceptsHealthyResponses(t *testing.T) {
	cases := map[string]struct {
		status int
		body   string
	}{
		"200":         {200, `{"status":"ok","checks":{"database":"ok"}}`},
		"其他 2xx":      {203, `{"status":"ok"}`},
		"前後空白":        {200, " \n{\"status\":\"ok\"}\n "},
		"恰為 4096 位元組": {200, paddedOK(4096)},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if code := run(serve(t, c.status, c.body), testTimeout); code != 0 {
				t.Fatalf("預期成功，得到 %d", code)
			}
		})
	}
}

// 驗證錯誤狀態碼、內容與欄位型別／大小寫都判定失敗。
func TestRejectsInvalidResponses(t *testing.T) {
	cases := map[string]struct {
		status int
		body   string
	}{
		"503":          {503, `{"status":"ok"}`},
		"空白內容":         {200, ""},
		"格式錯誤":         {200, `{"status":"ok"`},
		"多份 JSON":      {200, `{"status":"ok"}{"status":"ok"}`},
		"尾端多餘資料":       {200, `{"status":"ok"} x`},
		"陣列":           {200, `[{"status":"ok"}]`},
		"null":         {200, `null`},
		"缺少 status":    {200, `{"state":"ok"}`},
		"欄位大小寫不同":      {200, `{"Status":"ok"}`},
		"值大小寫不同":       {200, `{"status":"OK"}`},
		"數字型別":         {200, `{"status":1}`},
		"null 值":       {200, `{"status":null}`},
		"非 ok":         {200, `{"status":"degraded"}`},
		"超過 4096 位元組":  {200, paddedOK(4097)},
		"遠超過 4096 位元組": {200, paddedOK(1 << 20)},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if code := run(serve(t, c.status, c.body), testTimeout); code == 0 {
				t.Fatal("預期失敗，卻回傳成功")
			}
		})
	}
}

// 驗證不跟隨轉址，即使轉址目標本身健康。
func TestRejectsRedirect(t *testing.T) {
	healthy := serve(t, 200, `{"status":"ok"}`)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, healthy, http.StatusFound)
	}))
	t.Cleanup(server.Close)
	if code := run(server.URL, testTimeout); code == 0 {
		t.Fatal("預期轉址判定失敗")
	}
}

// 驗證設定失效代理時仍直接連線目的地。
func TestIgnoresProxyEnvironment(t *testing.T) {
	for _, name := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(name, "http://127.0.0.1:1")
	}
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	if code := run(serve(t, 200, `{"status":"ok"}`), testTimeout); code != 0 {
		t.Fatalf("預期略過代理並成功，得到 %d", code)
	}
}

// 驗證分塊傳輸的完整回應可通過。
func TestAcceptsChunkedResponse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for _, part := range []string{`{"sta`, `tus":`, `"ok"}`} {
			_, _ = io.WriteString(w, part)
			w.(http.Flusher).Flush()
		}
	}))
	t.Cleanup(server.Close)
	if code := run(server.URL, testTimeout); code != 0 {
		t.Fatalf("預期分塊回應成功，得到 %d", code)
	}
}

// 驗證回應未完整讀取即中斷時判定失敗，即使已收到的片段看似合法。
func TestRejectsInterruptedBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		conn, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{\"status\":\"ok\"}")
		_ = buf.Flush()
	}))
	t.Cleanup(server.Close)
	if code := run(server.URL, testTimeout); code == 0 {
		t.Fatal("預期中斷的回應判定失敗")
	}
}

// 驗證連線遭拒時判定失敗。
func TestRejectsRefusedConnection(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	_ = listener.Close()
	if code := run("http://"+address+"/api/v1/health", testTimeout); code == 0 {
		t.Fatal("預期連線遭拒判定失敗")
	}
}

// 驗證標頭遲遲不來或內容讀取停滯時，都在整體期限內結束並判定失敗。
func TestTimesOut(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	cases := map[string]http.HandlerFunc{
		"標頭逾時": func(_ http.ResponseWriter, _ *http.Request) { <-release },
		"內容逾時": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "64")
			_, _ = io.WriteString(w, `{"status":"ok"`)
			w.(http.Flusher).Flush()
			<-release
		},
	}
	for name, handler := range cases {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(handler)
			t.Cleanup(server.CloseClientConnections)
			started := time.Now()
			code := run(server.URL, testTimeout)
			if elapsed := time.Since(started); elapsed > testTimeout+time.Second {
				t.Fatalf("超過期限仍未結束：%v", elapsed)
			}
			if code == 0 {
				t.Fatal("預期逾時判定失敗")
			}
		})
	}
}

// 驗證固定目的地與 Docker 5 秒上限之間保留餘裕。
func TestFixedDestinationAndDeadline(t *testing.T) {
	if healthURL != "http://127.0.0.1:8080/api/v1/health" {
		t.Fatalf("目的地不符：%s", healthURL)
	}
	if probeTimeout != 4*time.Second {
		t.Fatalf("期限不符：%v", probeTimeout)
	}
}

// 驗證成功與失敗都不輸出任何內容，避免回應或秘密寫入健康日誌。
func TestWritesNothing(t *testing.T) {
	secret := "secret-token-should-not-leak"
	for name, url := range map[string]string{
		"成功":   serve(t, 200, `{"status":"ok","note":"`+secret+`"}`),
		"內容錯誤": serve(t, 200, `{"status":"`+secret+`"}`),
		"503":  serve(t, 503, secret),
	} {
		t.Run(name, func(t *testing.T) {
			if output := captureOutput(t, func() { run(url, testTimeout) }); output != "" {
				t.Fatalf("不應有輸出，得到 %q", output)
			}
		})
	}
}

// 暫時把標準輸出與錯誤導向管線，收集執行期間寫出的內容。
func captureOutput(t *testing.T, action func()) string {
	t.Helper()
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = writer, writer
	action()
	os.Stdout, os.Stderr = stdout, stderr
	_ = writer.Close()
	var output strings.Builder
	scanner := bufio.NewScanner(reader)
	for scanner.Scan() {
		output.WriteString(scanner.Text())
	}
	_ = reader.Close()
	return output.String()
}
