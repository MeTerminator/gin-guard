package guard

import (
	"bytes"
	"testing"
)

func TestInjectHTMLPlacement(t *testing.T) {
	const sdk = `<meta name="guard-page" content="fresh"><script src="/assets/guard.js"></script>`
	for _, tc := range []struct {
		name, prefix, rest string
	}{
		{"有 head", `<!DOCTYPE html><HTML lang="zh"><HEAD><META charset='utf-8'>`, `<script>fetch('/api/test')</script></HEAD><BODY>正文</BODY>`},
		{"省略 head", "\xef\xbb\xbf<!doctype html>\r\n<html>\r\n<meta charset=utf-8>\n", `<title>中文页面</title><main>内容</main>`},
		{"空 head", `<html><head>`, `</head><body></body></html>`},
		{"省略所有外层标签", "", `<button>发送</button>`},
		{"正文开头", "", "正文"},
		{"保留 CSP", `<head><meta http-equiv="Content-Security-Policy" content="script-src 'self'">`, `<base href="//other.example/"><script src="app.js"></script>`},
		{"注释、模板和脚本字符串", `<!-- <script nonce="fake"> --><head>`, `<template><script nonce="fake" src="/assets/guard.js"></script></template><script>let example = '<meta name="guard-page">'</script>`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := []byte(tc.prefix + tc.rest)
			got, err := InjectHTML(src, "fresh")
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.prefix+sdk+tc.rest || string(src) != tc.prefix+tc.rest {
				t.Fatalf("意外的 HTML 改动：%s", got)
			}
			twice, err := InjectHTML(got, "fresh")
			if err != nil || !bytes.Equal(twice, got) {
				t.Fatalf("重复注入改变了页面：%s，%v", twice, err)
			}
		})
	}
}

func TestInjectHTMLRefreshAndEscape(t *testing.T) {
	const old = `<head><meta name=guard-page content=stale><script nonce='a&quot;b' src='app.js'></script></head><body><SCRIPT src='/assets/guard.js?v=1'></SCRIPT><script src="/assets/guard.js"></script></body>`
	got, err := InjectHTML([]byte(old), `"><img src=x>&`)
	if err != nil {
		t.Fatal(err)
	}
	const want = `<head><meta name="guard-page" content="&#34;&gt;&lt;img src=x&gt;&amp;"><script src="/assets/guard.js" nonce="a&#34;b"></script><script nonce='a&quot;b' src='app.js'></script></head><body></body>`
	if string(got) != want {
		t.Fatalf("令牌更新、转义或 nonce 复制失败：%s", got)
	}
}

func TestInjectHTMLRejectsUnsafeInput(t *testing.T) {
	for _, src := range []string{"\xff\xfe<\x00", `<script src="/assets/guard.js">`} {
		if _, err := InjectHTML([]byte(src), "fresh"); err == nil {
			t.Fatal("无法安全改写时应返回错误")
		}
	}
}

func TestSessionPlacement(t *testing.T) {
	const prefix = `<head><meta name="a"><meta charset="utf-8"/><meta name="b"><meta http-equiv="Content-Security-Policy" content="script-src 'self'"/>`
	const meta = `<meta name="viewport" content="width=device-width">`
	const title = `<title>原始标题</title>`
	const tail = `<base href="/"><script nonce="abc">app()</script></head>`
	const sdk = `<meta name="n" content="c"><script src="/~sdk" nonce="abc"></script>`
	for i, middle := range []string{sdk + meta + title, meta + sdk + title, meta + title + sdk} {
		tags := pageMarkup{name: "n", content: "c", sdk: "/~sdk", randomize: true, placement: uint32(i)}
		got, err := injectHTML([]byte(prefix+meta+title+tail), tags, nil)
		if err != nil || string(got) != prefix+middle+tail {
			t.Fatalf("插入位置 %d：%s，%v", i, got, err)
		}
	}
}
