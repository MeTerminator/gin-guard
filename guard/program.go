package guard

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"math/bits"
	shuffle "math/rand/v2"
)

// v4 会话方案的前 7 字节是独立同步检查的排列，后 4~8 字节各编码一轮
// SHA-2 选择和三段输入的排列。它随页面加密下发，不依赖规则保密。
type sessionPlan []byte

func newSessionPlan() sessionPlan {
	var seed [32]byte
	rand.Read(seed[:])
	rng := shuffle.New(shuffle.NewChaCha8(seed))
	plan := make(sessionPlan, 7+4+rng.IntN(5))
	for i, n := range rng.Perm(7) {
		plan[i] = byte(n)
	}
	for i := 7; i < len(plan); i++ {
		plan[i] = byte(rng.IntN(18))
	}
	return plan
}

func (plan sessionPlan) valid() bool {
	if len(plan) < 11 || len(plan) > 15 {
		return false
	}
	var seen uint
	for _, n := range plan[:7] {
		seen |= 1 << n
	}
	if seen != 127 {
		return false
	}
	for _, op := range plan[7:] {
		if op >= 18 {
			return false
		}
	}
	return true
}

// 每轮拼接种子两半和上一轮完整摘要，最后才截取 32 字节。
func (plan sessionPlan) derive(seed [32]byte) string {
	orders := [6][3]int{{0, 1, 2}, {0, 2, 1}, {1, 0, 2}, {1, 2, 0}, {2, 0, 1}, {2, 1, 0}}
	fields := [3][]byte{seed[:16], seed[16:], []byte("gin-guard/GuardP/v4")}
	for _, op := range plan[7:] {
		var input []byte
		for _, i := range orders[op%6] {
			input = append(input, fields[i]...)
		}
		switch op / 6 {
		case 0:
			h := sha256.Sum256(input)
			fields[2] = h[:]
		case 1:
			h := sha512.Sum384(input)
			fields[2] = h[:]
		case 2:
			h := sha512.Sum512(input)
			fields[2] = h[:]
		}
	}
	return base64.RawURLEncoding.EncodeToString(fields[2][:32])
}

func pageProgram(challenge bool, plan sessionPlan) (string, string) {
	var seed [32]byte
	rand.Read(seed[:])
	ops := opcodes()
	push, xor, add, emit := ops[0], ops[1], ops[2], ops[3]
	code := ops
	for _, value := range seed {
		x, y := byte(shuffle.Uint32()), byte(shuffle.Uint32())
		// 栈机计算 ((value-y)^x ^ x) + y，每个运算都只保留低 8 位。
		code = append(code, push, (value-y)^x, push, x, xor, push, y, add, emit)
	}
	code = append(append([]byte{byte(len(plan))}, plan...), code...)
	// v4 帧记录总层数。每次导航随机选择 5 到 10 层，最内层为栈机。
	depth := 5 + shuffle.IntN(6)
	header := []byte{pageVersion, 0, byte(depth)}
	if challenge {
		header[1] = 1
	}
	for i := 1; i < depth; i++ {
		code = wrapProgram(code)
	}
	frame := append(header, code...)
	return base64.StdEncoding.EncodeToString(frame), plan.derive(seed)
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
