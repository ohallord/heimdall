package collect

import (
	"os"
	"path/filepath"
	"strings"
)

// TCPStats counts sockets by state.
type TCPStats struct {
	Established int `json:"established"`
	Listen      int `json:"listen"`
	TimeWait    int `json:"timeWait"`
}

func readTCP(procRoot string) *TCPStats {
	var s TCPStats
	found := false
	for _, name := range []string{"net/tcp", "net/tcp6"} {
		raw, err := os.ReadFile(filepath.Join(procRoot, name))
		if err != nil {
			continue
		}
		found = true
		for i, line := range strings.Split(string(raw), "\n") {
			f := strings.Fields(line)
			if i == 0 || len(f) < 4 {
				continue
			}
			switch f[3] {
			case "01":
				s.Established++
			case "0A":
				s.Listen++
			case "06":
				s.TimeWait++
			}
		}
	}
	if !found {
		return nil
	}
	return &s
}
