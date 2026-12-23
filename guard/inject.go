package guard

import (
	"bytes"
	"errors"
	"html"
	"io"
	"net/http"
	"slices"
	"strings"

	xhtml "golang.org/x/net/html"
)

// InjectHTML 在页面的第一段业务 JS 运行前放入本次页面的令牌和同步 SDK。
// 这里使用 HTML 分词器寻找真正的标签，避免误改注释、JS 字符串或模板。
// 除旧的 guard-page 和 SDK 标签外，保留原文，不重新序列化整个 HTML。
func InjectHTML(src []byte, token string) ([]byte, error) {
	return injectHTML(src, pageMarkup{name: "guard-page", content: token, sdk: "/assets/guard.js"}, nil)
}

func injectHTML(src []byte, tags pageMarkup, r *http.Request) ([]byte, error) {
	if bytes.HasPrefix(src, []byte{0xff, 0xfe}) || bytes.HasPrefix(src, []byte{0xfe, 0xff}) {
		return nil, errors.New("不支持向 UTF-16 页面插入 UTF-8 脚本")
	}

	// 保留 UTF-8 BOM 在文档最前面，不能把它当成正文。
	body := bytes.TrimPrefix(src, []byte("\xef\xbb\xbf"))
	offset := len(src) - len(body)
	out := make([]byte, 0, len(src)+len(tags.content)+256)
	out = append(out, src[:offset]...)
	z := xhtml.NewTokenizer(bytes.NewReader(body))
	insertAt := -1
	var nonce string
	var templateDepth int
	var skipSDK, hasBase, inTitle bool
	for {
		kind := z.Next()
		if kind == xhtml.ErrorToken {
			if err := z.Err(); err != io.EOF {
				return nil, err
			}
			if skipSDK {
				return nil, errors.New("页面中已有的 guard.js 标签缺少结束标签")
			}
			break
		}

		// Token() 会将标签名转换成小写并解码实体。用偏移量从 src 读取原始字节，
		// 这样标签大小写、引号、换行、脚本内容都不受解析过程影响。
		start := offset
		offset += len(z.Raw())
		raw := src[start:offset]
		var tag xhtml.Token
		if kind == xhtml.StartTagToken || kind == xhtml.SelfClosingTagToken || kind == xhtml.EndTagToken {
			tag = z.Token()
		}
		if skipSDK {
			if kind == xhtml.EndTagToken && tag.Data == "script" {
				skipSDK = false
			}
			continue
		}

		// template 中的内容尚未执行，不使用其中的 nonce，也不修改其内容。
		if tag.Data == "template" {
			if kind == xhtml.EndTagToken {
				templateDepth = max(0, templateDepth-1)
			} else {
				templateDepth++
			}
		}
		if templateDepth == 0 && (kind == xhtml.StartTagToken || kind == xhtml.SelfClosingTagToken) {
			if tag.Data == "base" && tagAttr(tag, "href") != "" {
				hasBase = true
			}
			switch tag.Data {
			case "meta":
				if strings.EqualFold(tagAttr(tag, "name"), "guard-page") {
					continue
				}
			case "script":
				if nonce == "" {
					nonce = tagAttr(tag, "nonce")
				}
				// 原来可能在页尾手工加载了 SDK，统一移到业务代码之前。
				path := strings.TrimSpace(tagAttr(tag, "src"))
				if i := strings.IndexAny(path, "?#"); i >= 0 {
					path = path[:i]
				}
				if path == "/assets/guard.js" {
					skipSDK = kind != xhtml.SelfClosingTagToken
					continue
				}
			}
		}

		// 仅替换真实、可安全定位的本站资源属性，不改业务 meta、脚本正文、模板或外站。
		// base 可能指向第三方，不能在此把它的资源错误地改写为当前站点。
		if tags.asset != nil && !hasBase && templateDepth == 0 && (kind == xhtml.StartTagToken || kind == xhtml.SelfClosingTagToken) {
			field := ""
			relative := false
			switch tag.Data {
			case "script":
				field = "src"
				// 经典脚本也可以调用 import("./...")，不能丢掉原始目录层级。
				relative = true
			case "img":
				field = "src"
			case "link":
				switch strings.ToLower(tagAttr(tag, "rel")) {
				case "stylesheet", "modulepreload":
					field = "href"
					relative = true
				case "icon", "preload":
					field = "href"
					relative = true
				}
			}
			if field != "" {
				for i, attr := range tag.Attr {
					if attr.Key != field {
						continue
					}
					if changed := aliasAsset(r, attr.Val, relative, tags.asset); changed != attr.Val {
						tag.Attr[i].Val = changed
						raw = []byte(tag.String())
					}
					break
				}
			}
		}
		// 保留开头的 charset、CSP 等 meta，在 base 改写 URL 和业务脚本执行前插入。
		// 省略 head 时，浏览器会为最前面的 meta 和 script 自动补出隐式 head。
		if insertAt < 0 {
			// 让浏览器先读完原始标题，再等待同步 SDK。没有标题时仍在第一段
			// 业务脚本前安装。旧 InjectHTML 的插入位置保持不变。
			if tags.asset != nil && kind == xhtml.StartTagToken && tag.Data == "title" {
				inTitle = true
			}
			if !inTitle && !headPreamble(kind, tag.Data, raw) {
				insertAt = len(out)
			}
			if kind == xhtml.EndTagToken && tag.Data == "title" {
				inTitle = false
			}
		}
		out = append(out, raw...)
	}
	if insertAt < 0 {
		insertAt = len(out)
	}
	out = append(out, src[offset:]...)

	// 只写 HTML 属性，不把字符串拼进可执行的 JavaScript。nonce 沿用站点现有值，
	// 不删除 CSP 也不新增 unsafe-inline。同步脚本负责在后续业务代码之前安装钩子。
	attrs := ""
	if nonce != "" {
		attrs = ` nonce="` + html.EscapeString(nonce) + `"`
	}
	markup := `<meta name="` + html.EscapeString(tags.name) + `" content="` + html.EscapeString(tags.content) +
		`"><script src="` + html.EscapeString(tags.sdk) + `"` + attrs + `></script>`
	return slices.Insert(out, insertAt, []byte(markup)...), nil
}

func tagAttr(tag xhtml.Token, name string) string {
	for _, attr := range tag.Attr {
		if attr.Key == name {
			return attr.Val
		}
	}
	return ""
}

func headPreamble(kind xhtml.TokenType, tag string, raw []byte) bool {
	switch kind {
	case xhtml.DoctypeToken, xhtml.CommentToken:
		return true
	case xhtml.TextToken:
		return len(bytes.Trim(raw, " \r\n\t\f")) == 0
	case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
		return tag == "html" || tag == "head" || tag == "meta"
	}
	return false
}
