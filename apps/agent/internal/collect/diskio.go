package collect

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// DiskIOSample holds cumulative I/O counters for a whole disk.
type DiskIOSample struct {
	Device     string `json:"device"`
	ReadBytes  int64  `json:"readBytes"`
	WriteBytes int64  `json:"writeBytes"`
	ReadOps    int64  `json:"readOps"`
	WriteOps   int64  `json:"writeOps"`
}

var (
	partRe     = regexp.MustCompile(`^((nvme\d+n\d+|mmcblk\d+)p\d+|(sd|vd|xvd|hd)[a-z]+\d+)$`)
	skipDiskRe = regexp.MustCompile(`^(loop|ram|zram|sr|fd)\d*`)
)

func readDiskIO(procRoot string) []DiskIOSample {
	raw, err := os.ReadFile(filepath.Join(procRoot, "diskstats"))
	if err != nil {
		return nil
	}
	var out []DiskIOSample
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) < 10 {
			continue
		}
		dev := f[2]
		if skipDiskRe.MatchString(dev) || partRe.MatchString(dev) {
			continue
		}
		rOps, e1 := strconv.ParseInt(f[3], 10, 64)
		rSec, e2 := strconv.ParseInt(f[5], 10, 64)
		wOps, e3 := strconv.ParseInt(f[7], 10, 64)
		wSec, e4 := strconv.ParseInt(f[9], 10, 64)
		if e1 != nil || e2 != nil || e3 != nil || e4 != nil || rOps < 0 || rSec < 0 || wOps < 0 || wSec < 0 {
			continue
		}
		out = append(out, DiskIOSample{Device: dev, ReadBytes: rSec * 512, WriteBytes: wSec * 512, ReadOps: rOps, WriteOps: wOps})
	}
	return out
}
