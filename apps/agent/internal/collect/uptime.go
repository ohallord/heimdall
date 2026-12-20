package collect

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func readUptime(procRoot string) *float64 {
	raw, err := os.ReadFile(filepath.Join(procRoot, "uptime"))
	if err != nil {
		return nil
	}
	f := strings.Fields(string(raw))
	if len(f) == 0 {
		return nil
	}
	v, err := strconv.ParseFloat(f[0], 64)
	if err != nil || v < 0 {
		return nil
	}
	return &v
}
