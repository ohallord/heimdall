package collect

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// NetSample holds cumulative interface counters from /proc/net/dev.
type NetSample struct {
	Iface   string `json:"iface"`
	RxBytes int64  `json:"rxBytes"`
	TxBytes int64  `json:"txBytes"`
}

func readNet(procRoot string) []NetSample {
	raw, err := os.ReadFile(filepath.Join(procRoot, "net/dev"))
	if err != nil {
		return nil
	}
	var out []NetSample
	for _, line := range strings.Split(string(raw), "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		name = strings.TrimSpace(name)
		f := strings.Fields(rest)
		if name == "" || name == "lo" || len(f) < 9 {
			continue
		}
		rx, err1 := strconv.ParseInt(f[0], 10, 64)
		tx, err2 := strconv.ParseInt(f[8], 10, 64)
		if err1 != nil || err2 != nil || rx < 0 || tx < 0 {
			continue
		}
		out = append(out, NetSample{Iface: name, RxBytes: rx, TxBytes: tx})
	}
	return out
}
