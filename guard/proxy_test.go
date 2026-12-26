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
	if err := store.Set(t.Context(), "gin-guard:v1:page:"+digest(o), testActivePage(p), time.Minute); err != nil {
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
	if ok, _ := g.paired(req); !ok {
		t.Fatal("页面刷新后旧 P 在滑动窗口内应保持有效")
	}
	bad := httptest.NewRequest("GET", "https://example.org/page", nil)
	bad.Header.Set("Cookie", "GuardO="+o+"; GuardP="+strings.Repeat("x", 43))
	if ok, _ := g.paired(bad); ok {
		t.Fatal("伪造的 GuardP 不应通过校验")
	}
}

func TestUpstreamScriptCachePassthrough(t *testing.T) {
	var seenINM, seenIMS string
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenINM = r.Header.Get("If-None-Match")
		seenIMS = r.Header.Get("If-Modified-Since")
		if seenINM == `"v1"` {
			w.Header().Set("ETag", `"v1"`)
			w.Header().Set("Cache-Control", "public, max-age=3600")
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=3600, immutable")
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", "Wed, 01 Jan 2025 00:00:00 GMT")
		w.Header().Set("Vary", "Accept-Encoding")
		io.WriteString(w, "window.app = 1;")
	}))
	defer origin.Close()

	scripts := &Assets{ttl: time.Minute, jobs: make(chan scriptJob, 1), done: make(chan struct{})}
	go func() {
		select {
		case job := <-scripts.jobs:
			job.reply <- scriptResult{code: "/*compiled*/window.app=1;"}
		case <-t.Context().Done():
		}
	}()
	g := &Guard{}
	proxy, err := g.SiteProxy(origin.URL, scripts)
	if err != nil {
		t.Fatal(err)
	}

	req1 := httptest.NewRequest("GET", "https://example.org/app.js", nil)
	w1 := httptest.NewRecorder()
	proxy.ServeHTTP(w1, req1)
	if w1.Code != http.StatusOK {
		t.Fatalf("期望 200，得到 %d", w1.Code)
	}
	if w1.Body.String() != "/*compiled*/window.app=1;" {
		t.Fatalf("脚本未经过编译：%q", w1.Body.String())
	}
	if w1.Header().Get("Cache-Control") != "public, max-age=3600, immutable" ||
		w1.Header().Get("ETag") != `"v1"` ||
		w1.Header().Get("Last-Modified") != "Wed, 01 Jan 2025 00:00:00 GMT" ||
		w1.Header().Get("Vary") != "Accept-Encoding" {
		t.Fatalf("上游 JS 缓存头未完整透传：%v", w1.Header())
	}

	req2 := httptest.NewRequest("GET", "https://example.org/app.js", nil)
	req2.Header.Set("If-None-Match", `"v1"`)
	req2.Header.Set("If-Modified-Since", "Wed, 01 Jan 2025 00:00:00 GMT")
	w2 := httptest.NewRecorder()
	proxy.ServeHTTP(w2, req2)
	if seenINM != `"v1"` || seenIMS != "Wed, 01 Jan 2025 00:00:00 GMT" {
		t.Fatalf("条件请求头未透传给上游：INM=%q IMS=%q", seenINM, seenIMS)
	}
	if w2.Code != http.StatusNotModified || w2.Header().Get("Cache-Control") != "public, max-age=3600" {
		t.Fatalf("上游 304 响应未透传：%d %v", w2.Code, w2.Header())
	}
}

