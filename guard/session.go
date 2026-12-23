package guard

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"html"
	"net/http"
	"strings"
	"time"

	xhtml "golang.org/x/net/html"
)

const (
	challengeCSP = "default-src 'none'; script-src 'self'; connect-src 'self'; frame-src 'self' about:; worker-src 'self' blob:; child-src 'self' blob:; base-uri 'none'; frame-ancestors 'self'"
	serverCookie = "GuardO"
	pageCookie   = "GuardP"
	sessionLife  = 8 * time.Hour
)

// 浏览器先收到 O，执行 meta 中的字节码后才会写入 P。Redis 只保存摘要。
// 通过 O 找到当前的 P，刷新页面就会替换旧值。O 本身不交给前端脚本。
func digest(value string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(value))) }

func cookieValue(r *http.Request, name string) string {
	c, err := r.Cookie(name)
	if err != nil || len(c.Value) != 43 {
		return ""
	}
	return c.Value
}

func (g *Guard) paired(r *http.Request) (bool, error) {
	o, p := cookieValue(r, serverCookie), cookieValue(r, pageCookie)
	if o == "" || p == "" {
		return false, nil
	}
	want, ok, err := g.store.Get(r.Context(), "gin-guard:v1:page:"+digest(o))
	if err != nil {
		return false, err
	}
	return ok && want == digest(p), nil
}

// issue 先把期望值登记到存储后端，再发响应。没有通过验证时不沿用客户端提供的 O。
func (g *Guard) issue(ctx context.Context, o string, secure, challenge bool) (string, *http.Cookie, error) {
	if o == "" {
		var b [32]byte
		rand.Read(b[:])
		o = base64.RawURLEncoding.EncodeToString(b[:])
	}
	meta, p := pageProgram(challenge)
	ttl := sessionLife
	stored := digest(p)
	if challenge {
		ttl = 2 * time.Minute
		if g.challengeVerifyRequired() {
			stored = pendingPagePrefix + stored
		}
	}
	err := g.store.Set(ctx, "gin-guard:v1:page:"+digest(o), stored, ttl)
	c := &http.Cookie{Name: serverCookie, Value: o, Path: "/", HttpOnly: true, Secure: secure, SameSite: http.SameSiteLaxMode, MaxAge: int(sessionLife.Seconds())}
	return meta, c, err
}

// 只提取标题文本。标题可能包含实体甚至标签形状的字符串，必须先解码再转义，
// 避免将标题里的字符当成验证页的标签。没有标题的页面使用空标题。
func challengeHTML(src []byte) []byte {
	z := xhtml.NewTokenizer(bytes.NewReader(src))
	title := ""
	depth := 0
scan:
	for {
		kind := z.Next()
		switch kind {
		case xhtml.ErrorToken:
			break scan
		case xhtml.StartTagToken:
			tag, _ := z.TagName()
			switch string(tag) {
			case "template", "svg", "math":
				depth++
			case "body":
				if depth == 0 {
					break scan
				}
			case "title":
				if depth == 0 {
					if z.Next() == xhtml.TextToken {
						title = strings.TrimSpace(string(z.Text()))
					}
					break scan
				}
			}
		case xhtml.EndTagToken:
			tag, _ := z.TagName()
			switch string(tag) {
			case "template", "svg", "math":
				depth = max(0, depth-1)
			}
		}
	}
	return []byte(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>` + html.EscapeString(title) + `</title></head><body></body></html>`)
}
