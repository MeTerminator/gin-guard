package guard

import (
	"context"
	"net/http"
)

// prepareScripts 在反向代理注入页面前先完成整页脚本编译，再签发新的 GuardP，
// 这样某个脚本出错时，已经打开的页面仍能使用原来的凭据。
func prepareScripts(ctx context.Context, src []byte, header http.Header, scripts *Assets) ([]byte, error) {
	if scripts == nil {
		return src, nil
	}
	// 哈希绑定的是未经改写的脚本内容，网关不会删除 CSP 或增加 unsafe-inline。
	for _, policy := range header.Values("Content-Security-Policy") {
		if hasScriptHash(policy) {
			return src, nil
		}
	}
	return compileInline(src, func(name string, source []byte) (string, error) {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		return scripts.transform(ctx, name, source)
	})
}
