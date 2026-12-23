package guard

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"
)

// navigator 与环境风险检测模式。
const (
	NavigatorOff        = "off"        // 关闭检查（不校验 env，也不拦截）
	NavigatorLog        = "log"        // 仅记录命中项和风险分，不拦截请求
	NavigatorAntiTamper = "antitamper" // 仅按篡改/Hook/补环境/一致性等风险分拦截，自动化特征仅记录
	NavigatorStrict     = "strict"     // 按总风险分（篡改 + 自动化 + 软信号）拦截（默认）
)

const (
	defaultRiskThreshold = 50
	pendingPagePrefix    = "pending:"
	maxVerifyBody        = 64 << 10
	activityKeyPrefix    = "gin-guard:v1:activity:"
	burstWindow          = 10 * time.Second
	burstLimit           = 30
	continuousActiveMax  = 4 * time.Hour
	continuousBreakMax   = time.Minute
	nightOwlMinRequests  = 20
)

type behaviorReport struct {
	Trusted   int   `json:"trusted"`
	Untrusted int   `json:"untrusted"`
	Honeypot  bool  `json:"honeypot"`
	UptimeMs  int64 `json:"uptimeMs"`
}

// navigatorReport 对应浏览器端 web/checks 各模块上报的检测结果与环境摘要。
type navigatorReport struct {
	UA       string          `json:"ua"`
	PF       string          `json:"pf"`
	AppName  string          `json:"appName"`
	Lang     string          `json:"lang"`
	Langs    string          `json:"langs"`
	HC       int             `json:"hc"`
	MTP      int             `json:"mtp"`
	CE       bool            `json:"ce"`
	WDIn     bool            `json:"wdIn"`
	BatIn    bool            `json:"batIn"`
	PCnt     int             `json:"pCnt"`
	MCnt     int             `json:"mCnt"`
	PHash    string          `json:"pHash"`
	MHash    string          `json:"mHash"`
	Mob      string          `json:"mob"`
	FP       string          `json:"fp"`
	EnvFP    string          `json:"envFp"`
	WebGL    string          `json:"webgl"`
	TZ       string          `json:"tz"`
	Behavior *behaviorReport `json:"behavior,omitempty"`
	Flags    []string        `json:"flags"`
}

type signalSpec struct {
	score    int
	category string // "tamper" | "automation" | "soft"
}

