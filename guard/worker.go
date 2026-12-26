package guard

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"
)

// worker 持有一个 Node 子进程。启动预热结束后，只有 Assets.loop 会读写管道。
type worker struct {
	file   string
	env    []string
	cmd    *exec.Cmd
	input  *json.Encoder
	output *json.Decoder
}

func envKey(entry string) string {
	key, _, _ := strings.Cut(entry, "=")
	return key
}

func envValue(env []string, key string) string {
	prefix := key + "="
	for i := len(env) - 1; i >= 0; i-- {
		if value, ok := strings.CutPrefix(env[i], prefix); ok {
			return value
		}
	}
	return ""
}

// mergeEnv 用 overrides 替换 base 中的同名键，避免给子进程传递重复环境变量。
func mergeEnv(base, overrides []string) []string {
	if len(overrides) == 0 {
		return base
	}
	index := make(map[string]int, len(base))
	out := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		key := envKey(entry)
		if pos, ok := index[key]; ok {
			out[pos] = entry
			continue
		}
		index[key] = len(out)
		out = append(out, entry)
	}
	for _, entry := range overrides {
		key := envKey(entry)
		if pos, ok := index[key]; ok {
			out[pos] = entry
			continue
		}
		index[key] = len(out)
		out = append(out, entry)
	}
	return out
}

// scriptInput 通过一行 JSON 传给 Worker。name 仅用于区分脚本类型，
// Node 不会根据它打开文件。上游传 URL 路径（如 /app.mjs），本地传相对路径。
type scriptInput struct {
	Name    string `json:"name"`
	Source  string `json:"source,omitempty"`
	Bundle  bool   `json:"bundle,omitempty"`
	Variant string `json:"variant,omitempty"`
}

func (w *worker) start(ctx context.Context) error {
	// Node 进程继承本站配置。反射开关对该进程编译的全部业务脚本生效，
	// 不能让请求参数临时打开它，否则缓存可能把带源码的版本交给其他访问者。
	merged := mergeEnv(os.Environ(), w.env)
	switch envValue(merged, "VMP_REFLECTION") {
	case "", "off":
	case "source":
		log.Print("已开启 VMP 源码反射，业务函数和类的原始文本将随字节码下发")
	default:
		return errors.New("VMP_REFLECTION 只能是 off 或 source")
	}
	cmd := exec.CommandContext(ctx, "node", w.file)
	if len(w.env) > 0 {
		cmd.Env = merged
	}
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	w.cmd = cmd
	w.input = json.NewEncoder(in)
	w.output = json.NewDecoder(out)
	return nil
}

// stop 回收子进程。下一次调用 build 时会按需重新启动。
func (w *worker) stop() {
	if w.cmd != nil {
		_ = w.cmd.Process.Kill()
		_ = w.cmd.Wait()
		w.cmd = nil
	}
}

func (w *worker) build(ctx context.Context, name, source string) (string, error) {
	return w.run(ctx, scriptInput{Name: name, Source: source})
}

func (w *worker) buildSDK(ctx context.Context) (string, error) {
	var seed [32]byte
	rand.Read(seed[:])
	code, err := w.run(ctx, scriptInput{Name: "guard.js", Bundle: true, Variant: hex.EncodeToString(seed[:])})
	if err == nil && code == "" {
		return "", errors.New("SDK 编译结果为空")
	}
	return code, err
}

func (w *worker) run(ctx context.Context, job scriptInput) (string, error) {
	if w.cmd == nil {
		if err := w.start(ctx); err != nil {
			return "", err
		}
	}
	// 若混淆卡住，终止本次进程，让阻塞的管道读写返回错误。
	process := w.cmd.Process
	timer := time.AfterFunc(20*time.Second, func() { _ = process.Kill() })
	defer timer.Stop()
	if err := w.input.Encode(job); err != nil {
		w.stop()
		return "", err
	}
	var reply struct{ Code, Error string }
	if err := w.output.Decode(&reply); err != nil {
		w.stop()
		return "", err
	}
	if reply.Error != "" {
		return "", errors.New(reply.Error)
	}
	return reply.Code, nil
}
