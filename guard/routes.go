package guard

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

// 同一把部署私钥的多个实例可以打开彼此的路由。域分离标签确保这里使用的
// 对称密钥与请求 JWE、响应密钥和一次性页面密钥彼此独立。
func routeCipher(key *rsa.PrivateKey) cipher.AEAD {
	secret, err := hkdf.Key(sha256.New, key.D.Bytes(), nil, "gin-guard/route/v1", 32)
	if err != nil {
		panic(err)
	}
	block, err := aes.NewCipher(secret)
	if err != nil {
		panic(err)
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		panic(err)
	}
	return aead
}

// 只允许还原为当前站点内的规范路径。不能信任调用方自行加密的请求参数，
// 否则把真实 API 路由放进 JWE 后，可能导致请求被错误分发到静态文件或管理入口。
func localTarget(raw string) (*url.URL, bool) {
	if len(raw) > 8192 || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || strings.ContainsAny(raw, "#\r\n\\") {
		return nil, false
	}
	u, err := url.ParseRequestURI(raw)
	if err != nil || u.Host != "" || u.Scheme != "" || strings.ContainsAny(u.Path, "\\\x00\r\n") || strings.Contains(strings.ToLower(u.EscapedPath()), "%2f") {
		return nil, false
	}
	if path.Clean(u.Path) != strings.TrimSuffix(u.Path, "/") && u.Path != "/" {
		return nil, false
	}
	return u, true
}

func apiTarget(raw string) (*url.URL, bool) {
	u, ok := localTarget(raw)
	if !ok || !strings.HasPrefix(u.Path, "/api/") || strings.Contains(raw, "?") || strings.Contains(u.Path, "%") || u.Path == "/api/" {
		return nil, false
	}
	return u, true
}

type routeContext struct{}

// 所有别名都是本站相对地址。第一字节区分用途，避免把页面密钥或静态资源
// 地址当作 API 使用。Host 参与认证，别名不能跨主机复用。
func (g *Guard) alias(host, target string) string {
	token := g.routes.Seal(nil, nil, []byte(target), []byte(host))
	return "/~" + base64.RawURLEncoding.EncodeToString(token)
}

func (g *Guard) resolve(host, raw string) (string, bool) {
	if len(raw) > 16384 || !strings.HasPrefix(raw, "/~") {
		return "", false
	}
	ciphertext, err := base64.RawURLEncoding.Strict().DecodeString(raw[2:])
	if err != nil {
		return "", false
	}
	plain, err := g.routes.Open(nil, nil, ciphertext, []byte(host))
	return string(plain), err == nil && len(plain) > 0
}

