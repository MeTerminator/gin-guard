package guard

import (
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strconv"
	"strings"
)

// 控制 HTML 缓冲区大小。二进制下载、普通静态文件和流式 API 不经过此缓冲区。
const maxHTML = 8 << 20

// Proxy 保留原有的仅 API 模式。SiteProxy 额外转发站点页面，并自动为 HTML 注入 SDK。
func (g *Guard) Proxy(upstream string) (http.Handler, error) { return g.proxy(upstream, false, nil) }
func (g *Guard) SiteProxy(upstream string, scripts *Assets) (http.Handler, error) {
	return g.proxy(upstream, true, scripts)
}

func (g *Guard) proxy(upstream string, site bool, scripts *Assets) (http.Handler, error) {
	target, err := url.Parse(upstream)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Hostname() == "" || target.User != nil || target.RawQuery != "" || target.ForceQuery || target.Fragment != "" || (target.Path != "" && target.Path != "/") {
		return nil, fmt.Errorf("UPSTREAM 应为协议和主机地址，例如 http://127.0.0.1:9000")
	}
	var siteHandler http.HandlerFunc
	siteHandler = func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Path
		api := name == "/api" || strings.HasPrefix(name, "/api/")
		if api && !g.opened(r) {
			// 支持独立使用 Proxy。Routes 已解密过的请求不能再次消费一次性 nonce。
			g.serveAPI(w, r, siteHandler)
			return
		}
		script := !api && scripts != nil && isJS(name)
		if !api && scripts != nil && strings.HasSuffix(strings.ToLower(name), ".map") {
			http.NotFound(w, r)
			return
		}
		// 不把非规范路径交给上游二次解释。/api/ 之外只转发站点读取请求。
		if (!site && !api) || name == "/api" || (name != "/" && path.Clean(name) != strings.TrimSuffix(name, "/")) || strings.Contains(name, "\\") || strings.Contains(strings.ToLower(r.URL.EscapedPath()), "%2f") {
			http.Error(w, "Bad Request", 400)
			return
		}
		if !api && r.Method != "GET" && r.Method != "HEAD" {
			reject(w, 405)
			return
		}
		// 第一次导航也需要读取原始 title。只在网关内部解析上游响应，验证前不把
		// 业务内容、业务 Cookie 或上游自定义响应头交给浏览器。
		document := !api && r.Method == "GET" && (r.Header.Get("Sec-Fetch-Dest") == "document" || strings.Contains(r.Header.Get("Accept"), "text/html") || name == "/")
		// 每次请求的闭包持有原请求。Rewrite 中的 Out 是副本，去掉网关专用 Cookie。
		proxy := httputil.ReverseProxy{
			Rewrite: func(p *httputil.ProxyRequest) {
				p.SetURL(target)
				p.SetXForwarded()
				stripCookies(p.Out)
				if !api {
					// 让上游返回原文。动态 HTML 不复用旧 ETag，也不注入半份页面。
					if script || document || path.Ext(name) == "" || strings.EqualFold(path.Ext(name), ".html") || strings.EqualFold(path.Ext(name), ".htm") {
						p.Out.Header.Set("Accept-Encoding", "identity")
						for _, key := range []string{"If-Modified-Since", "If-None-Match", "If-Range", "Range"} {
							p.Out.Header.Del(key)
						}
					}
				}
			},
			ModifyResponse: func(resp *http.Response) error {
				// 保留业务 Cookie，禁止上游覆盖这两个保留名称。
				values := resp.Header.Values("Set-Cookie")
				resp.Header.Del("Set-Cookie")
				for _, v := range values {
					name, _, _ := strings.Cut(v, "=")
					if name = strings.TrimSpace(name); name != serverCookie && name != pageCookie {
						resp.Header.Add("Set-Cookie", v)
					}
				}
				if api {
					// 在代理向下游写入前限制响应大小。避免 CopyResponse 半途
					// 出错后关闭连接，导致调用者收不到明确的 HTTP 状态码。
					media, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
					if media == "text/event-stream" || resp.StatusCode == 101 {
						return errors.New("加密接口不支持长连接")
					}
					data, err := readDocument(resp, maxReply)
					if err != nil {
						return err
					}
					replaceDocument(resp, data)
					return nil
				}
				media, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
				disposition, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Disposition"))
				// HEAD 没有可提取标题的正文，206 也拿不到完整页面。未配对时，
				// 不让这两种请求绕开验证直接带回上游片段、Cookie 或业务响应头。
				if media == "text/html" && disposition != "attachment" && (r.Method == "HEAD" || resp.StatusCode == http.StatusPartialContent) {
					valid, err := g.paired(r)
					if err != nil {
						return err
					}
					if !valid {
						resp.Header = make(http.Header)
						resp.Header.Set("Cache-Control", "private, no-store")
						resp.StatusCode, resp.Status = 412, "412 Precondition Failed"
						replaceDocument(resp, nil)
						return nil
					}
				}
				if disposition == "attachment" || r.Method != "GET" || resp.StatusCode != 200 {
					return nil
				}
				if script && (media == "application/javascript" || media == "text/javascript" || media == "application/ecmascript" || media == "text/ecmascript") {
					src, err := readDocument(resp, 2<<20)
					if err != nil {
						return err
					}
					code, err := scripts.transform(r.Context(), name, src)
					if err != nil {
						return err
					}
					replaceDocument(resp, []byte(code))
					// 对标明 no-store 的个性化脚本，保留上游的禁止缓存要求。
					if !strings.Contains(strings.ToLower(resp.Header.Get("Cache-Control")), "no-store") {
						resp.Header.Set("Cache-Control", "private, max-age="+strconv.Itoa(int(scripts.ttl.Seconds())))
					}
					resp.Header.Del("SourceMap")
					resp.Header.Del("X-SourceMap")
					return nil
				}
				if media != "text/html" {
					return nil
				}
				// 没有导航头的客户端同样需要有效的 O/P 才能读取 HTML。
				return g.injectResponse(r, resp, scripts)
			},
		}
		proxy.ServeHTTP(w, r)
	}
	return siteHandler, nil
}

