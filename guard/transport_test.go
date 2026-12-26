package guard

import (
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"golang.org/x/net/html"
)

// 代理只访问 httptest 的临时端口，Redis 也只使用测试专用的 Unix 套接字。
type transportSite struct {
	g             *Guard
	raw, routed   http.Handler
	owner, client string
	calls         atomic.Int32
}

const transportHTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>测试 &amp; &lt;script&gt;</title><link rel="stylesheet" href="/style.css?v=2"><script src="/app.js"></script></head><body><input type="hidden" value="private-field"></body></html>`

func newTransportSite(t *testing.T) *transportSite {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	s := &transportSite{
		g:      New(key, newTestSQLite(t)),
		owner:  strings.Repeat("O", 43),
		client: strings.Repeat("P", 43),
	}
	// 这里预置一对已配对的 Cookie。页面挑战及其取钥过程另有独立断言。
	if err := s.g.store.Set(t.Context(), "gin-guard:v1:page:"+digest(s.owner), testActivePage(s.client), time.Minute); err != nil {
		t.Fatal(err)
	}
	// 这里只测 SDK 分发路径，直接装入两份相同的测试脚本，不启动 Node。
	assets := &Assets{ttl: time.Minute}
	assets.current.Store(&map[string][2]string{"guard.js": {"sdk()", "sdk()"}})
	backend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("X-Business", "private-header")
			http.SetCookie(w, &http.Cookie{Name: "login", Value: "private-cookie"})
			io.WriteString(w, transportHTML)
			return
		case "/style.css", "/app.js":
			io.WriteString(w, r.URL.RequestURI())
			return
		}
		s.calls.Add(1)
		if cookieValue(r, serverCookie) != "" || cookieValue(r, pageCookie) != "" {
			t.Error("代理把网关 Cookie 交给了上游")
		}
		w.Header().Set("X-Business", "ok")
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("ETag", "private-tag")
		w.Header().Set("Location", "/private-location")
		w.Header().Set("Cache-Control", "public, max-age=600")
		http.SetCookie(w, &http.Cookie{Name: "login", Value: "ok"})
		switch r.URL.Path {
		case "/api/echo":
			if r.URL.RawQuery != "a=1&a=2" || r.Header.Get("Range") != "" || r.Header.Get("Accept-Encoding") != "identity" {
				t.Errorf("业务请求未正确还原: %s %v", r.URL, r.Header)
			}
			switch r.Method {
			case "GET", "HEAD":
				if r.Header.Get("Content-Type") != "" || r.ContentLength != 0 {
					t.Errorf("无请求体方法保留了加密头: %s len=%d header=%v", r.Method, r.ContentLength, r.Header)
				}
				if r.Method == "GET" {
					io.WriteString(w, "成功")
				}
			case "POST", "PUT", "DELETE":
				body, err := io.ReadAll(r.Body)
				if err != nil || string(body) != "提交\x00\xff" || r.ContentLength != int64(len(body)) || r.Header.Get("Content-Type") != "application/octet-stream" {
					t.Errorf("业务请求体未正确还原: %s %q %v", r.Method, body, err)
				}
				w.WriteHeader(422)
				w.Write(body)
			default:
				t.Errorf("未预期的业务方法: %s", r.Method)
			}
		case "/api/gzip":
			w.Header().Set("Content-Encoding", "gzip")
			w.WriteHeader(503)
			gz := gzip.NewWriter(w)
			io.WriteString(gz, "业务错误")
			gz.Close()
		case "/api/empty":
			w.WriteHeader(200)
		case "/api/204", "/api/205", "/api/304":
			code, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/api/"))
			w.WriteHeader(code)
		default:
			http.Error(w, "unexpected backend", 500)
		}
	})
	upstream := httptest.NewServer(backend)
	t.Cleanup(upstream.Close)
	s.raw, err = s.g.SiteProxy(upstream.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.routed = s.g.Routes(s.raw, assets)
	return s
}

func serveTransport(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func (s *transportSite) request(path, token string) *http.Request {
	r := httptest.NewRequest("POST", path, strings.NewReader(token))
	r.Header.Set("Content-Type", "application/jose")
	r.AddCookie(&http.Cookie{Name: serverCookie, Value: s.owner})
	r.AddCookie(&http.Cookie{Name: pageCookie, Value: s.client})
	return r
}

func (s *transportSite) getRequest(path string) *http.Request {
	r := httptest.NewRequest("GET", path, nil)
	r.AddCookie(&http.Cookie{Name: serverCookie, Value: s.owner})
	r.AddCookie(&http.Cookie{Name: pageCookie, Value: s.client})
	return r
}

// 模拟浏览器。URL 路径中放 RSA-OAEP-256 加密密钥包，POST 正文用 reqKey 做 dir+A256GCM 加密。
func (s *transportSite) message(method, path string) (payload, []byte, []byte) {
	var nonce [16]byte
	rand.Read(nonce[:])
	key := make([]byte, 32)
	rand.Read(key)
	p := payload{
		Method: method, Path: path, Query: "a=1&a=2",
		Nonce: base64.RawURLEncoding.EncodeToString(nonce[:]), Time: time.Now().UnixMilli(),
		Client: s.client, ResponseKey: base64.RawURLEncoding.EncodeToString(key),
	}
	if method != "GET" && method != "HEAD" {
		p.Type, p.Encoding, p.Body = "application/octet-stream", "base64", base64.StdEncoding.EncodeToString([]byte("提交\x00\xff"))
	}
	return p, key, nonce[:]
}

func (s *transportSite) seal(t *testing.T, p payload, keyTime int64, nonce []byte) (string, string) {
	t.Helper()
	var reqKey [32]byte
	rand.Read(reqKey[:])
	var packet [keyPacketSize]byte
	packet[0] = keyPacketVersion
	binary.BigEndian.PutUint64(packet[1:9], uint64(keyTime))
	copy(packet[9:25], nonce)
	copy(packet[25:57], reqKey[:])
	ct, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, &s.g.key.PublicKey, packet[:], nil)
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/" + base64.RawURLEncoding.EncodeToString(ct)
	enc, err := jose.NewEncrypter(jose.A256GCM, jose.Recipient{Algorithm: jose.DIRECT, Key: reqKey[:]}, nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	obj, err := enc.Encrypt(raw)
	if err != nil {
		t.Fatal(err)
	}
	token, err := obj.CompactSerialize()
	if err != nil {
		t.Fatal(err)
	}
	return path, token
}

// 解密前发生的错误不能包含明文诊断，更不能向业务处理器发出请求。
func expectTransportEmpty(t *testing.T, w *httptest.ResponseRecorder, status int) {
	t.Helper()
	if w.Code != status || w.Body.Len() != 0 || w.Header().Get("Content-Type") != "" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
		t.Fatalf("期望空响应 %d，收到 %d、%d 字节和响应头 %v", status, w.Code, w.Body.Len(), w.Header())
	}
}

func TestProtectedTransport(t *testing.T) {
	s := newTransportSite(t)
	for _, route := range []string{"standalone", "routed"} {
		t.Run(route, func(t *testing.T) {
			handler := s.routed
			if route == "standalone" {
				handler = s.raw
			}
			for _, tc := range []struct {
				method, path string
				status       int
				want         string
			}{
				{"GET", "/api/echo", 200, "成功"},
				{"HEAD", "/api/echo", 200, ""},
				{"POST", "/api/echo", 422, "提交\x00\xff"},
				{"PUT", "/api/echo", 422, "提交\x00\xff"},
				{"DELETE", "/api/echo", 422, "提交\x00\xff"},
				{"GET", "/api/gzip", 503, "业务错误"},
				{"GET", "/api/empty", 200, ""},
				{"GET", "/api/204", 204, ""},
				{"GET", "/api/205", 205, ""},
				{"GET", "/api/304", 304, ""},
			} {
				t.Run(tc.method+tc.path, func(t *testing.T) {
					p, key, nonce := s.message(tc.method, tc.path)
					path, token := s.seal(t, p, p.Time, nonce)
					r := s.request(path, token)
					r.Header.Set("Range", "bytes=0-1")
					before := s.calls.Load()
					w := serveTransport(handler, r)
					// 重放与首次请求共用同一个 nonce，业务端只能收到一次。
					expectTransportEmpty(t, serveTransport(handler, s.request(path, token)), 409)
					if s.calls.Load() != before+1 {
						t.Fatal("业务调用次数不为 1")
					}
					if tc.status == 204 || tc.status == 205 || tc.status == 304 {
						expectTransportEmpty(t, w, tc.status)
						return
					}
					checkTransportReply(t, w, p.Nonce, key, tc.status, tc.want)
				})
			}
		})
	}
	t.Run("reject", func(t *testing.T) { s.checkRejections(t) })
	t.Run("page", func(t *testing.T) { s.checkPage(t) })
}

func checkTransportReply(t *testing.T, w *httptest.ResponseRecorder, nonce string, key []byte, status int, want string) {
	t.Helper()
	h := w.Header()
	if w.Code != status || h.Get("Content-Type") != "application/jose" ||
		h.Get("Content-Length") != strconv.Itoa(w.Body.Len()) ||
		!strings.Contains(h.Get("Cache-Control"), "no-store") ||
		h.Get("X-Business") != "ok" || !strings.Contains(h.Get("Set-Cookie"), "login=ok") {
		t.Fatalf("期望加密响应 %d，得到 %d %v", status, w.Code, h)
	}
	for _, name := range []string{"Location", "ETag", "Content-Encoding"} {
		if h.Get(name) != "" {
			t.Errorf("密文仍保留 %s", name)
		}
	}
	obj, err := jose.ParseEncryptedCompact(w.Body.String(), []jose.KeyAlgorithm{jose.DIRECT}, []jose.ContentEncryption{jose.A256GCM})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := obj.Decrypt(make([]byte, 32)); err == nil {
		t.Fatal("错误响应密钥竟然通过认证")
	}
	raw, err := obj.Decrypt(key)
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Nonce, Type string
		Status      int
		Body        []byte
	}
	if err := json.Unmarshal(raw, &reply); err != nil || reply.Nonce != nonce || reply.Status != status || reply.Type != "application/octet-stream" || reply.Body == nil || string(reply.Body) != want {
		t.Fatalf("解密后的响应不匹配: %q (%v)", raw, err)
	}
}

func (s *transportSite) checkRejections(t *testing.T) {
	before := s.calls.Load()
	bad := func(r *http.Request, status int) {
		t.Helper()
		expectTransportEmpty(t, serveTransport(s.routed, r), status)
	}
	for _, innerPath := range []string{
		"/", "/api/", "/assets/x.js", "https://other.invalid/api/echo", "//other.invalid/api/echo",
		"/api/../admin", "/api/%2e%2e/admin", "/api/%252e%252e/admin", "/api/a%2fb",
		"/api/a\\b", "/api/echo?extra=1", "/api/echo#frag",
	} {
		p, _, nonce := s.message("GET", innerPath)
		path, token := s.seal(t, p, p.Time, nonce)
		bad(s.request(path, token), 400)
	}
	p, _, nonce := s.message("GET", "/api/echo")
	for _, key := range []string{"", "bad", p.ResponseKey + "=", strings.Repeat("!", 43)} {
		broken := p
		broken.ResponseKey = key
		path, token := s.seal(t, broken, p.Time, nonce)
		bad(s.request(path, token), 400)
	}
	path, token := s.seal(t, p, p.Time, nonce)
	// 只改动认证标签的一个字节，保持五段 Compact JWE 和 Base64URL 格式合法。
	corruptBody := []byte(token)
	i := strings.LastIndexByte(token, '.') + 1
	corruptBody[i] = 'A'
	if token[i] == 'A' {
		corruptBody[i] = 'B'
	}
	corruptPath := []byte(path)
	corruptPath[len("/api/")] = 'A'
	if path[len("/api/")] == 'A' {
		corruptPath[len("/api/")] = 'B'
	}

	// 非 POST 线上传输一律 405。
	for _, m := range []string{"GET", "PUT", "DELETE"} {
		bad(httptest.NewRequest(m, path, nil), 405)
		bad(httptest.NewRequest(m, "/api/echo?plain=1", nil), 405)
	}
	bad(s.request("/api/echo", "plaintext"), 400)
	bad(s.request(path+"?extra=1", token), 400)
	bad(s.request(path, token+"&extra=1"), 400)
	bad(s.request(path, string(corruptBody)), 400)
	bad(s.request(string(corruptPath), token), 400)
	bad(s.request("/api/a/b", token), 400)
	bad(s.request("/api", token), 400)
	noCookie := s.request(path, token)
	noCookie.Header.Del("Cookie")
	bad(noCookie, 412)
	// 旧的 API 别名 /~<r> 已移除。GET 命中 default 返回 404，POST 在方法校验处返回 405。
	bad(s.getRequest(s.g.alias("example.com", "r")), 404)
	bad(s.request(s.g.alias("example.com", "r"), token), 405)
	bad(s.getRequest(s.g.alias("example.com", "a/api/echo.js")), 404)
	// time/nonce 不一致必须拒绝。
	mismatchPath, mismatchToken := s.seal(t, p, p.Time-5000, nonce)
	bad(s.request(mismatchPath, mismatchToken), 400)
	var otherNonce [16]byte
	otherNonce[0] = nonce[0] ^ 1
	noncePath, nonceToken := s.seal(t, p, p.Time, otherNonce[:])
	bad(s.request(noncePath, nonceToken), 400)

	if s.calls.Load() != before {
		t.Fatal("非法请求到达了业务处理器")
	}
}

// 通过浏览器可见的 meta 和 Cookie 取钥，随后按 page.js 的格式打开启动参数。
func (s *transportSite) checkPage(t *testing.T) {
	r := httptest.NewRequest("GET", "/", nil)
	w := serveTransport(s.routed, r)
	page := w.Body.String()
	if w.Code != 412 || w.Header().Get("Content-Security-Policy") != challengeCSP || !strings.Contains(page, "<title>测试 &amp; &lt;script&gt;</title>") {
		t.Fatalf("验证页标题或策略不匹配: %d %v %s", w.Code, w.Header(), page)
	}
	for _, field := range []string{"private-", "guard-page", "/guard/key", "/assets/guard.js", "/app.js", "/style.css", "GuardP"} {
		if strings.Contains(page, field) {
			t.Errorf("验证页暴露了 %q", field)
		}
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != serverCookie || !cookies[0].HttpOnly || w.Header().Get("X-Business") != "" {
		t.Fatal("验证页泄漏上游 Cookie 或响应头")
	}
	var name, content, sdk string
	z := html.NewTokenizer(bytes.NewReader(w.Body.Bytes()))
	for kind := z.Next(); kind != html.ErrorToken; kind = z.Next() {
		if kind != html.StartTagToken {
			continue
		}
		tag := z.Token()
		switch tag.Data {
		case "meta":
			if tagAttr(tag, "name") != "" {
				name, content = tagAttr(tag, "name"), tagAttr(tag, "content")
			}
		case "script":
			sdk = tagAttr(tag, "src")
		}
	}
	if name == "" || content == "" || !strings.HasPrefix(sdk, "/~") {
		t.Fatal("缺少加密 meta 或 SDK 别名")
	}
	fetch := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		req.AddCookie(cookies[0])
		return serveTransport(s.routed, req)
	}
	expectTransportEmpty(t, serveTransport(s.routed, s.getRequest(sdk)), 412)
	if sdkResp := fetch(sdk); sdkResp.Code != 200 || sdkResp.Body.String() != "sdk()" || !strings.Contains(sdkResp.Header().Get("Cache-Control"), "max-age=") {
		t.Fatal("SDK 别名不可用或没有缓存")
	}
	ticket := "/~" + name
	expectTransportEmpty(t, serveTransport(s.routed, httptest.NewRequest("GET", ticket, nil)), 412)
	expectTransportEmpty(t, serveTransport(s.routed, s.getRequest(ticket)), 412)
	key := fetch(ticket)
	if key.Code != 200 || key.Body.Len() != 32 || !strings.Contains(key.Header().Get("Cache-Control"), "no-store") {
		t.Fatal("合法票据未得到本次页面密钥")
	}
	block, err := aes.NewCipher(key.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	box, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := base64.StdEncoding.DecodeString(content)
	if err != nil || len(sealed) < box.NonceSize()+box.Overhead() {
		t.Fatal("页面密文格式错误")
	}
	iv, data := sealed[:box.NonceSize()], sealed[box.NonceSize():]
	if _, err := box.Open(nil, iv, data, []byte("different")); err == nil {
		t.Fatal("错误的 meta name 通过认证")
	}
	plain, err := box.Open(nil, iv, data, []byte(name))
	if err != nil {
		t.Fatal(err)
	}
	var args []string
	if json.Unmarshal(plain, &args) != nil || len(args) != 3 || args[0] == "" || !strings.HasPrefix(args[1], "/~") || !strings.HasPrefix(args[2], "/~") {
		t.Fatalf("启动参数不完整: %v", args)
	}
	var jwk jose.JSONWebKey
	if json.Unmarshal(fetch(args[1]).Body.Bytes(), &jwk) != nil || !jwk.IsPublic() ||
		jwk.Algorithm != "RSA-OAEP-256" || !s.g.key.PublicKey.Equal(jwk.Key) {
		t.Fatal("页面公钥地址不正确")
	}
	p, replyKey, nonce := s.message("GET", "/api/echo")
	apiPath, apiToken := s.seal(t, p, p.Time, nonce)
	checkTransportReply(t, serveTransport(s.routed, s.request(apiPath, apiToken)), p.Nonce, replyKey, 200, "成功")

	// 已配对的浏览器能看到业务页面：上游静态资源保留原始路径，仅注入的 SDK 使用 /~ 别名。
	full := serveTransport(s.routed, s.getRequest("/"))
	if full.Code != 200 || !strings.Contains(full.Body.String(), "private-field") || !strings.Contains(full.Body.String(), `src="/app.js"`) || !strings.Contains(full.Body.String(), `href="/style.css?v=2"`) {
		t.Fatalf("业务页面未保留原始资源路径: %d %s", full.Code, full.Body.String())
	}
	// 刷新后旧 P 在滑动窗口内仍可访问 API，但伪造的 GuardP 必须被拒绝。
	keep, keepKey, keepNonce := s.message("GET", "/api/echo")
	keepPath, keepToken := s.seal(t, keep, keep.Time, keepNonce)
	checkTransportReply(t, serveTransport(s.routed, s.request(keepPath, keepToken)), keep.Nonce, keepKey, 200, "成功")
	badReq := s.request(keepPath, keepToken)
	badReq.Header.Del("Cookie")
	badReq.AddCookie(&http.Cookie{Name: serverCookie, Value: s.owner})
	badReq.AddCookie(&http.Cookie{Name: pageCookie, Value: strings.Repeat("X", 43)})
	expectTransportEmpty(t, serveTransport(s.routed, badReq), 412)
	z = html.NewTokenizer(bytes.NewReader(full.Body.Bytes()))
	aliasCount := 0
	for kind := z.Next(); kind != html.ErrorToken; kind = z.Next() {
		if kind != html.StartTagToken {
			continue
		}
		tag := z.Token()
		path := tagAttr(tag, "href") + tagAttr(tag, "src")
		if !strings.HasPrefix(path, "/~") {
			continue
		}
		aliasCount++
		res := serveTransport(s.routed, s.getRequest(path))
		if res.Code != 200 || res.Body.String() != "sdk()" {
			t.Fatalf("SDK 别名返回异常 %d %q", res.Code, res.Body.String())
		}
	}
	if aliasCount != 1 {
		t.Fatalf("应只有注入的 SDK 使用 /~ 别名，实际数量 %d", aliasCount)
	}
}
