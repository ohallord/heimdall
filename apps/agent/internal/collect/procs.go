package collect

import (
	"os"
	"strconv"
)

func readProcessCount(procRoot string) *int {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(e.Name()); err == nil {
			n++
		}
	}
	return &n
}
