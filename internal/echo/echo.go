// Package echo 仅用于本地测试。真实业务请替换为自己的后端服务。
package echo

import (
	"embed"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
)

//go:embed static/*
var staticFS embed.FS

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func readEchoBody(r *http.Request) (any, bool) {
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	switch media {
	case "application/json":
		var body any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, false
		}
		return body, true
	case "application/x-www-form-urlencoded":
		if err := r.ParseForm(); err != nil {
			return nil, false
		}
		return r.PostForm, true
	case "multipart/form-data":
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			return nil, false
		}
		return r.MultipartForm.Value, true
	default:
		data, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, false
		}
		if media == "application/octet-stream" {
			return base64.StdEncoding.EncodeToString(data), true
		}
		return string(data), true
	}
}

// Origin 表示一个没有引用 Guard 脚本也不认识密文的普通站点。
// 代理模式和集成测试共用它，确保只在外层网关注入脚本。
func Origin() http.Handler {
	sub, err := fs.Sub(staticFS, "static")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		if info, err := os.Stat("index.html"); err == nil && !info.IsDir() {
			http.ServeFile(w, r, "index.html")
			return
		}
		http.ServeFileFS(w, r, sub, "index.html")
	})
	mux.HandleFunc("GET /assets/demo.js", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, sub, "demo.js")
	})
	mux.HandleFunc("GET /assets/demo.css", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, sub, "demo.css")
	})
	mux.HandleFunc("GET /api/echo", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, r.URL.Query())
	})
	mux.HandleFunc("POST /api/echo", func(w http.ResponseWriter, r *http.Request) {
		body, ok := readEchoBody(r)
		if !ok {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"query": r.URL.Query(),
			"body":  body,
		})
	})
	for _, method := range []string{http.MethodPut, http.MethodPatch, http.MethodDelete} {
		mux.HandleFunc(method+" /api/echo", func(w http.ResponseWriter, r *http.Request) {
			body, ok := readEchoBody(r)
			if !ok {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"method": r.Method,
				"query":  r.URL.Query(),
				"body":   body,
			})
		})
	}
	return mux
}
