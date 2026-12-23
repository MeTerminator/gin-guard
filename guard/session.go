package guard

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"slices"
	"strings"
	"time"

	xhtml "golang.org/x/net/html"
)

const (
	challengeCSP  = "default-src 'none'; script-src 'self'; connect-src 'self'; frame-src 'self' about:; worker-src 'self' blob:; child-src 'self' blob:; base-uri 'none'; frame-ancestors 'self'"
	serverCookie  = "GuardO"
	pageCookie    = "GuardP"
	sessionLife   = 8 * time.Hour
	challengeLife = 5 * time.Minute
	maxPageTokens = 16
)

type pageState struct {
	Active  []string `json:"a,omitempty"`
	Pending string   `json:"p,omitempty"`
}

func parsePageState(raw string) pageState {
	if raw == "" || raw == "blocked" {
		return pageState{}
	}
	if strings.HasPrefix(raw, "{") {
		var st pageState
		if json.Unmarshal([]byte(raw), &st) == nil {
			return st
		}
		return pageState{}
	}
	if p, ok := strings.CutPrefix(raw, pendingPagePrefix); ok {
		return pageState{Pending: p}
	}
	return pageState{Active: []string{raw}}
}

func encodePageState(st pageState) string {
	data, err := json.Marshal(st)
	if err != nil {
		return ""
	}
	return string(data)
}

func touchAndAppend(active []string, keep, next string) []string {
	out := make([]string, 0, len(active)+2)
	keepFound := false
	for _, item := range active {
		if item == next {
			continue
		}
		if keep != "" && item == keep {
			keepFound = true
			continue
		}
		out = append(out, item)
	}
	if keepFound {
		out = append(out, keep)
	}
	out = append(out, next)
	if len(out) > maxPageTokens {
		out = out[len(out)-maxPageTokens:]
	}
	return out
}

// 浏览器先收到 O，执行 meta 中的字节码后才会写入 P。存储层只保存摘要。
// 同一 O 会话保留最近 maxPageTokens 个有效 P，兼容查看源代码、刷新、多标签与后退。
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
	raw, ok, err := g.store.Get(r.Context(), "gin-guard:v1:page:"+digest(o))
	if err != nil || !ok {
		return false, err
	}
	st := parsePageState(raw)
	return slices.Contains(st.Active, digest(p)), nil
}

// issue 签发新页面凭据（不携带旧 P）。
func (g *Guard) issue(ctx context.Context, o string, secure, challenge bool) (string, *http.Cookie, error) {
	return g.issueFor(ctx, o, "", secure, challenge)
}

// issueFor 在已验证的 200 导航时沿用会话窗口并把 currentP 移到末尾保活，
// 防止用户反复查看页面源代码（不执行新 JS）时把当前页面正在使用的 P 挤出窗口。
func (g *Guard) issueFor(ctx context.Context, o, currentP string, secure, challenge bool) (string, *http.Cookie, error) {
	if o == "" {
		var b [32]byte
		rand.Read(b[:])
		o = base64.RawURLEncoding.EncodeToString(b[:])
	}
	key := "gin-guard:v1:page:" + digest(o)
	meta, p := pageProgram(challenge)
	pDigest := digest(p)
	ttl := sessionLife
	var st pageState
	if challenge {
		ttl = challengeLife
		if g.challengeVerifyRequired() {
			st = pageState{Pending: pDigest}
		} else {
			st = pageState{Active: []string{pDigest}}
		}
	} else {
		var existing pageState
		if raw, ok, err := g.store.Get(ctx, key); err == nil && ok {
			existing = parsePageState(raw)
		}
		keep := ""
		if currentP != "" {
			keep = digest(currentP)
		}
		st = pageState{Active: touchAndAppend(existing.Active, keep, pDigest)}
	}
	err := g.store.Set(ctx, key, encodePageState(st), ttl)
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
