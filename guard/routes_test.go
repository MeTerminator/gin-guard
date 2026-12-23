package guard

import (
	"crypto/rand"
	"crypto/rsa"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// 模拟浏览器相对地址解析，再经过真实 Routes。上游看到的路径须与未改写时一致。
func TestNestedAssetAliases(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	g := &Guard{routes: routeCipher(key)}
	req := httptest.NewRequest("GET", "https://example.org/store/page", nil)
	alias := func(target string) string { return g.assetAlias(req.Host, target) }
	const src = "../static/theme/app.mjs?v=1#part"
	entry := aliasAsset(req, src, true, alias)
	if strings.ContainsAny(entry, "?") || strings.Contains(entry, "static") || strings.Contains(entry, "app.mjs") || strings.Count(entry, "/~") != 3 || !strings.HasSuffix(entry, "#part") {
		t.Fatalf("没有完整替换目录和文件名 %q", entry)
	}
	if aliasAsset(req, src, true, alias) != entry {
		t.Fatal("同一缓存期的地址应稳定")
	}
	handler := g.Routes(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(r.RequestURI))
	}), nil)
	base, err := req.URL.Parse(entry)
	if err != nil {
		t.Fatal(err)
	}
	check := func(address *url.URL, status int, want string) {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "https://"+address.Host+address.RequestURI(), nil)
		handler.ServeHTTP(w, r)
		if w.Code != status || w.Body.String() != want {
			t.Errorf("状态 %d，上游地址 %q，应为 %d %q", w.Code, w.Body.String(), status, want)
		}
	}
	for ref, want := range map[string]string{
		"":                         "/static/theme/app.mjs?v=1",
		"./icons/logo.svg?color=1": "/static/theme/icons/logo.svg?color=1",
		"../utils.js":              "/static/utils.js",
		"./colors.css":             "/static/theme/colors.css",
		"../font.woff2":            "/static/font.woff2",
	} {
		u, err := base.Parse(ref)
		if err != nil {
			t.Fatal(err)
		}
		check(u, 200, want)
	}
	for _, ref := range []string{"?extra=1", "./%2E%2E/admin.js", "./%252e%252e/admin.js", "./a%2fb.js", "./login", "../" + strings.Split(entry, "/")[3], "./~bad", "./" + g.alias(req.Host, "k")[1:]} {
		u, err := base.Parse(ref)
		if err != nil {
			t.Fatal(err)
		}
		check(u, 404, "")
	}
	base.Host = "other.invalid"
	check(base, 404, "")
}