var signalTable = map[string]signalSpec{
	// --- navigator 与反 Hook（tamper）---
	"webdriver_own_prop":         {70, "tamper"},
	"webdriver_value_desc":       {70, "tamper"},
	"webdriver_getter_non_native": {70, "tamper"},
	"webdriver_proto_missing":    {60, "tamper"},
	"navigator_prop_tampered":    {65, "tamper"},
	"navigator_method_tampered":  {60, "tamper"},
	"stealth_getter_signature":   {80, "tamper"},
	"navigator_writable":         {60, "tamper"},
	"appname_writable":           {55, "tamper"},
	"ua_invalid_type":            {60, "tamper"},
	"top_ua_mismatch":            {65, "tamper"},
	"iframe_window_fake":         {70, "tamper"},
	"iframe_nav_mismatch":        {70, "tamper"},
	"iframe_webdriver_mismatch":  {70, "tamper"},
	"plugins_cloneable":          {70, "tamper"},
	"mimetypes_cloneable":        {70, "tamper"},
	"worker_nav_mismatch":        {70, "tamper"},
	"http_ua_mismatch":           {70, "tamper"},

	// --- 自动化框架特征（automation：分值 65~80，strict 下直接拦截，antitamper 下仅记录）---
	"selenium_window_prop":      {80, "automation"},
	"selenium_document_prop":    {80, "automation"},
	"cdc_marker":                {80, "automation"},
	"dom_webdriver_attr":        {75, "automation"},
	"selenium_eval_event":       {80, "automation"},
	"playwright_global":         {80, "automation"},
	"playwright_listener_check": {80, "automation"},
	"cdp_eval_stack":            {75, "automation"},
	"cdp_debug_port":            {75, "automation"},
	"phantom_global":            {80, "automation"},
	"nightmare_global":          {80, "automation"},
	"testcafe_marker":           {80, "automation"},
	"katalon_global":            {80, "automation"},
	"cefsharp_global":           {70, "automation"},
	"electron_env":              {65, "automation"},
	"pywebview_global":          {70, "automation"},
	"qtp_global":                {75, "automation"},
	"badboy_global":             {75, "automation"},
	"scraper_hook_global":       {80, "automation"},

	// --- JS 补环境框架特征（tamper）---
	"jsdom_symbol":              {80, "tamper"},
	"jsdom_runscripts":          {80, "tamper"},
	"jsdom_xpath_marker":        {80, "tamper"},
	"jsdom_cssom":               {75, "tamper"},
	"emulated_event_class":      {65, "tamper"},
	"emulated_stub_fn":          {65, "tamper"},
	"rsvm_global":               {80, "tamper"},
	"sdenv_marker":              {80, "tamper"},

	// --- 非 navigator 反 Hook / Canvas / Worker 一致性 / 蜜罐（tamper）---
	"global_writable":       {60, "tamper"},
	"function_ctor_tampered": {75, "tamper"},
	"apply_tampered":        {75, "tamper"},
	"eval_tampered":         {70, "tamper"},
	"proxy_dom_hook":        {75, "tamper"},
	"canvas_api_tampered":   {65, "tamper"},
	"canvas_pixel_tampered": {60, "tamper"},
	"canvas_noise_detected": {55, "tamper"},
	"rng_constant":          {65, "tamper"},
	"worker_webgl_mismatch": {65, "tamper"},
	"worker_tz_mismatch":    {65, "tamper"},
	"honeypot_triggered":    {80, "tamper"},

	// --- 服务端运行时规则（tamper）---
	"unknown_flag": {70, "tamper"},
	"fp_drifted":   {55, "tamper"},

	// --- 自动化基础特征（automation：strict 计入拦截分，antitamper 仅日志）---
	"webdriver_true":               {50, "automation"},
	"client_info_webdriver":        {50, "automation"},
	"chrome_legacy_webdriver_prop": {45, "automation"},
	"iframe_webdriver_true":        {50, "automation"},
	"headless_ua":                  {50, "automation"},
	"qtwebengine_ua":               {45, "automation"},
	"languages_missing":            {30, "automation"},
	"cookie_disabled":              {35, "automation"},

	// --- 软信号 / 行为活跃度规则（soft：单独不拦截，叠加计分）---
	"devtools_console_api":    {20, "soft"},
	"devtools_stack_trap":     {15, "soft"},
	"devtools_debugger_pause": {35, "soft"},
	"console_tampered":        {20, "soft"},
	"software_webgl":       {15, "soft"},
	"untrusted_events":     {10, "soft"},
	"honeypot_dom_touched": {10, "soft"},
	"continuous_active_4h": {25, "soft"},
	"night_owl_activity":   {15, "soft"},
	"burst_rate":           {30, "soft"},
}

type activityRecord struct {
	FirstSeen       int64  `json:"firstSeen"`
	LastSeen        int64  `json:"lastSeen"`
	ContinuousStart int64  `json:"continuousStart"`
	WindowStart     int64  `json:"windowStart"`
	WindowCount     int    `json:"windowCount"`
	TotalCount      int    `json:"totalCount"`
	NightCount      int    `json:"nightCount"`
	FP              string `json:"fp"`
}

// SetNavigatorCheck 设置代理端的环境与反 Hook 检测模式。
func (g *Guard) SetNavigatorCheck(mode string) {
	switch mode {
	case NavigatorOff, NavigatorLog, NavigatorAntiTamper, NavigatorStrict:
		g.navMode = mode
	default:
		panic("navigator_check 只能是 strict、antitamper、log 或 off")
	}
}

// SetRiskThreshold 设置触发 403 拦截的风险分阈值（至少为 1）。
func (g *Guard) SetRiskThreshold(threshold int) {
	if threshold < 1 {
		panic("risk_threshold 必须是大于 0 的整数")
	}
	g.riskThreshold = threshold
}

func (g *Guard) threshold() int {
	if g.riskThreshold > 0 {
		return g.riskThreshold
	}
	return defaultRiskThreshold
}

func (g *Guard) challengeVerifyRequired() bool {
	return g.navMode != "" && g.navMode != NavigatorOff
}

