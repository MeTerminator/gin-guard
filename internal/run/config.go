package run

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"example.com/gin-guard/guard"
	"gopkg.in/yaml.v3"
)

// DefaultConfigPath 是反向代理默认读取的配置文件路径。
const DefaultConfigPath = "data/config.yml"

// VMPDepth 允许在 YAML 中写成字符串（如 "random" 或 "5"）或整数（如 5）。
type VMPDepth string

func (d *VMPDepth) UnmarshalYAML(value *yaml.Node) error {
	if value.Kind != yaml.ScalarNode {
		return errors.New("vmp_depth 必须是 random 或 1 到 10 的整数")
	}
	switch value.Tag {
	case "!!str":
		var s string
		if err := value.Decode(&s); err != nil {
			return err
		}
		*d = VMPDepth(s)
		return nil
	case "!!int":
		var n int
		if err := value.Decode(&n); err != nil {
			return errors.New("vmp_depth 必须是 random 或 1 到 10 的整数")
		}
		*d = VMPDepth(strconv.Itoa(n))
		return nil
	default:
		return errors.New("vmp_depth 必须是 random 或 1 到 10 的整数")
	}
}

// CheckModules 控制前端 SDK 构建期按需注入的检测模块。
// 设为 false 的模块不会参与打包，也不会下发给浏览器。
type CheckModules struct {
	Navigator   bool `yaml:"navigator"`
	Automation  bool `yaml:"automation"`
	Emulation   bool `yaml:"emulation"`
	Devtools    bool `yaml:"devtools"`
	AntiHook    bool `yaml:"antihook"`
	Canvas      bool `yaml:"canvas"`
	Fingerprint bool `yaml:"fingerprint"`
	Honeypot    bool `yaml:"honeypot"`
	Behavior    bool `yaml:"behavior"`
	CDPPort     bool `yaml:"cdp_port"`
	AntiDebug   bool `yaml:"anti_debug"`
}

// DefaultCheckModules 返回默认全开的前端检测模块配置。
func DefaultCheckModules() CheckModules {
	return CheckModules{
		Navigator:   true,
		Automation:  true,
		Emulation:   true,
		Devtools:    true,
		AntiHook:    true,
		Canvas:      true,
		Fingerprint: true,
		Honeypot:    true,
		Behavior:    true,
		CDPPort:     false,
		AntiDebug:   true,
	}
}

// EnabledNames 按固定顺序返回已启用的检测模块名。
func (m CheckModules) EnabledNames() []string {
	var out []string
	if m.Navigator {
		out = append(out, "navigator")
	}
	if m.Automation {
		out = append(out, "automation")
	}
	if m.Emulation {
		out = append(out, "emulation")
	}
	if m.Devtools {
		out = append(out, "devtools")
	}
	if m.AntiHook {
		out = append(out, "antihook")
	}
	if m.Canvas {
		out = append(out, "canvas")
	}
	if m.Fingerprint {
		out = append(out, "fingerprint")
	}
	if m.Honeypot {
		out = append(out, "honeypot")
	}
	if m.Behavior {
		out = append(out, "behavior")
	}
	if m.CDPPort {
		out = append(out, "cdp_port")
	}
	if m.AntiDebug {
		out = append(out, "anti_debug")
	}
	return out
}

// Config 对应 data/config.yml 中的代理配置。
type Config struct {
	Addr           string       `yaml:"addr"`
	Upstream       string       `yaml:"upstream"`
	StoreType      string       `yaml:"store_type"`
	SQLitePath     string       `yaml:"sqlite_path"`
	RedisURL       string       `yaml:"redis_url"`
	SDKWorkers     int          `yaml:"sdk_workers"`
	SDKPoolSize    int          `yaml:"sdk_pool_size"`
	JSTTL          string       `yaml:"js_ttl"`
	ProxyJS         bool         `yaml:"proxy_js"`
	JSRequireCookie bool         `yaml:"js_require_cookie"`
	JSObfuscation  string       `yaml:"js_obfuscation"`
	VMPDepth       VMPDepth     `yaml:"vmp_depth"`
	VMPReflection  string       `yaml:"vmp_reflection"`
	NavigatorCheck string       `yaml:"navigator_check"`
	RiskThreshold  int          `yaml:"risk_threshold"`
	Checks         CheckModules `yaml:"checks"`
	GuardKeyFile   string       `yaml:"guard_key_file"`
	TLSCertFile    string       `yaml:"tls_cert_file"`
	TLSKeyFile     string       `yaml:"tls_key_file"`
}

// DefaultConfig 返回默认配置，未在 YAML 中列出的字段沿用此处的值。
func DefaultConfig() Config {
	return Config{
		Addr:           "127.0.0.1:8080",
		Upstream:       "http://127.0.0.1:9000",
		StoreType:      "sqlite",
		SQLitePath:     "data/guard.db",
		RedisURL:       "redis://127.0.0.1:6379/0",
		JSTTL:          "60s",
		SDKPoolSize:    guard.DefaultSDKPoolSize,
		SDKWorkers:     1,
		ProxyJS:         true,
		JSRequireCookie: true,
		JSObfuscation:  "vmp",
		VMPDepth:       "random",
		VMPReflection:  "off",
		NavigatorCheck: guard.NavigatorStrict,
		RiskThreshold:  50,
		Checks:         DefaultCheckModules(),
	}
}

