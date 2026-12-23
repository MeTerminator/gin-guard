// Package guard 提供独立反向代理使用的请求解密与响应加密逻辑。
package guard

import (
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"golang.org/x/net/http/httpguts"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	jose "github.com/go-jose/go-jose/v4"
)

const (
	maxWire          = 2 << 20        // HTTP 请求体上限为 2 MiB，避免读入无限大的数据。
	maxQuery         = 8192           // 解密后的查询串长度上限。
	window           = 60             // 客户端时间允许快或慢 60 秒。
	keyPacketVersion = 1              // URL 密钥包版本号。
	keyPacketSize    = 1 + 8 + 16 + 32 // 版本(1) + 毫秒时间戳(8) + nonce(16) + reqKey(32)。
)

// Guard 由所有请求共享。私钥只保留在 Go 服务，store 保存会话摘要和一次性编号。
type Guard struct {
	key             *rsa.PrivateKey
	store           Store
	navMode         string
	riskThreshold   int
	jsRequireCookie bool
	routes          cipher.AEAD
	assetMu         sync.Mutex
	assetNames      map[string]string
	assetUntil      time.Time
}

// New 在启动时调用一次。调用方负责在服务退出时关闭 store。
func New(key *rsa.PrivateKey, store Store) *Guard {
	if key == nil || key.N.BitLen() < 2048 || store == nil {
		panic("guard 需要至少 2048 位 RSA 私钥和 Store")
	}
	return &Guard{key: key, store: store, riskThreshold: defaultRiskThreshold, jsRequireCookie: true, routes: routeCipher(key)}
}

// SetJSRequireCookie 控制上游透传/代理的 JS 请求是否必须携带已验证的 GuardO/GuardP Cookie。
func (g *Guard) SetJSRequireCookie(enabled bool) {
	g.jsRequireCookie = enabled
}

// PublicKey 只将公钥发给浏览器，供 client.js 加密请求。
func (g *Guard) PublicKey(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(jose.JSONWebKey{Key: &g.key.PublicKey, Algorithm: string(jose.RSA_OAEP_256), Use: "enc"})
}

// payload 对应 client.js 中加密前的对象。Time 使用 Unix 毫秒，Nonce 每次随机生成。
type payload struct {
	ResponseKey string // 只用于本次响应的 32 字节随机密钥，位于请求 JWE 内。
	Method      string
	Path        string
	Query       string
	Type        string
	Body        string
	Time        int64
	Nonce       string
	Client      string           // 加密前读到的 GuardP，不能把另一组 Cookie 套在这份密文上。
	Encoding    string           // 表单文件或二进制数据使用 base64，文本保持原样。
	Env         *navigatorReport `json:"env,omitempty"` // navigator 环境检测与指纹摘要。
}

