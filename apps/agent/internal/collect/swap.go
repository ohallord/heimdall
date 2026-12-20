package collect

import (
	"bufio"
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func readSwap(procRoot string) (used, total *int64) {
	raw, err := os.ReadFile(filepath.Join(procRoot, "meminfo"))
	if err != nil {
		return nil, nil
	}
	vals := map[string]int64{}
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		f := strings.Fields(v)
		if len(f) == 0 {
			continue
		}
		n, err := strconv.ParseInt(f[0], 10, 64)
		if err != nil || n < 0 {
			continue
		}
		vals[strings.TrimSpace(k)] = n * 1024
	}
	t, okT := vals["SwapTotal"]
	f, okF := vals["SwapFree"]
	if !okT || !okF || f > t {
		return nil, nil
	}
	u := t - f
	return &u, &t
}
