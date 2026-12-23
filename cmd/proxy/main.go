// 代理模式：网关读取 data/config.yml 并负责解密，原有后端继续接收普通 HTTP 请求。
package main

import (
	"flag"
	"log"
	"net/http"

	"example.com/gin-guard/guard"
	"example.com/gin-guard/internal/run"
)

func main() {
	configPath := flag.String("config", run.DefaultConfigPath, "配置文件路径")
	flag.Parse()
	cfg, err := run.LoadConfig(*configPath)
	if err != nil {
		log.Fatal(err)
	}
	if err := run.Start(cfg, router(cfg)); err != nil {
		log.Fatal(err)
	}
}

func router(cfg run.Config) func(*guard.Guard, *guard.Assets) (http.Handler, error) {
	return func(g *guard.Guard, assets *guard.Assets) (http.Handler, error) {
		g.SetNavigatorCheck(cfg.NavigatorCheck)
		g.SetRiskThreshold(cfg.RiskThreshold)
		g.SetJSRequireCookie(cfg.JSRequireCookie)
		// 使用 SRI 校验的站点可关闭上游 JS 改写，保留本地 SDK 混淆。
		scripts := assets
		if !cfg.ProxyJS {
			scripts = nil
		}
		site, err := g.SiteProxy(cfg.Upstream, scripts)
		if err != nil {
			return nil, err
		}
		// 公钥和 SDK 都由网关的加密地址处理，不再占用上游固定文件名。
		return g.Routes(site, assets), nil
	}
}
