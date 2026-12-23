package guard

import (
	"context"
	"crypto/sha256"
	"errors"
	"path"
	"strings"
	"time"
)

// 上游脚本不像本地文件那样能在启动时枚举，首次看到新内容时再交给常驻 Worker。
// 使用内容摘要保证相同 URL 的不同版本不会串用。这里只保存处理后的脚本。
type scriptJob struct {
	ctx    context.Context
	name   string
	source []byte
	reply  chan scriptResult
}
type scriptResult struct {
	code string
	err  error
}
type cachedScript struct {
	code    string
	expires time.Time
}

// 即使两个脚本逐字节相同，.mjs 仍需遵守模块的严格模式和顶层作用域规则。
// 将脚本类型与内容摘要一起作为键，避免混用不同编译目标的产物。
type scriptKey struct {
	hash   [32]byte
	module bool
}
type scriptCache struct {
	items map[scriptKey]cachedScript
	size  int
}

func (a *Assets) transform(ctx context.Context, name string, source []byte) (string, error) {
	job := scriptJob{ctx: ctx, name: name, source: source, reply: make(chan scriptResult, 1)}
	// 队列有上限，避免大量不同的 JS 请求耗尽内存。
	select {
	case a.jobs <- job:
	default:
		return "", errors.New("上游脚本混淆队列已满")
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-a.done:
		return "", errors.New("混淆服务已停止")
	case result := <-job.reply:
		return result.code, result.err
	}
}

// handle 只由 Assets.loop 调用，无需并发读写 map，也不会与本地预生成任务抢占管道。
func (cache *scriptCache) handle(ctx context.Context, a *Assets, job scriptJob) {
	if job.ctx.Err() != nil {
		return
	}
	key := scriptKey{hash: sha256.Sum256(job.source), module: strings.EqualFold(path.Ext(job.name), ".mjs")}
	if entry, ok := cache.items[key]; ok {
		if time.Now().Before(entry.expires) {
			job.reply <- scriptResult{code: entry.code}
			return
		}
		delete(cache.items, key)
		cache.size -= len(entry.code)
	}
	code, err := a.worker.build(ctx, job.name, string(job.source))
	const budget = 16 << 20
	if err == nil && len(code) <= budget {
		if cache.items == nil || len(cache.items) >= 128 || cache.size+len(code) > budget {
			cache.items = make(map[scriptKey]cachedScript)
			cache.size = 0
		}
		cache.items[key] = cachedScript{code, time.Now().Add(a.ttl)}
		cache.size += len(code)
	}
	job.reply <- scriptResult{code, err}
}
