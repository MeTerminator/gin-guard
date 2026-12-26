// Package run 集中处理启动配置、资源初始化和优雅退出。
package run

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"example.com/gin-guard/guard"
)

func privateKey(file string) (*rsa.PrivateKey, error) {
	if file == "" {
		log.Print("使用临时 RSA 私钥，仅用于本地演示")
		return rsa.GenerateKey(rand.Reader, 2048)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, errors.New("私钥应使用 PEM 格式")
	}
	var key *rsa.PrivateKey
	if block.Type == "RSA PRIVATE KEY" {
		key, err = x509.ParsePKCS1PrivateKey(block.Bytes)
	} else {
		var value any
		value, err = x509.ParsePKCS8PrivateKey(block.Bytes)
		key, _ = value.(*rsa.PrivateKey)
	}
	if err != nil {
		return nil, err
	}
	if key == nil || key.N.BitLen() < 2048 {
		return nil, errors.New("需要至少 2048 位 RSA 私钥")
	}
	return key, nil
}

func openStore(ctx context.Context, cfg Config) (guard.Store, error) {
	switch cfg.StoreType {
	case "sqlite":
		log.Printf("使用 SQLite 存储：%s（仅建议用于开发测试）", cfg.SQLitePath)
		return guard.NewSQLiteStore(ctx, cfg.SQLitePath)
	case "redis":
		log.Print("使用 Redis 存储")
		return guard.NewRedisStore(ctx, cfg.RedisURL)
	default:
		return nil, errors.New("store_type 只能是 sqlite 或 redis")
	}
}

// Start 根据配置准备共享资源并启动 HTTP/HTTPS 服务。defer 会按相反顺序释放资源。
func Start(cfg Config, routes func(*guard.Guard, *guard.Assets) (http.Handler, error)) error {
	if err := cfg.Validate(); err != nil {
		return fmt.Errorf("配置校验失败：%w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	store, err := openStore(ctx, cfg)
	if err != nil {
		return err
	}
	defer store.Close()
	key, err := privateKey(cfg.GuardKeyFile)
	if err != nil {
		return err
	}
	ttl, err := time.ParseDuration(cfg.JSTTL)
	if err != nil {
		return err
	}
	assets, err := guard.NewAssetsWithPool(ctx, nil, filepath.Join("compiler", "worker.mjs"), ttl, cfg.SDKPoolSize, cfg.SDKWorkers, cfg.WorkerEnv()...)
	if err != nil {
		return fmt.Errorf("准备 JS 失败（请确认已执行 npm ci）：%w", err)
	}
	defer assets.Close()
	handler, err := routes(guard.New(key, store), assets)
	if err != nil {
		return err
	}
	return Serve(ctx, handler, cfg.Addr, cfg.TLSCertFile, cfg.TLSKeyFile)
}

// Serve 收到退出信号后停止接收新请求，给正在处理的请求留出结束时间。
func Serve(ctx context.Context, h http.Handler, addr, cert, key string) error {
	// TLS 保护整个 HTTP 交换，包括标题、HTML、响应头和取钥请求。
	// 两份文件须同时配置，避免部署时漏填一项却静默退回明文 HTTP。
	if (cert == "") != (key == "") {
		return errors.New("tls_cert_file 和 tls_key_file 必须同时设置")
	}
	server := http.Server{Addr: addr, Handler: h, ReadTimeout: 10 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: time.Minute}
	result := make(chan error, 1)
	go func() {
		if cert != "" {
			log.Printf("https://%s", server.Addr)
			result <- server.ListenAndServeTLS(cert, key)
			return
		}
		log.Printf("http://%s", server.Addr)
		result <- server.ListenAndServe()
	}()
	select {
	case err := <-result:
		return err
	case <-ctx.Done():
		timeout, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(timeout)
	}
}
