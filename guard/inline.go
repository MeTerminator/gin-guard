package guard

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	xhtml "golang.org/x/net/html"
)

const (
	maxInlineScripts = 64
	maxInlineSource  = 2 << 20  // 和代理的单个外链脚本上限相同。
	maxInlinePage    = 16 << 20 // 内联脚本附带解释器，产物可能比源页面大。
)

// hasScriptHash 同时用于响应头和 meta。修改脚本的任一字节都会改变其哈希。
// 即使 CSP 同时包含 nonce，也可能有只依赖哈希的脚本，因此保守地保留页面原文。
func hasScriptHash(policy string) bool {
	for _, directive := range strings.FieldsFunc(strings.ToLower(policy), func(c rune) bool { return c == ';' || c == ',' }) {
		fields := strings.Fields(directive)
		if len(fields) == 0 {
			continue
		}
		switch fields[0] {
		case "script-src", "script-src-elem", "default-src":
			for _, source := range fields[1:] {
				if strings.HasPrefix(source, "'sha256-") || strings.HasPrefix(source, "'sha384-") || strings.HasPrefix(source, "'sha512-") {
					return true
				}
			}
		}
	}
	return false
}

// inlineExtension 先区分经典脚本、模块和纯数据。src="" 也是外链标签，
// 不能用属性值是否为空判断。type 未提供时兼容旧页面的 language 属性。
func inlineExtension(tag xhtml.Token) string {
	hasType := false
	for _, attr := range tag.Attr {
		switch attr.Key {
		case "src", "data-guard-skip":
			return ""
		case "type":
			hasType = true
		}
	}
	kind := tagAttr(tag, "type")
	if lang := tagAttr(tag, "language"); !hasType && lang != "" {
		kind = "text/" + lang
	}
	// 浏览器按脚本类型字符串匹配。JSON、importmap、模板等不能送进 JS 编译器。
	switch strings.ToLower(strings.Trim(kind, " \n\r\t\f")) {
	case "module":
		return ".mjs"
	case "", "application/ecmascript", "application/javascript", "application/x-ecmascript",
		"application/x-javascript", "text/ecmascript", "text/javascript", "text/javascript1.0",
		"text/javascript1.1", "text/javascript1.2", "text/javascript1.3", "text/javascript1.4",
		"text/javascript1.5", "text/jscript", "text/livescript", "text/x-ecmascript", "text/x-javascript":
		return ".js"
	}
	return ""
}

type inlineScript struct {
	start, end int
	ext        string
}

// Babel 的诊断信息有时包含源码片段。内联脚本可能带页面数据，
// 所以日志只记录脚本编号，调用方仍可用 errors.Is 和 errors.As 检查原始错误。
type inlineCompileError struct {
	name string
	err  error
}

func (e *inlineCompileError) Error() string {
	return "编译 " + e.name + " 失败，请检查脚本语法和 Worker 状态"
}
func (e *inlineCompileError) Unwrap() error { return e.err }

// inlineRanges 只记录脚本内容的起止位置。保留标签、nonce、换行和其余 HTML 的原始字节。
// 先扫描完整页面再编译，这样即便 CSP 出现在脚本后面也不会先发起编译任务。
func inlineRanges(src []byte) ([]inlineScript, error) {
	var scripts []inlineScript
	z := xhtml.NewTokenizer(bytes.NewReader(src))
	offset, templates := 0, 0
	var active inlineScript
	for {
		kind := z.Next()
		start := offset
		offset += len(z.Raw())
		switch kind {
		case xhtml.ErrorToken:
			if err := z.Err(); err != io.EOF {
				return nil, err
			}
			if active.ext != "" {
				return nil, errors.New("内联 script 缺少结束标签")
			}
			return scripts, nil
		case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
			// 分词器将 noscript、textarea、style 等作为原始文本读取，里面的标签不会进入这里。
			tag := z.Token()
			if tag.Data == "template" {
				templates++
			}
			if templates > 0 {
				continue
			}
			switch tag.Data {
			case "meta":
				if strings.EqualFold(strings.TrimSpace(tagAttr(tag, "http-equiv")), "Content-Security-Policy") && hasScriptHash(tagAttr(tag, "content")) {
					return nil, nil
				}
			case "script":
				active = inlineScript{start: offset, ext: inlineExtension(tag)}
			}
		case xhtml.EndTagToken:
			tag := z.Token()
			if tag.Data == "template" && templates > 0 {
				templates--
			}
			if tag.Data != "script" || active.ext == "" {
				continue
			}
			active.end = start
			body := src[active.start:active.end]
			if len(bytes.TrimSpace(body)) > 0 {
				if len(scripts) >= maxInlineScripts {
					return nil, fmt.Errorf("单页可编译的内联脚本不能超过 %d 个", maxInlineScripts)
				}
				if len(body) > maxInlineSource {
					return nil, errors.New("单个内联脚本超过 2 MiB")
				}
				if !utf8.Valid(body) {
					return nil, errors.New("内联脚本需要 UTF-8 编码")
				}
				scripts = append(scripts, active)
			}
			active = inlineScript{}
		}
	}
}

// 在 script 上下文中复查编译结果。既要防止提前出现 </script>，也要防止
// HTML 转义状态吞掉真正的结束标签。直接替换字符串可能改变正则和模板的含义。
func validInlineCode(code string) bool {
	if strings.TrimSpace(code) == "" || !utf8.ValidString(code) {
		return false
	}
	z := xhtml.NewTokenizerFragment(io.MultiReader(strings.NewReader(code), strings.NewReader("</script>")), "script")
	return z.Next() == xhtml.TextToken && len(z.Raw()) == len(code) && z.Next() == xhtml.EndTagToken
}

// compileInline 在原位置替换可执行的脚本，保持脚本执行顺序和模块加载方式。
// 代理传入 Worker 回调。任何一次编译失败都不发送半成品。
func compileInline(src []byte, transform func(name string, source []byte) (string, error)) ([]byte, error) {
	if transform == nil {
		return src, nil
	}
	if len(src) > maxHTML {
		return nil, errors.New("待编译 HTML 超过 8 MiB")
	}
	scripts, err := inlineRanges(src)
	if err != nil {
		return nil, err
	}
	if len(scripts) == 0 {
		return src, nil
	}
	out := make([]byte, 0, len(src))
	cursor := 0
	for i, script := range scripts {
		name := fmt.Sprintf("/inline-%d%s", i+1, script.ext)
		code, err := transform(name, src[script.start:script.end:script.end])
		if err != nil {
			return nil, &inlineCompileError{name: name, err: err}
		}
		if len(out)+(script.start-cursor)+len(code) > maxInlinePage {
			return nil, errors.New("编译后 HTML 超过 16 MiB")
		}
		if !validInlineCode(code) {
			return nil, fmt.Errorf("%s 的编译结果无法安全嵌入 HTML", name)
		}
		out = append(out, src[cursor:script.start]...)
		out = append(out, code...)
		cursor = script.end
	}
	if len(out)+len(src)-cursor > maxInlinePage {
		return nil, errors.New("编译后 HTML 超过 16 MiB")
	}
	return append(out, src[cursor:]...), nil
}