func stripCookies(r *http.Request) {
	var kept []string
	values := r.Header.Values("Cookie")
	r.Header.Del("Cookie")
	for _, line := range values {
		for _, part := range strings.Split(line, ";") {
			name, _, _ := strings.Cut(part, "=")
			if name = strings.TrimSpace(name); name != serverCookie && name != pageCookie && name != "" {
				kept = append(kept, strings.TrimSpace(part))
			}
		}
	}
	if len(kept) > 0 {
		r.Header.Set("Cookie", strings.Join(kept, "; "))
	}
}

// injectResponse 只改写完整 HTML。保留站点 CSP、业务 Cookie 和字符集。
// 上游若忽略 identity，兼容 gzip。其他编码显式报错，避免把压缩数据当成文本。
func (g *Guard) injectResponse(r *http.Request, resp *http.Response, scripts *Assets) error {
	valid, err := g.paired(r)
	if err != nil {
		return err
	}
	o := ""
	var src []byte
	if valid {
		o = cookieValue(r, serverCookie)
		// 站内异步加载的片段不会执行页面启动脚本，不应轮换整个站点的 P。
		if r.Header.Get("Sec-Fetch-Dest") == "empty" || strings.EqualFold(r.Header.Get("X-Requested-With"), "XMLHttpRequest") {
			return nil
		}
		src, err = readDocument(resp, maxHTML)
		if err != nil {
			return err
		}
		src, err = prepareScripts(r.Context(), src, resp.Header, scripts)
		if err != nil {
			return err
		}
	} else {
		page, err := readDocument(resp, maxHTML)
		if err != nil {
			return err
		}
		src = challengeHTML(page)
		resp.StatusCode = 412
		resp.Status = "412 Precondition Failed"
		resp.Header = make(http.Header)
		resp.Header.Set("Content-Type", "text/html; charset=utf-8")
		resp.Header.Set("Content-Security-Policy", challengeCSP)
	}
	token, cookie, err := g.issue(r.Context(), o, r.TLS != nil, !valid)
	if err != nil {
		return err
	}
	html, err := g.renderPage(r, src, token, cookie.Value)
	if err != nil {
		return err
	}
	resp.Header.Add("Set-Cookie", cookie.String())
	resp.Header.Set("Cache-Control", "private, no-store")
	replaceDocument(resp, html)
	return nil
}

// 同时限制解压后的体积，避免解压缩占用过多内存。
func readDocument(resp *http.Response, limit int64) ([]byte, error) {
	var body io.Reader = resp.Body
	switch strings.ToLower(resp.Header.Get("Content-Encoding")) {
	case "", "identity":
	case "gzip":
		gz, err := gzip.NewReader(resp.Body)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		body = gz
	default:
		return nil, errors.New("不支持的响应编码，请让上游返回未压缩的内容")
	}
	src, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(src)) > limit {
		return nil, errors.New("上游文件超过改写大小限制")
	}
	return src, nil
}

// 内容变化后原来的长度、摘要、缓存校验值都已失效，不能继续返回。
func replaceDocument(resp *http.Response, content []byte) {
	resp.Body.Close()
	resp.Body = io.NopCloser(bytes.NewReader(content))
	resp.ContentLength = int64(len(content))
	resp.TransferEncoding = nil
	resp.Header.Set("Content-Length", strconv.Itoa(len(content)))
	for _, name := range []string{"Content-Encoding", "Content-MD5", "Content-Range", "Content-Digest", "Digest", "ETag", "Last-Modified", "Accept-Ranges"} {
		resp.Header.Del(name)
	}
}