// Routes 在请求进入上游代理之前处理加密别名和受保护的 API，
// 普通页面仍交给 next。页面生成器通过上下文判断站点是否安装了这层路由。
func (g *Guard) Routes(next http.Handler, assets *Assets) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.WithContext(context.WithValue(r.Context(), routeContext{}, g))
		if strings.HasPrefix(r.URL.Path, "/~") {
			// 多段别名只服务静态资源，不能切换到取钥入口。
			if strings.Contains(r.URL.Path[2:], "/") {
				if r.Method != "GET" && r.Method != "HEAD" {
					reject(w, 405)
					return
				}
				u, ok := g.relativeTarget(r)
				if !ok {
					reject(w, 404)
					return
				}
				r.URL, r.RequestURI = u, u.RequestURI()
				next.ServeHTTP(w, r)
				return
			}
			route, ok := g.resolve(r.Host, r.URL.EscapedPath())
			if !ok {
				reject(w, 404)
				return
			}
			if route[0] == 'v' {
				g.verifyChallenge(w, r, []byte(route[1:]))
				return
			}
			if r.Method != "GET" && r.Method != "HEAD" {
				reject(w, 405)
				return
			}
			if r.URL.RawQuery != "" || r.URL.ForceQuery {
				reject(w, 400)
				return
			}
			switch route[0] {
			case 'k':
				g.PublicKey(w, r)
			case 'm':
				g.pageKey(w, r, []byte(route[1:]))
			case 's':
				if owner := cookieValue(r, serverCookie); owner == "" || route[1:] != digest(owner) {
					reject(w, http.StatusPreconditionFailed)
					return
				}
				if assets == nil {
					reject(w, 404)
					return
				}
				r.URL.Path, r.URL.RawPath = "/assets/guard.js", ""
				r.RequestURI = r.URL.RequestURI()
				if assets.pool != nil {
					raw, ok, err := g.store.Get(r.Context(), "gin-guard:v1:page:"+route[1:])
					if err != nil {
						reject(w, 503)
						return
					}
					if !ok || parsePageState(raw).Version != pageVersion {
						reject(w, 412)
						return
					}
					assets.serveSessionSDK(w, r, g.store, route[1:])
				} else {
					assets.ServeHTTP(w, r)
				}
			case 'a':
				u, ok := localTarget(route[1:])
				if !ok || !assetPath(u.Path) {
					reject(w, 404)
					return
				}
				r.URL = u
				r.RequestURI = u.RequestURI()
				next.ServeHTTP(w, r)
			default:
				reject(w, 404)
			}
			return
		}
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			g.serveAPI(w, r, next)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type pageTicket struct {
	Owner   string
	Expires int64
	Key     []byte
}

// meta 的 name 自身是经过认证加密的取钥票据。只在浏览器带回本页的
// HttpOnly Cookie 时发放密钥。JS 无需读取该 Cookie，也不把密钥写回 DOM。
func (g *Guard) pageKey(w http.ResponseWriter, r *http.Request, raw []byte) {
	var ticket pageTicket
	owner := cookieValue(r, serverCookie)
	if owner == "" || json.Unmarshal(raw, &ticket) != nil || ticket.Owner != digest(owner) || ticket.Expires < time.Now().Unix() || len(ticket.Key) != 32 {
		reject(w, http.StatusPreconditionFailed)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Write(ticket.Key)
}

type pageMarkup struct {
	name, content, sdk string
	placement          uint32
	randomize          bool
}

// 每次导航重新生成页面密钥。密文只装载启动参数，不改变标题或站点的 CSP。
// 浏览器收到的是 12 字节随机 IV、密文、16 字节认证标签拼接后的 Base64。
func (g *Guard) pageMarkup(r *http.Request, token, owner string) (pageMarkup, error) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return pageMarkup{}, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return pageMarkup{}, err
	}
	box, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return pageMarkup{}, err
	}
	raw, err := json.Marshal(pageTicket{digest(owner), time.Now().Add(10 * time.Minute).Unix(), key})
	if err != nil {
		return pageMarkup{}, err
	}
	name := g.alias(r.Host, "m"+string(raw))[2:]
	message, err := json.Marshal([]string{token, g.alias(r.Host, "k"), g.alias(r.Host, "v"+string(raw))})
	if err != nil {
		return pageMarkup{}, err
	}
	sealed := box.Seal(nil, nil, message, []byte(name))
	placement := sha256.Sum256([]byte("placement/" + owner))
	return pageMarkup{name: name, content: base64.StdEncoding.EncodeToString(sealed), sdk: g.assetAlias(r.Host, "s"+digest(owner)), randomize: true, placement: binary.BigEndian.Uint32(placement[:4])}, nil
}

// 在短缓存期内复用同一资源 URL。随机化每次页面的地址会令浏览器缓存失效。
// 这是内存优化，清空表不影响已发出的已认证地址继续解析。
func (g *Guard) assetAlias(host, target string) string {
	g.assetMu.Lock()
	defer g.assetMu.Unlock()
	if len(g.assetNames) >= 2048 || time.Now().After(g.assetUntil) {
		g.assetNames = make(map[string]string)
		g.assetUntil = time.Now().Add(time.Minute)
	}
	key := host + "\x00" + target
	if name, ok := g.assetNames[key]; ok {
		return name
	}
	name := g.alias(host, target)
	g.assetNames[key] = name
	return name
}

