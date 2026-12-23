// 仅供代理演示的明文上游。只在本机运行，不要直接对外开放。
package main

import (
	"context"
	"flag"
	"log"

	"example.com/gin-guard/internal/echo"
	"example.com/gin-guard/internal/run"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:9000", "监听地址")
	flag.Parse()
	r := echo.Origin()
	if err := run.Serve(context.Background(), r, *addr, "", ""); err != nil {
		log.Fatal(err)
	}
}
