package run

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLoadRepoConfig(t *testing.T) {
	cfg, err := LoadConfig(filepath.Join("..", "..", DefaultConfigPath))
	if err != nil {
		t.Fatalf("加载仓库默认配置失败：%v", err)
	}
	want := DefaultConfig()
	if cfg != want {
		t.Fatalf("默认配置不一致：\n得到: %+v\n期望: %+v", cfg, want)
	}
	if cfg.StoreType != "sqlite" || cfg.SQLitePath != "data/guard.db" {
		t.Fatalf("默认存储配置应为 SQLite data/guard.db：%+v", cfg)
	}
	if cfg.NavigatorCheck != "strict" || cfg.RiskThreshold != 50 {
		t.Fatalf("默认 navigator_check/risk_threshold 不一致：%+v", cfg)
	}
	if !cfg.JSRequireCookie {
		t.Fatalf("js_require_cookie 默认应为 true：%+v", cfg)
	}
	wantEnv := []string{
		"JS_OBFUSCATION=vmp",
		"VMP_DEPTH=random",
		"VMP_REFLECTION=off",
		"GUARD_CHECKS=navigator,automation,emulation,devtools,antihook,canvas,fingerprint,honeypot,behavior,anti_debug",
	}
	if !slices.Equal(cfg.WorkerEnv(), wantEnv) {
		t.Fatalf("WorkerEnv 不一致：%v", cfg.WorkerEnv())
	}
}

func TestLoadConfigOverridesAndDefaults(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yml")
	write := func(content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}

	write("# 仅注释也应使用默认配置\n")
	cfg, err := LoadConfig(path)
	if err != nil || cfg != DefaultConfig() {
		t.Fatalf("空/纯注释配置加载失败：%v, %+v", err, cfg)
	}

	write("store_type: redis\nredis_url: redis://127.0.0.1:6380/1\nproxy_js: false\njs_require_cookie: false\nvmp_depth: 5\nvmp_reflection: source\njs_obfuscation: layered\nnavigator_check: antitamper\nrisk_threshold: 80\n")
	cfg, err = LoadConfig(path)
	if err != nil {
		t.Fatalf("合法配置加载失败：%v", err)
	}
	if cfg.StoreType != "redis" || cfg.RedisURL != "redis://127.0.0.1:6380/1" || cfg.ProxyJS || cfg.JSRequireCookie || cfg.VMPDepth != "5" || cfg.VMPReflection != "source" || cfg.JSObfuscation != "layered" || cfg.NavigatorCheck != "antitamper" || cfg.RiskThreshold != 80 {
		t.Fatalf("字段覆盖不正确：%+v", cfg)
	}
	if cfg.Addr != DefaultConfig().Addr || cfg.Upstream != DefaultConfig().Upstream {
		t.Fatalf("未指定字段应保留默认值：%+v", cfg)
	}

	write("vmp_depth: \"7\"\n")
	cfg, err = LoadConfig(path)
	if err != nil || cfg.VMPDepth != "7" {
		t.Fatalf("字符串 vmp_depth 加载失败：%v, %+v", err, cfg)
	}

	write("checks:\n  cdp_port: true\n  honeypot: false\n")
	cfg, err = LoadConfig(path)
	if err != nil {
		t.Fatalf("局部修改 checks 失败：%v", err)
	}
	if !cfg.Checks.CDPPort || cfg.Checks.Honeypot || !cfg.Checks.Navigator || !cfg.Checks.Canvas {
		t.Fatalf("未列出的检测模块应保留默认值：%+v", cfg.Checks)
	}
	write("checks:\n  navigator: false\n  automation: false\n  emulation: false\n  devtools: false\n  antihook: false\n  canvas: false\n  fingerprint: false\n  honeypot: false\n  behavior: false\n  cdp_port: false\n  anti_debug: false\n")
	cfg, err = LoadConfig(path)
	if err != nil {
		t.Fatalf("全关 checks 失败：%v", err)
	}
	if got := cfg.WorkerEnv()[3]; got != "GUARD_CHECKS=none" {
		t.Fatalf("全关 checks 应输出 GUARD_CHECKS=none，得到 %q", got)
	}
}

func TestLoadConfigRejectsInvalidInput(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadConfig(filepath.Join(dir, "missing.yml")); err == nil {
		t.Fatal("缺少配置文件时应报错")
	}
	cases := []struct {
		name    string
		content string
	}{
		{"未知字段", "unknown: 1\n"},
		{"多文档", "addr: 127.0.0.1:8080\n---\naddr: 127.0.0.1:8081\n"},
		{"空 addr", "addr: \"\"\n"},
		{"空 upstream", "upstream: \"\"\n"},
		{"未知存储类型", "store_type: postgres\n"},
		{"sqlite 空路径", "store_type: sqlite\nsqlite_path: \"\"\n"},
		{"redis 空地址", "store_type: redis\nredis_url: \"\"\n"},
		{"无编译进程", "sdk_workers: 0\n"},
		{"进程过多", "sdk_workers: 9\n"},
		{"进程超过池容量", "sdk_workers: 2\nsdk_pool_size: 1\n"},
		{"空池", "sdk_pool_size: 0\n"},
		{"池过大", "sdk_pool_size: 513\n"},
		{"时长过短", "js_ttl: 500ms\n"},
		{"时长无效", "js_ttl: bad\n"},
		{"未知混淆模式", "js_obfuscation: none\n"},
		{"vmp_depth 过小", "vmp_depth: 0\n"},
		{"vmp_depth 过大", "vmp_depth: 11\n"},
		{"vmp_depth 浮点", "vmp_depth: 1.5\n"},
		{"vmp_depth 布尔", "vmp_depth: true\n"},
		{"vmp_depth 空值", "vmp_depth: null\n"},
		{"vmp_depth 无效字符串", "vmp_depth: bad\n"},
		{"未知反射模式", "vmp_reflection: all\n"},
		{"未知 navigator 模式", "navigator_check: invalid\n"},
		{"无效风险阈值", "risk_threshold: 0\n"},
		{"checks 空值", "checks: null\n"},
		{"未知检测模块", "checks:\n  unknown_module: false\n"},
		{"仅配置证书", "tls_cert_file: cert.pem\n"},
		{"仅配置私钥", "tls_key_file: key.pem\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(dir, "bad.yml")
			if err := os.WriteFile(path, []byte(tc.content), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadConfig(path); err == nil {
				t.Fatalf("应拒绝配置 %q", tc.content)
			}
		})
	}
}
