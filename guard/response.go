package guard

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"

	jose "github.com/go-jose/go-jose/v4"
)

// 保护常规 Ajax 响应。流式下载和 SSE 需要单独的分帧协议，不能在收到
// 完整认证标签之前把任何明文交给网络。压缩前后分别检查大小。
const maxReply = 8 << 20

type replyKey struct{}
type replySecret struct {
	key   []byte
	nonce string
	guard *Guard
}

func (g *Guard) opened(r *http.Request) bool {
	s, ok := r.Context().Value(replyKey{}).(replySecret)
	return ok && s.guard == g
}

// 每个请求携带独立的随机响应密钥。它只存在于请求上下文和浏览器本次调用中，
// 不能把它转发给业务服务、放进响应头、记录到日志或跨请求复用。
func (g *Guard) rememberReply(r *http.Request, key []byte, nonce string) {
	*r = *r.WithContext(context.WithValue(r.Context(), replyKey{}, replySecret{key, nonce, g}))
}

// 在解密前不能信任响应密钥。错误只返回状态码，禁止把内部诊断作为明文正文发出。
func reject(w http.ResponseWriter, status int) {
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Length", "0")
	h.Del("Content-Type")
	h.Del("Content-Encoding")
	w.WriteHeader(status)
}

type replyBuffer struct {
	header   http.Header
	status   int
	data     bytes.Buffer
	overflow bool
}

func newReplyBuffer(w http.ResponseWriter) *replyBuffer {
	return &replyBuffer{header: w.Header().Clone()}
}

func (b *replyBuffer) Header() http.Header { return b.header }
func (b *replyBuffer) WriteHeader(status int) {
	if status >= 200 && b.status == 0 {
		b.status = status
	}
}
func (b *replyBuffer) Write(p []byte) (int, error) {
	b.WriteHeader(http.StatusOK)
	if b.overflow || len(p) > maxReply-b.data.Len() {
		b.overflow = true
		return 0, errors.New("API 响应超过 8 MiB")
	}
	return b.data.Write(p)
}

// 无论后端返回 JSON、文件还是错误页，收到的都是原始字节。Go 的 JSON
// 编码器自动把 []byte 转成标准 Base64。nonce 和 status 一并认证，客户端逐项核对。
func (b *replyBuffer) encrypt(secret replySecret) (string, error) {
	body := b.data.Bytes()
	switch b.header.Get("Content-Encoding") {
	case "", "identity":
	case "gzip":
		reader, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			return "", err
		}
		defer reader.Close()
		body, err = io.ReadAll(io.LimitReader(reader, maxReply+1))
		if err != nil || len(body) > maxReply {
			return "", errors.New("无法解压 API 响应")
		}
	default:
		return "", errors.New("不支持此 API 响应编码")
	}
	if body == nil {
		body = []byte{}
	}
	contentType := b.header.Get("Content-Type")
	if contentType == "" && len(body) > 0 {
		contentType = http.DetectContentType(body)
	}
	data, err := json.Marshal(struct {
		Nonce  string `json:"nonce"`
		Status int    `json:"status"`
		Type   string `json:"type"`
		Body   []byte `json:"body"`
	}{secret.nonce, b.status, contentType, body})
	if err != nil {
		return "", err
	}
	enc, err := jose.NewEncrypter(jose.A256GCM, jose.Recipient{Algorithm: jose.DIRECT, Key: secret.key}, nil)
	if err != nil {
		return "", err
	}
	obj, err := enc.Encrypt(data)
	if err != nil {
		return "", err
	}
	return obj.CompactSerialize()
}

func (b *replyBuffer) finish(w http.ResponseWriter, r *http.Request) {
	b.WriteHeader(http.StatusOK)
	secret, ok := r.Context().Value(replyKey{}).(replySecret)
	media, _, _ := mime.ParseMediaType(b.header.Get("Content-Type"))
	if !ok || b.overflow || media == "text/event-stream" {
		reject(w, http.StatusBadGateway)
		return
	}
	// 204、205、304 由 HTTP 规定没有正文，不能为它们写入 JWE。
	empty := b.status == 204 || b.status == 205 || b.status == 304
	var token string
	if !empty {
		var err error
		token, err = b.encrypt(secret)
		if err != nil {
			reject(w, http.StatusBadGateway)
			return
		}
	}
	// 保留业务 Cookie 和自定义响应头。清除基于原文的长度、校验、跳转和压缩信息。
	// 禁止客户端自动跟随业务 Location 把下一次请求发往未经处理的路径。
	h := w.Header()
	clear(h)
	for k, v := range b.header {
		h[k] = v
	}
	for _, k := range []string{"Content-Type", "Content-Encoding", "Content-Length", "Content-Disposition", "Content-Location", "Content-Range", "Content-MD5", "Content-Digest", "Digest", "ETag", "Last-Modified", "Accept-Ranges", "Location", "Refresh", "Link", "Trailer", "Transfer-Encoding"} {
		h.Del(k)
	}
	h.Set("Cache-Control", "private, no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	if !empty {
		h.Set("Content-Type", "application/jose")
		h.Set("Content-Length", strconv.Itoa(len(token)))
	}
	w.WriteHeader(b.status)
	if !empty {
		io.WriteString(w, token)
	}
}

// 同一请求最多解密和封装一次。外层先还原真实方法、路由和参数，再交给代理转发给上游。
func (g *Guard) serveAPI(w http.ResponseWriter, r *http.Request, next http.Handler) {
	if status := g.open(r); status != 0 {
		reject(w, status)
		return
	}
	b := newReplyBuffer(w)
	next.ServeHTTP(b, r)
	b.finish(w, r)
}
