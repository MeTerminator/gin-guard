package guard

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"example.com/gin-guard/internal/testredis"
	jose "github.com/go-jose/go-jose/v4"
	"github.com/redis/go-redis/v9"
)

func sealEnvelope(t *testing.T, pub *rsa.PublicKey, p payload, keyTime int64, keyNonce []byte) (string, string) {
	t.Helper()
	var reqKey [32]byte
	if _, err := rand.Read(reqKey[:]); err != nil {
		t.Fatal(err)
	}
	var packet [keyPacketSize]byte
	packet[0] = keyPacketVersion
	binary.BigEndian.PutUint64(packet[1:9], uint64(keyTime))
	copy(packet[9:25], keyNonce)
	copy(packet[25:57], reqKey[:])
	ct, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, pub, packet[:], nil)
	if err != nil {
		t.Fatal(err)
	}
	pathToken := base64.RawURLEncoding.EncodeToString(ct)
	enc, err := jose.NewEncrypter(jose.A256GCM, jose.Recipient{Algorithm: jose.DIRECT, Key: reqKey[:]}, nil)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	j, err := enc.Encrypt(data)
	if err != nil {
		t.Fatal(err)
	}
	token, err := j.CompactSerialize()
	if err != nil {
		t.Fatal(err)
	}
	return pathToken, token
}

