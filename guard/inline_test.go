package guard

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestInlineScriptOrder(t *testing.T) {
	const before = "\xef\xbb\xbf<html>\r\n<head>" +
		`<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'nonce-test'">` +
		`<ScRiPt nonce='test' type=' tEXt/JavaScript '>`
	const middle = `</ScRiPt><script async src='/assets/app.js'></script><script type=MoDuLe nonce=test>`
	const after = `</script></head><body>界面</body></html>`
	const first = "const message = '中文 &amp;';\r\n"
	const second = "import {a} from './a.js'\n"
	html := before + first + middle + second + after
	src := []byte(html)
	var names, inputs []string
	out, err := compileInline(src, func(name string, source []byte) (string, error) {
		names = append(names, name)
		inputs = append(inputs, string(source))
		return "/*" + name + "*/", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(names, []string{"/inline-1.js", "/inline-2.mjs"}) || !slices.Equal(inputs, []string{first, second}) {
		t.Fatal(names, inputs)
	}
	if string(src) != html || string(out) != before+"/*/inline-1.js*/"+middle+"/*/inline-2.mjs*/"+after {
		t.Fatalf("标签、原文或顺序有误：%s", out)
	}
}

func TestInlineKeepsNonScripts(t *testing.T) {
	const untouched = `
 <!-- <script>evil()</script> -->
 <script src="/assets/guard.js">ignored()</script>
 <script src="">ignored()</script>
 <script src>ignored()</script>
 <script DATA-GUARD-SKIP>ignored()</script>
 <script type="application/ld+json">{"x":"<script>"}</script>
 <script type="application/json">{"k":"&amp;"}</script>
 <script type=importmap>{}</script>
 <script type=speculationrules>{}</script>
 <script type=text/x-template><h1>标题</h1></script>
 <script language=vbscript>ignored()</script>
 <template><template><script>ignored()</script></template><script>ignored()</script></template>
 <textarea><script>ignored()</script></textarea>
 <noscript><script>ignored()</script></noscript>
 <script></script>
 <script>    </script>`
	const start = `<script language=JavaScript>`
	const end = `</script>`
	got, err := compileInline([]byte(untouched+start+"good()"+end), func(name string, source []byte) (string, error) {
		if name != "/inline-1.js" || string(source) != "good()" {
			t.Fatalf("不应该处理 %s: %s", name, source)
		}
		return "done()", nil
	})
	if err != nil || string(got) != untouched+start+"done()"+end {
		t.Fatalf("不应改动的数据发生变化：%s，%v", got, err)
	}
}

func TestInlineHashPolicy(t *testing.T) {
	for _, hash := range []string{"script-src 'sha256-aa'", "script-src-elem 'self' 'SHA384-ab'", "script-src 'nonce-k'; default-src 'sha512-abc'", "img-src https:,script-src 'sha256-abc'"} {
		page := []byte(`<script>keep()</script><meta content="` + hash + `" http-equiv=Content-Security-Policy>`)
		got, err := compileInline(page, func(string, []byte) (string, error) {
			t.Fatal("哈希策略下不得改写脚本")
			return "", nil
		})
		if err != nil || !bytes.Equal(got, page) {
			t.Fatal(hash, err)
		}
	}
	if hasScriptHash("style-src 'sha256-abc'; script-src 'nonce-test'") {
		t.Fatal("误将 CSS 哈希当作脚本哈希")
	}
}

func TestInlineErrors(t *testing.T) {
	for _, s := range []string{
		"<script>missing()",
		"<script>\xff</script>",
		strings.Repeat("<script>code()</script>", maxInlineScripts+1),
		"<script>" + strings.Repeat("a", maxInlineSource+1) + "</script>",
	} {
		got, err := compileInline([]byte(s), func(string, []byte) (string, error) {
			t.Fatal("应在调用 Worker 前拒绝不可处理的输入")
			return "", nil
		})
		if got != nil || err == nil {
			t.Fatal("应报告输入错误")
		}
	}
	const src = `<script>first()</script><script>second()</script>`
	stop := errors.New("worker error")
	got, err := compileInline([]byte(src), func(name string, _ []byte) (string, error) {
		if name == "/inline-2.js" {
			return "", stop
		}
		return "done()", nil
	})
	if got != nil || !errors.Is(err, stop) || !strings.Contains(err.Error(), "inline-2.js") || strings.Contains(err.Error(), stop.Error()) {
		t.Fatal("编译失败必须明确报错且无部分输出", err)
	}
	for _, code := range []string{"", `var data = "</ScRiPt ><p>BAD"`, `var data = "<!--<script>"`, strings.Repeat("a", maxInlinePage)} {
		got, err := compileInline([]byte(src), func(string, []byte) (string, error) { return code, nil })
		if got != nil || err == nil {
			t.Fatal("不安全的结果进入了页面")
		}
	}
	if !validInlineCode(`var data = "<\/script>";`) {
		t.Fatal("合法转义字符串被拒绝")
	}
}

func TestPrepareScriptsPreservesSource(t *testing.T) {
	const original = `<script nonce="test">window.example = 1</script>`
	policies := []string{"default-src 'self'", "script-src-elem 'sha256-aabbcc=='"}
	for _, tc := range []struct {
		name   string
		header http.Header
		assets *Assets
	}{
		// 一个没有队列的 Assets 会拒绝所有编译任务。它可以验证是否真的跳过了 Worker。
		{"第二条响应头含脚本哈希", http.Header{"Content-Security-Policy": slices.Clone(policies)}, &Assets{}},
		{"未配置脚本服务", nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := []byte(original)
			got, err := prepareScripts(t.Context(), src, tc.header, tc.assets)
			if err != nil || string(got) != original || string(src) != original {
				t.Fatalf("应保留原始页面，得到 %q，%v", got, err)
			}
			if tc.header != nil && !slices.Equal(tc.header.Values("Content-Security-Policy"), policies) {
				t.Fatal("不应改写 CSP")
			}
		})
	}
}

func TestInlineFailureKeepsPageCookie(t *testing.T) {
	store := newTestSQLite(t)
	g := &Guard{store: store}
	const src = `<script>const =</script>`
	o, p := strings.Repeat("o", 43), strings.Repeat("p", 43)
	if err := store.Set(t.Context(), "gin-guard:v1:page:"+digest(o), testActivePage(p), time.Minute); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "https://example.org/", nil)
	r.AddCookie(&http.Cookie{Name: serverCookie, Value: o})
	r.AddCookie(&http.Cookie{Name: pageCookie, Value: p})
	// 模拟常驻 Worker 的错误响应，不必为这个单测再启动 Node。
	failure := errors.New("测试编译失败")
	scripts := &Assets{jobs: make(chan scriptJob, 1)}
	go func() {
		select {
		case job := <-scripts.jobs:
			job.reply <- scriptResult{err: failure}
		case <-t.Context().Done():
		}
	}()
	w := httptest.NewRecorder()
	upstream := &http.Response{Header: w.Header(), Body: io.NopCloser(strings.NewReader(src))}
	defer upstream.Body.Close()
	if err := g.injectResponse(r, upstream, scripts); !errors.Is(err, failure) {
		t.Fatalf("未传递编译错误：%v", err)
	}
	if len(w.Header().Values("Set-Cookie")) != 0 {
		t.Fatal("编译失败不应重新签发 Cookie")
	}
	if valid, err := g.paired(r); err != nil || !valid {
		t.Fatalf("原页面的 O/P 应保持有效：%v", err)
	}
}
