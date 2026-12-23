package main

import (
	"crypto/rand"
	"crypto/rsa"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"example.com/gin-guard/guard"
	"example.com/gin-guard/internal/echo"
	"example.com/gin-guard/internal/run"
	"example.com/gin-guard/internal/testbrowser"
)

func TestProxy(t *testing.T) {
	origin := echo.Origin()
	srv := httptest.NewServer(origin)
	defer srv.Close()
	cfg := run.DefaultConfig()
	cfg.Upstream = srv.URL
	cfg.ProxyJS = true
	// Playwright Chromium 自带 webdriver=true / HeadlessChrome，这里使用 antitamper 以验证正常请求放行与反 Hook 拦截。
	cfg.NavigatorCheck = guard.NavigatorAntiTamper
	testbrowser.Browser(t, router(cfg))
}

func TestRouterRespectsConfigFile(t *testing.T) {
	const rawJS = "window.rawDemo = 1;\n"
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = io.WriteString(w, rawJS)
	}))
	defer origin.Close()

	cfgFile := filepath.Join(t.TempDir(), "config.yml")
	content := "upstream: \"" + origin.URL + "\"\nproxy_js: false\n"
	if err := os.WriteFile(cfgFile, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := run.LoadConfig(cfgFile)
	if err != nil {
		t.Fatal(err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	store, err := guard.NewSQLiteStore(t.Context(), filepath.Join(t.TempDir(), "guard.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	handler, err := router(cfg)(guard.New(key, store), nil)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest("GET", "/app.js", nil))
	if w.Code != http.StatusOK || w.Body.String() != rawJS {
		t.Fatalf("proxy_js=false 时应保留上游 JS 原文，得到 %d %q", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("意外的 Content-Type：%v", w.Header())
	}
}

func TestChallengeStrictBlocksPlaywright(t *testing.T) {
	if os.Getenv("GUARD_BROWSER") != "1" {
		t.Skip("仅在 GUARD_BROWSER=1 时运行")
	}
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>strict</title></head><body>ok</body></html>`)
	}))
	defer origin.Close()

	cfg := run.DefaultConfig()
	cfg.Upstream = origin.URL
	cfg.ProxyJS = false
	cfg.NavigatorCheck = guard.NavigatorStrict

	assets, err := guard.NewAssets(t.Context(), nil, filepath.Join(root, "compiler", "worker.mjs"), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	defer assets.Close()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	store, err := guard.NewSQLiteStore(t.Context(), filepath.Join(t.TempDir(), "guard.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	handler, err := router(cfg)(guard.New(key, store), assets)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(handler)
	defer srv.Close()

	script := `
import { chromium } from 'playwright-core'
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
try {
  const page = await browser.newPage()
  const statuses = []
  page.on('response', (res) => { if (res.url().startsWith(process.argv[1])) statuses.push(res.status()) })
  await page.goto(process.argv[1], { waitUntil: 'load' })
  await page.waitForTimeout(800)
  if (!statuses.includes(412)) throw new Error('未看到 412 挑战: ' + statuses)
  if (!statuses.includes(403)) throw new Error('strict 模式未在 412 核验阶段返回 403: ' + statuses)
  if (statuses.includes(200) && (await page.content()).includes('<body>ok</body>')) throw new Error('Playwright 不应拿到 200 业务页面: ' + statuses)
  console.log('strict 412 拦截通过', statuses)
} finally {
  await browser.close()
}
`
	cmd := exec.Command("node", "--input-type=module", "-e", script, srv.URL)
	cmd.Dir = root
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	t.Log(string(out))
}

func TestAssetsBuildWithConfigChecks(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	cfgFile := filepath.Join(t.TempDir(), "config.yml")
	content := "checks:\n  navigator: true\n  automation: false\n  emulation: false\n  devtools: false\n  antihook: false\n  canvas: false\n  fingerprint: false\n  honeypot: false\n  behavior: false\n  cdp_port: false\n"
	if err := os.WriteFile(cfgFile, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := run.LoadConfig(cfgFile)
	if err != nil {
		t.Fatal(err)
	}
	assets, err := guard.NewAssets(t.Context(), nil, filepath.Join(root, "compiler", "worker.mjs"), time.Minute, cfg.WorkerEnv()...)
	if err != nil {
		t.Fatal(err)
	}
	defer assets.Close()
	w := httptest.NewRecorder()
	assets.ServeHTTP(w, httptest.NewRequest("GET", "/assets/guard.js", nil))
	if w.Code != http.StatusOK || w.Body.Len() == 0 {
		t.Fatalf("应返回动态构建并混淆的 guard.js，得到 status=%d len=%d", w.Code, w.Body.Len())
	}
}