func assetPath(name string) bool {
	if strings.HasPrefix(name, "/api/") || strings.HasPrefix(name, "/~") {
		return false
	}
	switch strings.ToLower(path.Ext(name)) {
	case ".js", ".mjs", ".css", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".svg", ".woff", ".woff2":
		return true
	}
	return false
}

// CSS 和 ES 模块按文件目录解析相对依赖。把每一级目录也换成别名，保留浏览器
// 处理 ./ 和 ../ 所需的层数。每个目录票据绑定完整父路径，不能跨目录拼接。
func (g *Guard) relativeTarget(r *http.Request) (*url.URL, bool) {
	raw := r.URL.EscapedPath()
	if len(raw) > 16384 || !strings.HasPrefix(raw, "/~") {
		return nil, false
	}
	dir := "/"
	for depth := 0; depth <= 32; depth++ {
		part, rest, more := strings.Cut(raw[1:], "/")
		if !strings.HasPrefix(part, "~") {
			// 由 CSS url(...) 或模块 import 产生的相对资源名可能仍是明文。
			// 只允许规范的静态文件，并保留该相对依赖自己的查询参数。
			u, ok := localTarget(dir + raw[1:])
			if !ok || !assetPath(u.Path) || strings.Contains(u.Path, "%") {
				return nil, false
			}
			u.RawQuery, u.ForceQuery = r.URL.RawQuery, r.URL.ForceQuery
			return u, true
		}
		target, ok := g.resolve(r.Host, "/"+part)
		if !ok || !strings.HasPrefix(target[1:], dir) {
			return nil, false
		}
		if !more {
			u, ok := localTarget(target[1:])
			if target[0] != 'a' || !ok || !assetPath(u.Path) || r.URL.RawQuery != "" || r.URL.ForceQuery || strings.Contains(u.EscapedPath()[len(dir):], "/") {
				return nil, false
			}
			return u, true
		}
		child := target[1+len(dir):]
		if target[0] != 'd' || len(child) < 2 || strings.Count(child, "/") != 1 || !strings.HasSuffix(child, "/") {
			return nil, false
		}
		dir, raw = target[1:], "/"+rest
	}
	return nil, false
}

// 只改写相对本站的资源地址，不能把外站路径变成本地路由。
func aliasAsset(r *http.Request, raw string, relative bool, alias func(string) string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host != "" || u.Scheme != "" || u.Path == "" || strings.HasPrefix(raw, "//") {
		return raw
	}
	target := r.URL.ResolveReference(u)
	if !assetPath(target.Path) || strings.Contains(target.Path, "%") {
		return raw
	}
	uri := target.RequestURI()
	if _, ok := localTarget(uri); !ok {
		return raw
	}
	result := alias("a" + uri)
	if relative && path.Dir(target.Path) != "/" {
		var prefix strings.Builder
		dir := "/"
		dirs := strings.Split(target.EscapedPath()[1:], "/")
		if len(dirs) > 33 {
			return raw
		}
		for _, part := range dirs[:len(dirs)-1] {
			dir += part + "/"
			prefix.WriteString(alias("d" + dir))
			if prefix.Len()+len(result) > 16384 {
				return raw
			}
		}
		result = prefix.String() + result
	}
	if u.Fragment != "" {
		result += "#" + u.EscapedFragment()
	}
	return result
}

func (g *Guard) renderPage(r *http.Request, src []byte, token, owner string) ([]byte, error) {
	if r.Context().Value(routeContext{}) != g {
		return InjectHTML(src, token)
	}
	tags, err := g.pageMarkup(r, token, owner)
	if err != nil {
		return nil, err
	}
	html, err := injectHTML(src, tags, r)
	if len(html) > maxInlinePage {
		return nil, errors.New("页面改写后过大")
	}
	return html, err
}
