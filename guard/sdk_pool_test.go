package guard

import (
	"context"
	"fmt"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"example.com/gin-guard/internal/testredis"
)

func TestSDKPoolConcurrent(t *testing.T) {
	for _, backend := range []string{"SQLite", "Redis"} {
		t.Run(backend, func(t *testing.T) {
			var store Store
			if backend == "Redis" {
				store = WrapRedisClient(testredis.Start(t))
			} else {
				store = newTestSQLite(t)
			}
			const sessions = 64
			pool := newSDKPool(sessions)
			for i := range sessions {
				<-pool.slots
				pool.ready <- fmt.Sprintf("sdk-%d", i)
			}
			var wg sync.WaitGroup
			var results [sessions][4]string
			start := make(chan struct{})
			for i := range sessions {
				for j := range 4 {
					wg.Go(func() {
						<-start
						code, err := pool.sessionCode(t.Context(), store, fmt.Sprint(i), time.Minute)
						if err != nil {
							t.Error(err)
							return
						}
						results[i][j] = code
					})
				}
			}
			close(start)
			wg.Wait()
			seen := map[string]bool{}
			for _, row := range results {
				if row[0] == "" || seen[row[0]] {
					t.Fatal("不同会话分配到相同或空脚本")
				}
				seen[row[0]] = true
				for _, code := range row {
					if code != row[0] {
						t.Fatal("同一会话重复领取")
					}
				}
			}
			if len(pool.ready) != 0 {
				t.Fatal("库存未耗尽")
			}
			a := Assets{pool: pool, ttl: time.Minute}
			w := httptest.NewRecorder()
			a.serveSessionSDK(w, httptest.NewRequest("GET", "/", nil), store, "fresh")
			if w.Code != 503 || w.Header().Get("Retry-After") != "1" || w.Body.Len() != 0 {
				t.Fatal("池空时应拒绝新分配")
			}
			// 模拟第二实例碰巧编译到相同内容，已有绑定仍可在空池时跨实例读取。
			other := newSDKPool(2)
			code, err := other.sessionCode(t.Context(), store, "0", time.Minute)
			if err != nil || code != results[0][0] {
				t.Fatal("跨实例绑定未命中", err)
			}
			<-other.slots
			<-other.slots
			other.ready <- code
			other.ready <- "unused"
			code, err = other.sessionCode(t.Context(), store, "fresh", time.Minute)
			if err != nil || code != "unused" {
				t.Fatal("重复内容未被丢弃", err)
			}
		})
	}
}

func TestSDKPoolRefill(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	pool := newSDKPool(2)
	var wg sync.WaitGroup
	wg.Go(func() {
		n := 0
		pool.refill(ctx, func(context.Context) (string, error) {
			n++
			return fmt.Sprint(n), nil
		})
	})
	for i := 1; i <= 10; i++ {
		deadline := time.Now().Add(2 * time.Second)
		for len(pool.ready) != cap(pool.ready) {
			if time.Now().After(deadline) {
				t.Fatal("池未自动补满")
			}
			time.Sleep(time.Millisecond)
		}
		code, err := pool.take()
		if err != nil || code != fmt.Sprint(i) {
			t.Fatal("版本未按顺序消费", code, err)
		}
	}
	cancel()
	wg.Wait()
}

func TestSDKPoolParallelRefill(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	pool := newSDKPool(4)
	started := make(chan int, 4)
	release := make(chan struct{})
	for i := range 4 {
		pool.workers.Go(func() {
			pool.refill(ctx, func(ctx context.Context) (string, error) {
				started <- i
				select {
				case <-release:
					return fmt.Sprint(i), nil
				case <-ctx.Done():
					return "", ctx.Err()
				}
			})
		})
	}
	for range 4 {
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatal("未并行预留所有空位")
		}
	}
	close(release)
	deadline := time.Now().Add(2 * time.Second)
	for len(pool.ready) < 4 {
		if time.Now().After(deadline) {
			t.Fatal("并行补充超时")
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	pool.workers.Wait()
	if len(started) != 0 || len(pool.slots) != 0 {
		t.Fatal("满池后仍然触发编译")
	}
}