func newTestSQLite(t *testing.T) *SQLiteStore {
	t.Helper()
	store, err := NewSQLiteStore(t.Context(), filepath.Join(t.TempDir(), "guard.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func TestSQLiteStore(t *testing.T) {
	store := newTestSQLite(t)
	ctx := t.Context()

	if _, ok, err := store.Get(ctx, "missing"); err != nil || ok {
		t.Fatalf("不存在的键应返回 ok=false，得到 ok=%v err=%v", ok, err)
	}
	if err := store.Set(ctx, "k1", "v1", time.Minute); err != nil {
		t.Fatal(err)
	}
	if got, ok, err := store.Get(ctx, "k1"); err != nil || !ok || got != "v1" {
		t.Fatalf("读取 k1 失败：got=%q ok=%v err=%v", got, ok, err)
	}
	if err := store.Set(ctx, "k1", "v2", time.Minute); err != nil {
		t.Fatal(err)
	}
	if got, ok, err := store.Get(ctx, "k1"); err != nil || !ok || got != "v2" {
		t.Fatalf("覆盖 k1 失败：got=%q ok=%v err=%v", got, ok, err)
	}

	if fresh, err := store.SetNX(ctx, "n1", "1", time.Minute); err != nil || !fresh {
		t.Fatalf("首次 SetNX 应成功：fresh=%v err=%v", fresh, err)
	}
	if fresh, err := store.SetNX(ctx, "n1", "2", time.Minute); err != nil || fresh {
		t.Fatalf("重复 SetNX 应返回 false：fresh=%v err=%v", fresh, err)
	}
	if got, ok, err := store.Get(ctx, "n1"); err != nil || !ok || got != "1" {
		t.Fatalf("重复 SetNX 不应覆盖旧值：got=%q ok=%v err=%v", got, ok, err)
	}

	if err := store.Set(ctx, "exp", "old", 30*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if _, ok, err := store.Get(ctx, "exp"); err != nil || ok {
		t.Fatalf("过期键不应返回：ok=%v err=%v", ok, err)
	}
	if fresh, err := store.SetNX(ctx, "exp", "new", time.Minute); err != nil || !fresh {
		t.Fatalf("过期键允许再次 SetNX：fresh=%v err=%v", fresh, err)
	}
	if got, ok, err := store.Get(ctx, "exp"); err != nil || !ok || got != "new" {
		t.Fatalf("SetNX 覆盖过期键失败：got=%q ok=%v err=%v", got, ok, err)
	}

	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Get(ctx, "k1"); err == nil {
		t.Fatal("关闭后 Get 应返回错误")
	}
	if _, err := store.SetNX(ctx, "n2", "1", time.Minute); err == nil {
		t.Fatal("关闭后 SetNX 应返回错误")
	}
}

func TestEnvelope(t *testing.T) {
	for _, backend := range []string{"SQLite", "Redis"} {
		t.Run(backend, func(t *testing.T) {
			key, err := rsa.GenerateKey(rand.Reader, 2048)
			if err != nil {
				t.Fatal(err)
			}
			var firstStore, secondStore Store
			var redisClient *redis.Client
			if backend == "SQLite" {
				dbPath := filepath.Join(t.TempDir(), "guard.db")
				s1, err := NewSQLiteStore(t.Context(), dbPath)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = s1.Close() })
				s2, err := NewSQLiteStore(t.Context(), dbPath)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = s2.Close() })
				firstStore, secondStore = s1, s2
			} else {
				redisClient = testredis.Start(t)
				other := redis.NewClient(redisClient.Options())
				t.Cleanup(func() { _ = other.Close() })
				firstStore, secondStore = WrapRedisClient(redisClient), WrapRedisClient(other)
			}

			g := New(key, firstStore)
			second := New(key, secondStore)

			var nonceBytes [16]byte
			if _, err := rand.Read(nonceBytes[:]); err != nil {
				t.Fatal(err)
			}
			nowMs := time.Now().UnixMilli()
			p := payload{
				ResponseKey: strings.Repeat("A", 43),
				Method:      "GET",
				Path:        "/api/a",
				Time:        nowMs,
				Nonce:       base64.RawURLEncoding.EncodeToString(nonceBytes[:]),
			}
			o := strings.Repeat("O", 43)
			p.Client = strings.Repeat("P", 43)
			if err := firstStore.Set(t.Context(), "gin-guard:v1:page:"+digest(o), testActivePage(p.Client), time.Minute); err != nil {
				t.Fatal(err)
			}
			pathToken, token := sealEnvelope(t, &key.PublicKey, p, p.Time, nonceBytes[:])
			request := func(method, pathToken, token string) *http.Request {
				r := httptest.NewRequest(method, "/api/"+pathToken, strings.NewReader(token))
				r.Header.Set("Content-Type", "application/jose")
				r.AddCookie(&http.Cookie{Name: serverCookie, Value: o})
				r.AddCookie(&http.Cookie{Name: pageCookie, Value: p.Client})
				return r
			}
			missingCookie := httptest.NewRequest("POST", "/api/"+pathToken, strings.NewReader(token))
			missingCookie.Header.Set("Content-Type", "application/jose")
			if g.open(missingCookie) != 412 {
				t.Fatal("缺少 O/P 仍被放行")
			}
			if g.open(request("GET", pathToken, token)) != 405 {
				t.Fatal("非 POST 请求仍被允许")
			}
			badPath := []byte(pathToken)
			badPath[0] = 'A'
			if pathToken[0] == 'A' {
				badPath[0] = 'B'
			}
			if g.open(request("POST", string(badPath), token)) != 400 {
				t.Fatal("篡改 URL 密钥包未拒绝")
			}

			expired := p
			expired.Time = nowMs - 90_000
			expPath, expToken := sealEnvelope(t, &key.PublicKey, expired, expired.Time, nonceBytes[:])
			if g.open(request("POST", expPath, expToken)) != 400 {
				t.Fatal("expired")
			}

			mismatchTimePath, mismatchTimeToken := sealEnvelope(t, &key.PublicKey, p, p.Time-1000, nonceBytes[:])
			if g.open(request("POST", mismatchTimePath, mismatchTimeToken)) != 400 {
				t.Fatal("mismatched time")
			}
			var otherNonce [16]byte
			otherNonce[0] = nonceBytes[0] ^ 1
			mismatchNoncePath, mismatchNonceToken := sealEnvelope(t, &key.PublicKey, p, p.Time, otherNonce[:])
			if g.open(request("POST", mismatchNoncePath, mismatchNonceToken)) != 400 {
				t.Fatal("mismatched nonce")
			}

			var wg sync.WaitGroup
			results := make(chan int, 8)
			for i := range cap(results) {
				instance := []*Guard{g, second}[i%2]
				wg.Go(func() { results <- instance.open(request("POST", pathToken, token)) })
			}
			wg.Wait()
			close(results)
			counts := map[int]int{}
			for status := range results {
				counts[status]++
			}
			if counts[0] != 1 || counts[409] != 7 {
				t.Fatal(counts)
			}

			if redisClient != nil {
				if ttl := redisClient.TTL(t.Context(), "gin-guard:v1:nonce:"+p.Nonce).Val(); ttl <= 0 || ttl > 61*time.Second {
					t.Fatal(ttl)
				}
			}
			_ = firstStore.Close()
			if g.open(request("POST", pathToken, token)) != 503 {
				t.Fatal("存储不可用时不能放行")
			}
		})
	}
}

