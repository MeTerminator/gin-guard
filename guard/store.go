package guard

import (
	"context"
	"time"
)

// Store 抽象会话 O/P 配对和请求 nonce 去重的键值存储后端。
// 支持 Redis（多实例部署）与 SQLite（本地开发测试）。
type Store interface {
	Get(ctx context.Context, key string) (string, bool, error)
	Set(ctx context.Context, key, value string, ttl time.Duration) error
	SetNX(ctx context.Context, key, value string, ttl time.Duration) (bool, error)
	Close() error
}