// open 原地还原请求。返回 0 表示成功，其他值是要发给客户端的 HTTP 状态码。
func (g *Guard) open(r *http.Request) int {
	// 第一步，所有受保护 API 请求都必须是 POST /api/<加密密钥包>，且不带查询串。
	if r.Method != http.MethodPost {
		return http.StatusMethodNotAllowed
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery || r.Header.Get("Content-Type") != "application/jose" || r.Header.Get("Content-Encoding") != "" {
		return http.StatusBadRequest
	}
	pathToken, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/")
	if !ok || pathToken == "" || strings.Contains(pathToken, "/") {
		return http.StatusBadRequest
	}
	encryptedKey, err := base64.RawURLEncoding.Strict().DecodeString(pathToken)
	if err != nil || len(encryptedKey) != g.key.Size() {
		return http.StatusBadRequest
	}
	keyPacket, err := rsa.DecryptOAEP(sha256.New(), rand.Reader, g.key, encryptedKey, nil)
	if err != nil || len(keyPacket) != keyPacketSize || keyPacket[0] != keyPacketVersion {
		return http.StatusBadRequest
	}
	rawTime := binary.BigEndian.Uint64(keyPacket[1:9])
	if rawTime > math.MaxInt64 {
		return http.StatusBadRequest
	}
	timeMs := int64(rawTime)
	nowMs := time.Now().UnixMilli()
	windowMs := int64(window) * 1000
	if timeMs < nowMs-windowMs || timeMs > nowMs+windowMs {
		return http.StatusBadRequest
	}
	expectedNonce := base64.RawURLEncoding.EncodeToString(keyPacket[9:25])
	reqKey := keyPacket[25:57]

	// 第二步，取出密文体并限定算法，由 JWE 库校验完整性后再解析 JSON。
	b, err := io.ReadAll(io.LimitReader(r.Body, maxWire+1))
	r.Body.Close()
	if err != nil {
		return http.StatusBadRequest
	}
	if len(b) > maxWire {
		return http.StatusRequestEntityTooLarge
	}
	token := string(b)
	if strings.ContainsAny(token, "&% \t\r\n") {
		return http.StatusBadRequest
	}
	obj, err := jose.ParseEncryptedCompact(token, []jose.KeyAlgorithm{jose.DIRECT}, []jose.ContentEncryption{jose.A256GCM})
	if err != nil || len(obj.Header.ExtraHeaders) != 1 || obj.Header.ExtraHeaders["enc"] != "A256GCM" {
		return http.StatusBadRequest
	}
	data, err := obj.Decrypt(reqKey)
	if err != nil {
		return http.StatusBadRequest
	}

	// 第三步，核对时间戳、随机编号、方法、目标路径和数据格式。
	var p payload
	if json.Unmarshal(data, &p) != nil || p.Time != timeMs || p.Nonce != expectedNonce {
		return http.StatusBadRequest
	}
	bodyless := false
	switch p.Method {
	case http.MethodGet, http.MethodHead:
		bodyless = true
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return http.StatusBadRequest
	}
	target, valid := apiTarget(p.Path)
	responseKey, err := base64.RawURLEncoding.Strict().DecodeString(p.ResponseKey)
	if !valid || err != nil || len(responseKey) != 32 || len(p.ResponseKey) != 43 {
		return http.StatusBadRequest
	}
	if len(p.Query) > maxQuery {
		return http.StatusRequestURITooLong
	}
	if _, err := url.ParseQuery(p.Query); err != nil || strings.ContainsAny(p.Query, "\x00\r\n#") {
		return http.StatusBadRequest
	}
	if bodyless {
		if p.Type != "" || p.Body != "" || p.Encoding != "" {
			return http.StatusBadRequest
		}
	} else if status := p.decodeBody(); status != 0 {
		return status
	}

	// 解密后再次检查 P 与当前浏览器 Cookie 的绑定，换一个会话不能复用密文。
	if p.Client == "" || p.Client != cookieValue(r, pageCookie) {
		return http.StatusPreconditionFailed
	}
	paired, err := g.paired(r)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	if !paired {
		return http.StatusPreconditionFailed
	}
	if status := g.checkNavigator(r, cookieValue(r, serverCookie), p.Env); status != 0 {
		return status
	}

	// 第四步，SET NX 让存储层原子完成“查重并写入”，多个实例只会有一个成功。
	// 即使客户端时钟快了 60 秒，也要覆盖完整的有效期和最后一秒。
	ttl := time.Duration(timeMs+windowMs-nowMs+1000) * time.Millisecond
	fresh, err := g.store.SetNX(r.Context(), "gin-guard:v1:nonce:"+p.Nonce, "1", ttl)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	if !fresh {
		return http.StatusConflict
	}

	// 第五步，替换上游读取的方法、地址、查询参数和请求体。
	r.Method = p.Method
	r.URL.Path, r.URL.RawPath = target.Path, target.RawPath
	r.URL.RawQuery = p.Query
	r.URL.ForceQuery = false
	r.RequestURI = r.URL.RequestURI()
	r.Header.Set("Accept-Encoding", "identity")
	r.Header.Del("Range")
	g.rememberReply(r, responseKey, p.Nonce)
	if bodyless {
		r.Body = http.NoBody
		r.ContentLength = 0
		r.TransferEncoding = nil
		r.Header.Del("Content-Length")
		r.Header.Del("Content-Type")
		r.GetBody = nil
	} else {
		r.Body = io.NopCloser(strings.NewReader(p.Body))
		r.ContentLength = int64(len(p.Body))
		r.TransferEncoding = nil
		r.Header.Set("Content-Length", strconv.Itoa(len(p.Body)))
		r.Header.Del("Content-Type")
		if p.Type != "" {
			r.Header.Set("Content-Type", p.Type)
		}
		r.GetBody = nil
	}
	return 0
}

// decodeBody 只接受合法的媒体类型，防止把载荷里的控制字符写入上游 HTTP 头。
// 浏览器已生成 multipart 的分界符，解密后还原原始字节即可，不能重新编码表单。
func (p *payload) decodeBody() int {
	var media string
	if p.Type != "" {
		if len(p.Type) > 1024 || !httpguts.ValidHeaderFieldValue(p.Type) {
			return 415
		}
		var err error
		media, _, err = mime.ParseMediaType(p.Type)
		if err != nil || !strings.Contains(media, "/") {
			return 415
		}
	}
	switch p.Encoding {
	case "base64":
		data, err := base64.StdEncoding.DecodeString(p.Body)
		if err != nil {
			return 400
		}
		p.Body = string(data)
	case "":
	default:
		return 415
	}
	switch media {
	case "application/json":
		if len(p.Body) > 0 && !json.Valid([]byte(p.Body)) {
			return 400
		}
	case "application/x-www-form-urlencoded":
		if _, err := url.ParseQuery(p.Body); err != nil {
			return 400
		}
	}
	return 0
}