// updateActivity 维护会话级活跃度与指纹基线，输出 fp_drifted、continuous_active_4h、night_owl_activity、burst_rate。
func (g *Guard) updateActivity(ctx context.Context, owner, fp string, now time.Time) []string {
	if owner == "" || g.store == nil {
		return nil
	}
	key := activityKeyPrefix + digest(owner)
	var rec activityRecord
	if raw, ok, err := g.store.Get(ctx, key); err == nil && ok {
		_ = json.Unmarshal([]byte(raw), &rec)
	}
	nowMs := now.UnixMilli()
	var derived []string
	if rec.FirstSeen == 0 {
		rec.FirstSeen = nowMs
		rec.ContinuousStart = nowMs
		rec.WindowStart = nowMs
		rec.FP = fp
	} else {
		if fp != "" && rec.FP != "" && fp != rec.FP {
			derived = append(derived, "fp_drifted")
		}
		if nowMs-rec.LastSeen <= continuousBreakMax.Milliseconds() {
			if nowMs-rec.ContinuousStart >= continuousActiveMax.Milliseconds() {
				derived = append(derived, "continuous_active_4h")
			}
		} else {
			rec.ContinuousStart = nowMs
		}
		if nowMs-rec.WindowStart > burstWindow.Milliseconds() {
			rec.WindowStart = nowMs
			rec.WindowCount = 0
		}
	}
	rec.LastSeen = nowMs
	rec.WindowCount++
	rec.TotalCount++
	if hour := now.Hour(); hour >= 0 && hour < 6 {
		rec.NightCount++
	}
	if rec.WindowCount > burstLimit {
		derived = append(derived, "burst_rate")
	}
	if rec.TotalCount >= nightOwlMinRequests && rec.NightCount*2 > rec.TotalCount {
		derived = append(derived, "night_owl_activity")
	}
	if fp != "" && rec.FP == "" {
		rec.FP = fp
	}
	if encoded, err := json.Marshal(rec); err == nil {
		_ = g.store.Set(ctx, key, string(encoded), sessionLife)
	}
	return derived
}

func (g *Guard) evaluateEnv(r *http.Request, owner string, env *navigatorReport, stage string) (int, int, int, []string) {
	mode := g.navMode
	if mode == "" || mode == NavigatorOff {
		return 0, 0, 0, nil
	}
	if env == nil {
		log.Printf("%s 环境检测命中 [%s]: missing_env", stage, mode)
		if mode == NavigatorLog {
			return 0, 0, 0, []string{"missing_env"}
		}
		return http.StatusForbidden, defaultRiskThreshold, defaultRiskThreshold, []string{"missing_env"}
	}
	if len(env.Flags) > 64 {
		log.Printf("%s 环境检测命中 [%s]: too_many_flags", stage, mode)
		if mode == NavigatorLog {
			return 0, 0, 0, []string{"too_many_flags"}
		}
		return http.StatusForbidden, defaultRiskThreshold, defaultRiskThreshold, []string{"too_many_flags"}
	}

	flags := slices.Clone(env.Flags)
	if env.Behavior != nil && env.Behavior.Honeypot && !slices.Contains(flags, "honeypot_triggered") {
		flags = append(flags, "honeypot_triggered")
	}
	if httpUA := r.Header.Get("User-Agent"); httpUA != "" && env.UA != httpUA {
		flags = append(flags, "http_ua_mismatch")
	}

	unknown := false
	for _, flag := range flags {
		if _, ok := signalTable[flag]; !ok {
			unknown = true
		}
	}
	if unknown {
		flags = append(flags, "unknown_flag")
	}

	// 会话活跃度与指纹漂移检查（API 阶段累计；412 挑战阶段仅初始化基线）。
	if owner != "" && g.store != nil {
		if stage == "challenge" {
			if env.FP != "" {
				key := activityKeyPrefix + digest(owner)
				nowMs := time.Now().UnixMilli()
				rec := activityRecord{FirstSeen: nowMs, LastSeen: nowMs, ContinuousStart: nowMs, WindowStart: nowMs, FP: env.FP}
				if encoded, err := json.Marshal(rec); err == nil {
					_ = g.store.Set(r.Context(), key, string(encoded), sessionLife)
				}
			}
		} else {
			flags = append(flags, g.updateActivity(r.Context(), owner, env.FP, time.Now())...)
		}
	}

	seen := make(map[string]bool, len(flags))
	dedup := make([]string, 0, len(flags))
	totalScore, tamperScore := 0, 0
	for _, flag := range flags {
		if seen[flag] {
			continue
		}
		seen[flag] = true
		dedup = append(dedup, flag)
		spec, ok := signalTable[flag]
		if !ok {
			spec = signalSpec{70, "tamper"}
		}
		totalScore += spec.score
		if spec.category == "tamper" {
			tamperScore += spec.score
		}
	}

	if len(dedup) == 0 {
		return 0, 0, 0, nil
	}

	log.Printf("navigator 检测命中 [%s] stage=%s total=%d tamper=%d: %s", mode, stage, totalScore, tamperScore, strings.Join(dedup, ", "))
	limit := g.threshold()
	switch mode {
	case NavigatorLog:
		return 0, totalScore, tamperScore, dedup
	case NavigatorStrict:
		if totalScore >= limit {
			return http.StatusForbidden, totalScore, tamperScore, dedup
		}
		return 0, totalScore, tamperScore, dedup
	case NavigatorAntiTamper:
		if unknown || tamperScore >= limit {
			return http.StatusForbidden, totalScore, tamperScore, dedup
		}
		return 0, totalScore, tamperScore, dedup
	default:
		return 0, totalScore, tamperScore, dedup
	}
}

