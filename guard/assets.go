package guard

import (
	"context"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math/rand/v2"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Assets 实现了 http.Handler，用于提供并定期混淆本地静态资源。
type Assets struct {
	root      fs.FS
	bundleSDK bool
	ttl       time.Duration
	worker    worker
	jobs      chan scriptJob
	// 指针指向一整批已完成的版本，发布后不再修改这张表。
	current atomic.Pointer[map[string][2]string]
	cancel  context.CancelFunc
	done    chan struct{}
}

// NewAssets 启动时先生成第一批脚本，再启动后台任务。当 root 为 nil 时由 Worker 按配置动态构建并混淆 guard.js。
// 调用方应 defer assets.Close()。
func NewAssets(parent context.Context, root fs.FS, file string, ttl time.Duration, env ...string) (*Assets, error) {
	if ttl < time.Second {
		return nil, fmt.Errorf("JS 缓存时间至少为一秒")
	}
	ctx, cancel := context.WithCancel(parent)
	a := &Assets{root: root, bundleSDK: root == nil, ttl: ttl, worker: worker{file: file, env: slices.Clone(env)}, cancel: cancel, done: make(chan struct{}), jobs: make(chan scriptJob, 8)}
	if err := a.refresh(ctx); err != nil {
		cancel()
		a.worker.stop()
		return nil, err
	}
	go a.loop(ctx)
	return a, nil
}

// Close 会等后台任务和 Node 进程退出。
func (a *Assets) Close() { a.cancel(); <-a.done }

func (a *Assets) loop(ctx context.Context) {
	defer close(a.done)
	defer a.worker.stop()
	var cache scriptCache
	timer := time.NewTimer(a.ttl)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case job := <-a.jobs:
			cache.handle(ctx, a, job)
		case <-timer.C:
			if err := a.refresh(ctx); err != nil && ctx.Err() == nil {
				log.Printf("混淆失败，继续使用上一批脚本：%v", err)
			}
			timer.Reset(a.ttl)
		}
	}
}

func (a *Assets) refresh(ctx context.Context) error {
	next := make(map[string][2]string)
	var err error
	if a.root != nil {
		err = fs.WalkDir(a.root, ".", func(name string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.Type()&fs.ModeSymlink != 0 {
				return fmt.Errorf("静态目录不允许符号链接 %s", name)
			}
			if d.IsDir() || !isJS(name) {
				return nil
			}
			src, err := fs.ReadFile(a.root, name)
			if err != nil {
				return err
			}
			// 同一份源码独立编译两次，每个版本都有自己的随机指令表。
			// 只传文件名标识类型，脚本内容仍来自上面验证过的静态目录。
			var versions [2]string
			source := string(src)
			for i := range versions {
				versions[i], err = a.worker.build(ctx, name, source)
				if err != nil {
					return fmt.Errorf("%s: %w", name, err)
				}
			}
			next[name] = versions
			return nil
		})
	}
	if err == nil && a.bundleSDK {
		var versions [2]string
		for i := range versions {
			versions[i], err = a.worker.buildSDK(ctx)
			if err != nil {
				err = fmt.Errorf("guard.js: %w", err)
				break
			}
		}
		if err == nil {
			next["guard.js"] = versions
		}
	}
	// 全部成功才替换。请求不会读到一半新一半旧的资源表。
	if err == nil {
		a.current.Store(&next)
	}
	return err
}

func isJS(name string) bool {
	ext := strings.ToLower(path.Ext(name))
	return ext == ".js" || ext == ".mjs"
}

// ServeHTTP 是每次请求的入口。JS 命中内存即可响应，不需要等待 Node。
func (a *Assets) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		w.WriteHeader(405)
		return
	}
	name, ok := strings.CutPrefix(r.URL.Path, "/assets/")
	if !ok || !fs.ValidPath(name) || name == "." || strings.Contains(name, "\\") || strings.HasSuffix(strings.ToLower(name), ".map") {
		http.NotFound(w, r)
		return
	}
	if !isJS(name) {
		if a.root == nil {
			http.NotFound(w, r)
			return
		}
		info, err := fs.Stat(a.root, name)
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		http.ServeFileFS(w, r, a.root, name)
		return
	}
	versions, ok := (*a.current.Load())[name]
	if !ok {
		http.NotFound(w, r)
		return
	}
	code := versions[rand.IntN(len(versions))]
	w.Header().Set("Cache-Control", "private, max-age="+strconv.Itoa(int(a.ttl/time.Second)))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(code)))
	if r.Method == "GET" {
		io.WriteString(w, code)
	}
}