// LoadConfig 从指定 YAML 文件读取配置，拒绝未知字段和多文档尾随内容。
func LoadConfig(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("读取配置文件 %s 失败：%w", path, err)
	}
	cfg := DefaultConfig()
	dec := yaml.NewDecoder(bytes.NewReader(data))
	dec.KnownFields(true)
	err = dec.Decode(&cfg)
	if errors.Is(err, io.EOF) {
		// 空文件或纯注释文件直接沿用默认配置。
		return cfg, cfg.Validate()
	}
	if err != nil {
		return Config{}, fmt.Errorf("解析配置文件 %s 失败：%w", path, err)
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return Config{}, fmt.Errorf("配置文件 %s 存在多余文档或内容", path)
	}
	// gopkg.in/yaml.v3 遇到 null 会跳过 UnmarshalYAML 或保留默认结构体，这里显式拒绝 vmp_depth: null 与 checks: null。
	var doc yaml.Node
	if err := yaml.Unmarshal(data, &doc); err == nil && len(doc.Content) > 0 && doc.Content[0].Kind == yaml.MappingNode {
		entries := doc.Content[0].Content
		for i := 0; i+1 < len(entries); i += 2 {
			if entries[i].Value == "vmp_depth" && entries[i+1].Tag == "!!null" {
				return Config{}, fmt.Errorf("配置校验失败：vmp_depth 必须是 random 或 1 到 10 的整数")
			}
			if entries[i].Value == "checks" && entries[i+1].Tag == "!!null" {
				return Config{}, fmt.Errorf("配置校验失败：checks 必须是键值对象")
			}
		}
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, fmt.Errorf("配置校验失败：%w", err)
	}
	return cfg, nil
}

// Validate 检查配置字段是否合法。
func (c Config) Validate() error {
	if c.Addr == "" {
		return errors.New("addr 不能为空")
	}
	if c.Upstream == "" {
		return errors.New("upstream 不能为空")
	}
	switch c.StoreType {
	case "sqlite":
		if c.SQLitePath == "" {
			return errors.New("sqlite_path 不能为空")
		}
	case "redis":
		if c.RedisURL == "" {
			return errors.New("redis_url 不能为空")
		}
	default:
		return errors.New("store_type 只能是 sqlite 或 redis")
	}
	if c.SDKPoolSize < 1 || c.SDKPoolSize > guard.MaxSDKPoolSize {
		return fmt.Errorf("sdk_pool_size 必须在 1 到 %d 之间", guard.MaxSDKPoolSize)
	}
	if c.SDKWorkers < 1 || c.SDKWorkers > guard.MaxSDKWorkers || c.SDKWorkers > c.SDKPoolSize {
		return fmt.Errorf("sdk_workers 必须在 1 到 %d 之间且不能超过 sdk_pool_size", guard.MaxSDKWorkers)
	}
	ttl, err := time.ParseDuration(c.JSTTL)
	if err != nil || ttl < time.Second {
		return errors.New("js_ttl 必须是至少 1s 的时长字符串（例如 60s）")
	}
	switch c.JSObfuscation {
	case "vmp", "standard", "strong", "layered":
	default:
		return errors.New("js_obfuscation 只能是 vmp、standard、strong 或 layered")
	}
	if c.VMPDepth != "random" {
		depth, err := strconv.Atoi(string(c.VMPDepth))
		if err != nil || depth < 1 || depth > 10 {
			return errors.New("vmp_depth 必须是 random 或 1 到 10 的整数")
		}
	}
	switch c.VMPReflection {
	case "off", "source":
	default:
		return errors.New("vmp_reflection 只能是 off 或 source")
	}
	switch c.NavigatorCheck {
	case guard.NavigatorStrict, guard.NavigatorAntiTamper, guard.NavigatorLog, guard.NavigatorOff:
	default:
		return errors.New("navigator_check 只能是 strict、antitamper、log 或 off")
	}
	if c.RiskThreshold < 1 {
		return errors.New("risk_threshold 必须是大于 0 的整数")
	}
	if (c.TLSCertFile == "") != (c.TLSKeyFile == "") {
		return errors.New("tls_cert_file 和 tls_key_file 必须同时设置")
	}
	return nil
}

// WorkerEnv 返回传给常驻 Node 混淆进程的环境变量覆盖项。
func (c Config) WorkerEnv() []string {
	names := c.Checks.EnabledNames()
	checks := "none"
	if len(names) > 0 {
		checks = strings.Join(names, ",")
	}
	return []string{
		"JS_OBFUSCATION=" + c.JSObfuscation,
		"VMP_DEPTH=" + string(c.VMPDepth),
		"VMP_REFLECTION=" + c.VMPReflection,
		"GUARD_CHECKS=" + checks,
	}
}
