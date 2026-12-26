package guard

import (
	"context"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"
)

const DefaultSDKPoolSize = 16
const MaxSDKPoolSize = 512
const MaxSDKWorkers = 8

var errSDKEmpty = errors.New("SDK 预编译池已空")

// 只有后台生产者写 ready。取出的脚本永不归还，包括存储失败和竞争失败的情况。
type sdkPool struct {
	ready   chan string
	slots   chan struct{}
	workers sync.WaitGroup
	flights sync.Map
}

func newSDKPool(size int) *sdkPool {
	p := &sdkPool{ready: make(chan string, size), slots: make(chan struct{}, size)}
	for range size {
		p.slots <- struct{}{}
	}
	return p
}

func (p *sdkPool) refill(ctx context.Context, build func(context.Context) (string, error)) {
	delay := time.Second
	for ctx.Err() == nil {
		// 先预留一个空位，所有进程的在编译数与库存总和不超过池容量。
		select {
		case <-ctx.Done():
			return
		case <-p.slots:
		}
		code, err := build(ctx)
		if ctx.Err() != nil {
			return
		}
		if err != nil || code == "" {
			log.Printf("SDK 补充失败，%s 后重试：%v", delay, err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
			delay = min(30*time.Second, delay*2)
			p.slots <- struct{}{}
			continue
		}
		delay = time.Second
		p.ready <- code
	}
}

func (p *sdkPool) take() (string, error) {
	select {
	case code := <-p.ready:
		p.slots <- struct{}{}
		return code, nil
	default:
		return "", errSDKEmpty
	}
}

type sdkFlight struct {
	done chan struct{}
	code string
	err  error
}

// 合并同一实例内的并发首取。跨实例由共享存储的 SetNX 决定最终绑定。
func (p *sdkPool) sessionCode(ctx context.Context, store Store, session string, ttl time.Duration) (string, error) {
	f := &sdkFlight{done: make(chan struct{})}
	if other, loaded := p.flights.LoadOrStore(session, f); loaded {
		current := other.(*sdkFlight)
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-current.done:
			return current.code, current.err
		}
	}
	defer p.flights.Delete(session)
	defer close(f.done)
	f.code, f.err = p.assign(ctx, store, session, ttl)
	return f.code, f.err
}

func (p *sdkPool) assign(ctx context.Context, store Store, session string, ttl time.Duration) (string, error) {
	key := "gin-guard:v4:sdk:" + session
	if code, ok, err := store.Get(ctx, key); ok || err != nil {
		return code, err
	}
	// 在分配前原子占用内容摘要，即使不同实例生成相同内容也不能交给其他会话。
	for range cap(p.ready) {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		code, err := p.take()
		if err != nil {
			return "", err
		}
		fresh, err := store.SetNX(ctx, "gin-guard:v4:sdk-used:"+digest(code), "1", max(sessionLife, ttl))
		if err != nil {
			return "", err
		}
		if !fresh {
			continue
		}
		won, err := store.SetNX(ctx, key, code, ttl)
		if err != nil {
			return "", err
		}
		if won {
			return code, nil
		}
		break
	}
	if code, ok, err := store.Get(ctx, key); ok || err != nil {
		return code, err
	}
	return "", errSDKEmpty
}

func (a *Assets) serveSessionSDK(w http.ResponseWriter, r *http.Request, store Store, session string) {
	code, err := a.pool.sessionCode(r.Context(), store, session, a.ttl)
	if err != nil {
		w.Header().Set("Retry-After", "1")
		reject(w, http.StatusServiceUnavailable)
		return
	}
	a.serveCode(w, r, code)
}
