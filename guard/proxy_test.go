package guard

import (
	"compress/gzip"
	"crypto/rand"
	"crypto/rsa"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// 验证真的通过反向代理访问了一份带压缩、业务 Cookie 和 CSP 的上游页面。
func TestUpstreamPage(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	store := newTestSQLite(t)
	g := New(key, store)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "login=ok" || r.Header.Get("If-None-Match") != "" || r.Header.Get("Accept-Encoding") != "identity" {
			t.Error("转发的请求头有误")
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("ETag", "old")
		w.Header().Set("Content-Security-Policy", "script-src 'nonce-test'")
		w.Header().Add("Set-Cookie", "login=new; Path=/")
		w.Header().Add("Set-Cookie", "GuardP=bad; Path=/")
		gz := gzip.NewWriter(w)
		io.WriteString(gz, `<head><script nonce="test">window.demo=1</script></head>`)
		gz.Close()
	}))
	defer origin.Close()
	proxy, err := g.SiteProxy(origin.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	o, p := strings.Repeat("o", 43), strings.Repeat("p", 43)
	if err := store.Set(t.Context(), "gin-guard:v1:page:"+digest(o), digest(p), time.Minute); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "https://example.org/page", nil)
	req.Header.Set("Accept", "text/html")
	req.Header.Set("Cookie", "GuardO="+o+"; login=ok; GuardP="+p)
	req.Header.Set("If-None-Match", "old")
	w := httptest.NewRecorder()
	proxy.ServeHTTP(w, req)
	resp := w.Result()
	defer resp.Body.Close()
	if w.Code != 200 || resp.Header.Get("ETag") != "" || resp.Header.Get("Content-Encoding") != "" || resp.Header.Get("Content-Length") != strconv.Itoa(w.Body.Len()) {
		t.Fatal(w.Code, resp.Header)
	}
	if !strings.Contains(w.Body.String(), `<script src="/assets/guard.js" nonce="test"></script><script nonce="test">`) || resp.Header.Get("Content-Security-Policy") != "script-src 'nonce-test'" {
		t.Fatal("CSP nonce 未保留")
	}
	cookies := resp.Cookies()
	if len(cookies) != 2 || cookies[0].Value != "new" || cookies[1].Name != "GuardO" || !cookies[1].Secure || !cookies[1].HttpOnly {
		t.Fatal("Cookie 未正确更新")
	}
	if ok, _ := g.paired(req); ok {
		t.Fatal("页面刷新后旧 P 未失效")
	}
}

func TestUnpairedPartialPage(t *testing.T) {
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Set-Cookie", "business=private")
		w.Header().Set("X-Private", "private")
		if r.Method == http.MethodGet {
			w.WriteHeader(http.StatusPartialContent)
			io.WriteString(w, "private")
		}
	}))
	defer origin.Close()
	g := &Guard{}
	proxy, err := g.SiteProxy(origin.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, httptest.NewRequest(method, "/", nil))
		if w.Code != 412 || w.Body.Len() != 0 || w.Header().Get("Set-Cookie") != "" || w.Header().Get("X-Private") != "" {
			t.Errorf("%s 未完成验证就返回了页面数据或响应头", method)
		}
	}
}

func TestDecodedBody(t *testing.T) {
	cases := []struct {
		mime, encoding, body string
		status               int
	}{
		{"text/plain;charset=UTF-8", "", "中文", 0},
		{"application/json; charset=utf-8", "", "{", 400},
		{"application/octet-stream", "base64", "!bad", 400},
		{"application/octet-stream", "base64", "AAH/", 0},
		{"application/json\r\nX: y", "", "{}", 415},
		{"application/json", "gzip", "{}", 415},
	}
	for _, tc := range cases {
		p := payload{Type: tc.mime, Body: tc.body, Encoding: tc.encoding}
		if status := p.decodeBody(); status != tc.status {
			t.Errorf("类型 %q 返回 %d", tc.mime, status)
		}
	}
}
