package guard

import (
	"crypto/rand"
	"encoding/base64"
	"math/bits"
	shuffle "math/rand/v2"
)

// pageProgram 与 page.js 配套。返回公开的 meta 内容及服务端期望的 P。
// P 使用密码学随机源。指令排列只用于改变外观，不作为身份验证依据。
func pageProgram(challenge bool) (string, string) {
	var answer [32]byte
	rand.Read(answer[:])
	ops := opcodes()
	push, xor, add, emit := ops[0], ops[1], ops[2], ops[3]
	code := ops
	for _, value := range answer {
		x, y := byte(shuffle.Uint32()), byte(shuffle.Uint32())
		// 栈机计算 ((value-y)^x ^ x) + y，每个运算都只保留低 8 位。
		code = append(code, push, (value-y)^x, push, x, xor, push, y, add, emit)
	}
	// v2 帧记录总层数。每次导航随机选择 5 到 10 层，最内层为栈机。
	depth := 5 + shuffle.IntN(6)
	header := []byte{2, 0, byte(depth)}
	if challenge {
		header[1] = 1
	}
	for i := 1; i < depth; i++ {
		code = wrapProgram(code)
	}
	frame := append(header, code...)
	return base64.StdEncoding.EncodeToString(frame), base64.RawURLEncoding.EncodeToString(answer[:])
}

// 每一层重新分配四个不重复的操作码。
func opcodes() []byte {
	perm := shuffle.Perm(256)
	return []byte{byte(perm[0]), byte(perm[1]), byte(perm[2]), byte(perm[3])}
}

// wrapProgram 用一层寄存器指令包裹原字节码。Go 逆序生成输入，浏览器正序执行。
// 只允许处理有限长度的字节数组，不下发或执行动态 JS 源码。
func wrapProgram(data []byte) []byte {
	ops := opcodes()
	frame := append(ops, 8)
	for range 2 {
		for _, i := range shuffle.Perm(4) {
			frame = append(frame, ops[i], byte(1+shuffle.IntN(255)))
		}
	}
	for i := len(frame) - 2; i >= 5; i -= 2 {
		op, arg := frame[i], frame[i+1]
		if op == ops[3] {
			for l, r := 0, len(data)-1; l < r; l, r = l+1, r-1 {
				data[l], data[r] = data[r], data[l]
			}
			continue
		}
		for j, b := range data {
			switch op {
			case ops[0]:
				data[j] = b ^ arg
			case ops[1]:
				data[j] = b - arg
			case ops[2]:
				data[j] = bits.RotateLeft8(b, -int(arg))
			}
		}
	}
	return append(frame, data...)
}
