package testbrowser

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"example.com/gin-guard/guard"
)

// chromeFixture 为实际站点的首页创建临时副本，生产模板不包含 eval 测试代码。
// 两种入口都读取工作目录中的 index.html。示例上游也按相对路径提供静态文件。
func chromeFixture(t *testing.T, root string) {
	t.Helper()
	read := func(name string) []byte {
		data, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}

	page := read(filepath.Join("internal", "echo", "static", "index.html"))
	marker := []byte(`<script src="/assets/demo.js">`)
	i := bytes.Index(page, marker)
	if i < 0 {
		t.Fatal("示例页面中未找到业务脚本")
	}
	fragment := read(filepath.Join("internal", "testbrowser", "testdata", "inline.html"))
	page = bytes.Join([][]byte{page[:i], fragment, page[i:]}, nil)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), page, 0600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
}

// Browser 在随机端口启动路由，让 Node 执行实际下发的混淆脚本。
func Browser(t *testing.T, router func(*guard.Guard, *guard.Assets) (http.Handler, error)) {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join("web", "test", "integration.mjs")
	if os.Getenv("GUARD_BROWSER") == "1" {
		chromeFixture(t, root)
		script = filepath.Join("web", "test", "chrome.mjs")
	} else {
		t.Chdir(root)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	// Worker 使用原项目的绝对路径，避免依赖测试临时目录。
	assets, err := guard.NewAssets(t.Context(), nil, filepath.Join(root, "compiler", "worker.mjs"), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	defer assets.Close()
	store, err := guard.NewSQLiteStore(t.Context(), filepath.Join(t.TempDir(), "guard.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	handler, err := router(guard.New(key, store), assets)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(handler)
	defer srv.Close()
	cmd := exec.Command("node", script, srv.URL)
	cmd.Dir = root
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	t.Log(string(out))
}