func TestScriptRefresh(t *testing.T) {
	files := fstest.MapFS{"demo.js": {Data: []byte("console.log('hello world')")}}
	a := &Assets{root: files, worker: worker{file: filepath.Join("..", "compiler", "worker.mjs")}}
	defer a.worker.stop()
	refresh := func() {
		if err := a.refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	refresh()
	pid := a.worker.cmd.Process.Pid
	old := a.current.Load()
	refresh()
	if pid != a.worker.cmd.Process.Pid || (*old)["demo.js"] == (*a.current.Load())["demo.js"] {
		t.Fatal("没有复用 Worker 或没有更新版本")
	}
	last := a.current.Load()
	files["demo.js"].Data = []byte("function (")
	if a.refresh(t.Context()) == nil || a.current.Load() != last {
		t.Fatal("失败时应保留上一批")
	}
	files["demo.js"].Data = []byte("console.log(123)")
	a.worker.stop()
	refresh()
	if a.worker.cmd.Process.Pid == pid {
		t.Fatal("没有重启 Worker")
	}
}

func TestMergeEnv(t *testing.T) {
	base := []string{"PATH=/usr/bin", "VMP_REFLECTION=off", "JS_OBFUSCATION=layered"}
	overrides := []string{"VMP_REFLECTION=source", "VMP_DEPTH=5"}
	got := mergeEnv(base, overrides)
	want := []string{"PATH=/usr/bin", "VMP_REFLECTION=source", "JS_OBFUSCATION=layered", "VMP_DEPTH=5"}
	if !slices.Equal(got, want) {
		t.Fatalf("mergeEnv 结果不正确：%v", got)
	}
	if envValue(got, "VMP_REFLECTION") != "source" || envValue(got, "VMP_DEPTH") != "5" {
		t.Fatalf("envValue 读取不正确：%v", got)
	}
}

func TestNavigatorCheckModes(t *testing.T) {
	g := &Guard{}
	reqWithUA := func(ua string) *http.Request {
		r := httptest.NewRequest("POST", "/api/x", nil)
		if ua != "" {
			r.Header.Set("User-Agent", ua)
		}
		return r
	}
	clean := &navigatorReport{UA: "Mozilla/5.0", FP: "12345678"}
	auto := &navigatorReport{UA: "HeadlessChrome/120", FP: "12345678", Flags: []string{"webdriver_true", "headless_ua"}}
	tamper := &navigatorReport{UA: "Mozilla/5.0", FP: "12345678", Flags: []string{"webdriver_getter_non_native"}}
	cdpPort := &navigatorReport{UA: "Mozilla/5.0", FP: "12345678", Flags: []string{"cdp_debug_port"}}
	unknown := &navigatorReport{UA: "Mozilla/5.0", FP: "12345678", Flags: []string{"forged_flag"}}

	cases := []struct {
		mode string
		ua   string
		env  *navigatorReport
		want int
	}{
		{NavigatorOff, "Other", nil, 0},
		{NavigatorOff, "Other", tamper, 0},
		{NavigatorLog, "Other", nil, 0},
		{NavigatorLog, "Other", tamper, 0},
		{NavigatorLog, "HeadlessChrome/120", auto, 0},
		{NavigatorAntiTamper, "Mozilla/5.0", nil, 403},
		{NavigatorAntiTamper, "Mozilla/5.0", clean, 0},
		{NavigatorAntiTamper, "HeadlessChrome/120", auto, 0},
		{NavigatorAntiTamper, "Mozilla/5.0", cdpPort, 0},
		{NavigatorAntiTamper, "Mozilla/5.0", tamper, 403},
		{NavigatorAntiTamper, "Mozilla/5.0", unknown, 403},
		{NavigatorAntiTamper, "DifferentUA/1.0", clean, 403},
		{NavigatorStrict, "Mozilla/5.0", nil, 403},
		{NavigatorStrict, "Mozilla/5.0", clean, 0},
		{NavigatorStrict, "HeadlessChrome/120", auto, 403},
		{NavigatorStrict, "Mozilla/5.0", cdpPort, 403},
		{NavigatorStrict, "Mozilla/5.0", tamper, 403},
		{NavigatorStrict, "Mozilla/5.0", unknown, 403},
		{NavigatorStrict, "DifferentUA/1.0", clean, 403},
	}
	for _, tc := range cases {
		g.SetNavigatorCheck(tc.mode)
		if got := g.checkNavigator(reqWithUA(tc.ua), "", tc.env); got != tc.want {
			t.Errorf("mode=%s ua=%q env=%+v: 得到 %d，期望 %d", tc.mode, tc.ua, tc.env, got, tc.want)
		}
	}
}

func TestRiskScoringAndActivityRules(t *testing.T) {
	store := newTestSQLite(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	g := New(key, store)
	g.SetNavigatorCheck(NavigatorStrict)
	g.SetRiskThreshold(50)

	req := httptest.NewRequest("POST", "/api/x", nil)
	req.Header.Set("User-Agent", "Mozilla/5.0")
	owner := strings.Repeat("O", 43)

	// 单个软信号（devtools_console_api=20）低于阈值 50，放行。
	softOnly := &navigatorReport{UA: "Mozilla/5.0", FP: "aaaa1111", Flags: []string{"devtools_console_api"}}
	if got := g.checkNavigator(req, owner, softOnly); got != 0 {
		t.Fatalf("软信号未超阈值应放行，得到 %d", got)
	}
	// 叠加软信号达到阈值 50（20+15+20=55），strict 下拦截。
	multiSoft := &navigatorReport{UA: "Mozilla/5.0", FP: "aaaa1111", Flags: []string{"devtools_console_api", "devtools_stack_trap", "console_tampered"}}
	if got := g.checkNavigator(req, owner, multiSoft); got != 403 {
		t.Fatalf("软信号叠加超阈值应返回 403，得到 %d", got)
	}
	// 同会话 FP 漂移 -> fp_drifted (55 >= 50) -> 403。
	drifted := &navigatorReport{UA: "Mozilla/5.0", FP: "bbbb2222"}
	if got := g.checkNavigator(req, owner, drifted); got != 403 {
		t.Fatalf("同会话 FP 漂移应返回 403，得到 %d", got)
	}
	// 仅扩展触碰蜜罐 DOM（honeypot_dom_touched=10）低于阈值，strict 和 antitamper 均应放行。
	domTouched := &navigatorReport{UA: "Mozilla/5.0", FP: "aaaa1111", Flags: []string{"honeypot_dom_touched"}}
	if got := g.checkNavigator(req, owner, domTouched); got != 0 {
		t.Fatalf("strict 下单独 honeypot_dom_touched 应放行，得到 %d", got)
	}
	// devtools_debugger_pause (35) + devtools_stack_trap (15) = 50 -> strict 拦截，antitamper 放行。
	debugCombo := &navigatorReport{UA: "Mozilla/5.0", FP: "aaaa1111", Flags: []string{"devtools_debugger_pause", "devtools_stack_trap"}}
	if got := g.checkNavigator(req, owner, debugCombo); got != 403 {
		t.Fatalf("strict 下 devtools_debugger_pause + devtools_stack_trap 应返回 403，得到 %d", got)
	}
	// 蜜罐交互触发 -> honeypot_triggered (80) -> antitamper 也拦截，但单独 dom_touched / 软信号仍放行。
	g.SetNavigatorCheck(NavigatorAntiTamper)
	if got := g.checkNavigator(req, owner, domTouched); got != 0 {
		t.Fatalf("antitamper 下单独 honeypot_dom_touched 应放行，得到 %d", got)
	}
	if got := g.checkNavigator(req, owner, debugCombo); got != 0 {
		t.Fatalf("antitamper 下 devtools 软信号组合应放行，得到 %d", got)
	}
	honeypot := &navigatorReport{UA: "Mozilla/5.0", FP: "aaaa1111", Behavior: &behaviorReport{Honeypot: true}}
	if got := g.checkNavigator(req, owner, honeypot); got != 403 {
		t.Fatalf("蜜罐触发应返回 403，得到 %d", got)
	}

	// 验证活跃度规则（continuous_active_4h、night_owl_activity、burst_rate）。
	now := time.Date(2026, 12, 23, 2, 0, 0, 0, time.Local) // 凌晨 2 点
	rec := activityRecord{
		FirstSeen:       now.Add(-5 * time.Hour).UnixMilli(),
		LastSeen:        now.Add(-10 * time.Second).UnixMilli(),
		ContinuousStart: now.Add(-5 * time.Hour).UnixMilli(),
		WindowStart:     now.Add(-2 * time.Second).UnixMilli(),
		WindowCount:     burstLimit,
		TotalCount:      25,
		NightCount:      20,
		FP:              "samefp00",
	}
	raw, _ := json.Marshal(rec)
	if err := store.Set(t.Context(), activityKeyPrefix+digest(owner), string(raw), time.Hour); err != nil {
		t.Fatal(err)
	}
	derived := g.updateActivity(t.Context(), owner, "samefp00", now)
	for _, want := range []string{"continuous_active_4h", "burst_rate", "night_owl_activity"} {
		if !slices.Contains(derived, want) {
			t.Errorf("期望派生规则 %s，实际得到 %v", want, derived)
		}
	}
}

func testActivePage(client string) string {
	return encodePageState(pageState{Version: pageVersion, Plan: newSessionPlan(), Active: []string{digest(client)}})
}

func TestChallengeAttestation(t *testing.T) {
	store := newTestSQLite(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	g := New(key, store)
	g.SetNavigatorCheck(NavigatorStrict)

	_, cookie, err := g.issue(t.Context(), "", false, true)
	if err != nil {
		t.Fatal(err)
	}
	stateKey := "gin-guard:v1:page:" + digest(cookie.Value)
	readState := func(ttl time.Duration) pageState {
		t.Helper()
		var raw string
		var expires int64
		if err := store.db.QueryRow("SELECT v, expires_at FROM guard_kv WHERE k = ?", stateKey).Scan(&raw, &expires); err != nil {
			t.Fatal(err)
		}
		if remaining := time.Until(time.Unix(0, expires)); remaining > ttl || remaining < ttl-time.Minute {
			t.Fatalf("会话剩余时间 %v，预期约 %v", remaining, ttl)
		}
		return parsePageState(raw)
	}
	pending := readState(challengeLife)
	if !pending.Plan.valid() || pending.Pending == "" {
		t.Fatal("挑战缺少派生方案或待验证摘要")
	}
	pageKey := make([]byte, 32)
	rand.Read(pageKey)
	ticketRaw, _ := json.Marshal(pageTicket{Owner: digest(cookie.Value), Expires: time.Now().Add(time.Minute).Unix(), Key: pageKey})
	verifyPath := g.alias("example.com", "v"+string(ticketRaw))

	encryptAttest := func(client string, env *navigatorReport) []byte {
		block, _ := aes.NewCipher(pageKey)
		box, _ := cipher.NewGCM(block)
		iv := make([]byte, box.NonceSize())
		rand.Read(iv)
		plain, _ := json.Marshal(challengeAttestation{Client: client, Env: env})
		return box.Seal(iv, iv, plain, []byte(verifyPath))
	}

	// 用已知凭据替换待验证摘要，保留实际签发的方案。
	client := strings.Repeat("C", 43)
	pending.Pending = digest(client)
	if err := store.Set(t.Context(), stateKey, encodePageState(pending), challengeLife); err != nil {
		t.Fatal(err)
	}
	reqCheck := httptest.NewRequest("GET", "/", nil)
	reqCheck.AddCookie(cookie)
	reqCheck.AddCookie(&http.Cookie{Name: pageCookie, Value: client})
	if ok, err := g.paired(reqCheck); err != nil || ok {
		t.Fatalf("未经 412 环境核验的 pending 会话不得通过 paired：ok=%v err=%v", ok, err)
	}

	// 干净环境提交 -> 204 并升级为正式 GuardP。
	cleanBody := encryptAttest(client, &navigatorReport{UA: "Mozilla/5.0", FP: "clean123"})
	reqOK := httptest.NewRequest("POST", verifyPath, bytes.NewReader(cleanBody))
	reqOK.Header.Set("Content-Type", "application/octet-stream")
	reqOK.Header.Set("User-Agent", "Mozilla/5.0")
	reqOK.AddCookie(cookie)
	wOK := httptest.NewRecorder()
	g.verifyChallenge(wOK, reqOK, ticketRaw)
	if wOK.Code != http.StatusNoContent {
		t.Fatalf("合法 412 核验应返回 204，得到 %d", wOK.Code)
	}
	if ok, err := g.paired(reqCheck); err != nil || !ok {
		t.Fatalf("核验通过后应允许 paired：ok=%v err=%v", ok, err)
	}

	if active := readState(sessionLife); !bytes.Equal(active.Plan, pending.Plan) || active.Pending != "" {
		t.Fatal("挑战激活时未保留原方案或未清除待验证摘要")
	}
	if _, _, err := g.issueFor(t.Context(), cookie.Value, client, false, false); err != nil {
		t.Fatal(err)
	}
	if next := readState(sessionLife); !bytes.Equal(next.Plan, pending.Plan) || len(next.Active) != 2 {
		t.Fatal("导航时应复用方案并轮换凭据")
	}
	if _, err := store.db.Exec("UPDATE guard_kv SET expires_at = 0 WHERE k = ?", stateKey); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.Get(t.Context(), stateKey); err != nil || ok {
		t.Fatal("过期后不应再读取到方案")
	}

	// 篡改环境提交 -> 403 且会话立即失效。
	if err := store.Set(t.Context(), "gin-guard:v1:page:"+digest(cookie.Value), encodePageState(pending), time.Minute); err != nil {
		t.Fatal(err)
	}
	badBody := encryptAttest(client, &navigatorReport{UA: "Mozilla/5.0", FP: "bad123", Flags: []string{"selenium_window_prop"}})
	reqBad := httptest.NewRequest("POST", verifyPath, bytes.NewReader(badBody))
	reqBad.Header.Set("Content-Type", "application/octet-stream")
	reqBad.Header.Set("User-Agent", "Mozilla/5.0")
	reqBad.AddCookie(cookie)
	wBad := httptest.NewRecorder()
	g.verifyChallenge(wBad, reqBad, ticketRaw)
	if wBad.Code != http.StatusForbidden {
		t.Fatalf("异常 412 核验应返回 403，得到 %d", wBad.Code)
	}
	if ok, err := g.paired(reqCheck); err != nil || ok {
		t.Fatalf("被拦截后的会话应失效：ok=%v err=%v", ok, err)
	}
}

func TestPageProtocolVersion(t *testing.T) {
	plan := newSessionPlan()
	token, _ := pageProgram(true, plan)
	frame, err := base64.StdEncoding.DecodeString(token)
	if err != nil || len(frame) < 3 || frame[0] != pageVersion {
		t.Fatal("页面帧未标记当前协议版本")
	}
	for _, raw := range []string{
		digest("old"), "pending:" + digest("old"), `{"a":["old"]}`,
		encodePageState(pageState{Version: pageVersion - 1, Plan: plan, Active: []string{"old"}}),
		encodePageState(pageState{Version: pageVersion, Active: []string{"old"}}),
	} {
		if st := parsePageState(raw); st.Pending != "" || len(st.Active) != 0 {
			t.Fatal("不应接受旧协议或缺失方案的记录")
		}
	}
}