func (g *Guard) checkNavigator(r *http.Request, owner string, env *navigatorReport) int {
	status, _, _, _ := g.evaluateEnv(r, owner, env, "api")
	return status
}

func (g *Guard) checkChallenge(r *http.Request, owner string, env *navigatorReport) int {
	status, _, _, _ := g.evaluateEnv(r, owner, env, "challenge")
	return status
}

type challengeAttestation struct {
	Client string           `json:"client"`
	Env    *navigatorReport `json:"env"`
}

// verifyChallenge 在 412 挑战阶段接收加密的环境上报，核验通过后将 pending 状态升级为有效 GuardP。
func (g *Guard) verifyChallenge(w http.ResponseWriter, r *http.Request, raw []byte) {
	if r.Method != http.MethodPost {
		reject(w, http.StatusMethodNotAllowed)
		return
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery || r.Header.Get("Content-Type") != "application/octet-stream" || r.Header.Get("Content-Encoding") != "" {
		reject(w, http.StatusBadRequest)
		return
	}
	var ticket pageTicket
	owner := cookieValue(r, serverCookie)
	if owner == "" || json.Unmarshal(raw, &ticket) != nil || ticket.Owner != digest(owner) || ticket.Expires < time.Now().Unix() || len(ticket.Key) != 32 {
		reject(w, http.StatusPreconditionFailed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxVerifyBody+1))
	r.Body.Close()
	if err != nil {
		reject(w, http.StatusBadRequest)
		return
	}
	if len(body) > maxVerifyBody {
		reject(w, http.StatusRequestEntityTooLarge)
		return
	}
	block, err := aes.NewCipher(ticket.Key)
	if err != nil {
		reject(w, http.StatusInternalServerError)
		return
	}
	box, err := cipher.NewGCM(block)
	if err != nil {
		reject(w, http.StatusInternalServerError)
		return
	}
	if len(body) < box.NonceSize()+box.Overhead() {
		reject(w, http.StatusBadRequest)
		return
	}
	plain, err := box.Open(nil, body[:box.NonceSize()], body[box.NonceSize():], []byte(r.URL.EscapedPath()))
	if err != nil {
		reject(w, http.StatusBadRequest)
		return
	}
	var att challengeAttestation
	if json.Unmarshal(plain, &att) != nil || len(att.Client) != 43 {
		reject(w, http.StatusBadRequest)
		return
	}

	pageKey := "gin-guard:v1:page:" + digest(owner)
	stored, ok, err := g.store.Get(r.Context(), pageKey)
	if err != nil {
		reject(w, http.StatusServiceUnavailable)
		return
	}
	wantDigest := digest(att.Client)
	st := parsePageState(stored)
	if !ok || (st.Pending != wantDigest && !slices.Contains(st.Active, wantDigest)) {
		reject(w, http.StatusPreconditionFailed)
		return
	}

	if status := g.checkChallenge(r, owner, att.Env); status != 0 {
		// 校验失败时使当前待验证票据立即失效，防止攻击者复用同一 O 重试。
		_ = g.store.Set(r.Context(), pageKey, "blocked", time.Second)
		reject(w, status)
		return
	}

	next := pageState{Active: touchAndAppend(st.Active, "", wantDigest)}
	if err := g.store.Set(r.Context(), pageKey, encodePageState(next), sessionLife); err != nil {
		reject(w, http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusNoContent)
}