func TestPageTokenSlidingWindowAndViewSource(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	store := newTestSQLite(t)
	g := New(key, store)
	o := strings.Repeat("O", 43)
	initialP := strings.Repeat("A", 43)
	if err := store.Set(t.Context(), "gin-guard:v1:page:"+digest(o), testActivePage(initialP), time.Minute); err != nil {
		t.Fatal(err)
	}
	// 模拟连续 20 次查看页面源代码（每次都带同一个旧 P，且不执行新 JS）。
	for range 20 {
		if _, _, err := g.issueFor(t.Context(), o, initialP, false, false); err != nil {
			t.Fatal(err)
		}
	}
	reqInitial := httptest.NewRequest("GET", "/", nil)
	reqInitial.AddCookie(&http.Cookie{Name: serverCookie, Value: o})
	reqInitial.AddCookie(&http.Cookie{Name: pageCookie, Value: initialP})
	if ok, err := g.paired(reqInitial); err != nil || !ok {
		t.Fatalf("反复查看源码后当前旧 P 仍应有效：ok=%v err=%v", ok, err)
	}
	// 模拟不携带旧 P 连续轮换超过 maxPageTokens 次，最早的 P 应被淘汰。
	for range maxPageTokens + 2 {
		if _, _, err := g.issueFor(t.Context(), o, "", false, false); err != nil {
			t.Fatal(err)
		}
	}
	if ok, err := g.paired(reqInitial); err != nil || ok {
		t.Fatalf("超出滑动窗口的旧 P 应被淘汰：ok=%v err=%v", ok, err)
	}
	reqFake := httptest.NewRequest("GET", "/", nil)
	reqFake.AddCookie(&http.Cookie{Name: serverCookie, Value: o})
	reqFake.AddCookie(&http.Cookie{Name: pageCookie, Value: strings.Repeat("Z", 43)})
	if ok, err := g.paired(reqFake); err != nil || ok {
		t.Fatalf("伪造 P 不应通过 paired：ok=%v err=%v", ok, err)
	}
}

func TestJSRequireCookieFlag(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	store := newTestSQLite(t)
	o, p := strings.Repeat("O", 43), strings.Repeat("P", 43)
	if err := store.Set(t.Context(), "gin-guard:v1:page:"+digest(o), testActivePage(p), time.Minute); err != nil {
		t.Fatal(err)
	}
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("X-Private", "secret")
		io.WriteString(w, "window.ok = 1;")
	}))
	defer origin.Close()

	g := New(key, store)
	proxy, err := g.SiteProxy(origin.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 默认开启：无 Cookie / 伪造 Cookie 请求 .js、HEAD .js 和无后缀 JS MIME 均返回 412。
	for _, tc := range []struct {
		method, path, cookie string
	}{
		{"GET", "/app.js", ""},
		{"HEAD", "/app.js", ""},
		{"GET", "/app.js", "GuardO=" + o + "; GuardP=" + strings.Repeat("X", 43)},
		{"GET", "/bundle", ""},
	} {
		req := httptest.NewRequest(tc.method, "https://example.org"+tc.path, nil)
		if tc.cookie != "" {
			req.Header.Set("Cookie", tc.cookie)
		}
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, req)
		if w.Code != http.StatusPreconditionFailed || w.Body.Len() != 0 || w.Header().Get("X-Private") != "" {
			t.Errorf("%s %s (cookie=%q) 未返回干净 412：code=%d len=%d hdr=%v", tc.method, tc.path, tc.cookie, w.Code, w.Body.Len(), w.Header())
		}
	}

	// 携带有效已配对 Cookie 放行 200。
	reqOK := httptest.NewRequest("GET", "https://example.org/app.js", nil)
	reqOK.Header.Set("Cookie", "GuardO="+o+"; GuardP="+p)
	wOK := httptest.NewRecorder()
	proxy.ServeHTTP(wOK, reqOK)
	if wOK.Code != http.StatusOK || wOK.Body.String() != "window.ok = 1;" {
		t.Fatalf("合法 Cookie 应放行 JS，得到 %d %q", wOK.Code, wOK.Body.String())
	}

	// 关闭开关后，无 Cookie 也透传返回 200。
	g.SetJSRequireCookie(false)
	wOff := httptest.NewRecorder()
	proxy.ServeHTTP(wOff, httptest.NewRequest("GET", "https://example.org/app.js", nil))
	if wOff.Code != http.StatusOK || wOff.Body.String() != "window.ok = 1;" {
		t.Fatalf("关闭 js_require_cookie 后应放行 JS，得到 %d %q", wOff.Code, wOff.Body.String())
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
