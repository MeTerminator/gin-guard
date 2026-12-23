// Package testredis 只用于测试，不连接开发者自己的 Redis。
package testredis

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// Start 用独立 Unix 套接字启动无持久化的 Redis，测试结束自动回收。
func Start(t *testing.T) *redis.Client {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "guard-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "redis.sock")
	cmd := exec.Command("redis-server", "--port", "0", "--unixsocket", socket, "--save", "", "--appendonly", "no", "--dir", dir)
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	db := redis.NewClient(&redis.Options{Network: "unix", Addr: socket, MaxRetries: -1})
	t.Cleanup(func() { db.Close() })
	for range 100 {
		if _, err := os.Stat(socket); err == nil && db.Ping(t.Context()).Err() == nil {
			return db
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatal("测试 Redis 启动失败")
	return nil
}
