package vulns

import (
	"bytes"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// HostRuntime says what the host was doing when it was scanned, so that the hub can
// label findings by whether the software is in use.
type HostRuntime struct {
	KernelRelease string `json:"kernelRelease,omitempty"`
	// Processes holds the argv[0] and comm of each process, never arguments. Nil means unknown.
	Processes []string `json:"processes,omitempty"`
}

// Limits on the process list, which shares the upload cap with the report.
const (
	maxProcessNames     = 4000
	maxProcessBytes     = 128 << 10
	maxProcessNameBytes = 512
)

// snapshotRuntime reads proc. Processes are listed only when the scan root is this
// machine's own "/": an agent in a container cannot see the host's processes.
// It returns nil when nothing could be read.
func snapshotRuntime(root, proc string) *HostRuntime {
	var runtime HostRuntime
	if release, err := os.ReadFile(filepath.Join(proc, "sys", "kernel", "osrelease")); err == nil {
		runtime.KernelRelease = strings.TrimSpace(string(release))
	}
	if root == "/" {
		runtime.Processes = processNames(proc)
	}
	if runtime.KernelRelease == "" && runtime.Processes == nil {
		return nil
	}
	return &runtime
}

// processNames returns nil, not a cut list, when there are too many: a missing name
// would make a running binary look idle.
func processNames(proc string) []string {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	size := 0
	add := func(name string) {
		if name == "" || len(name) > maxProcessNameBytes || seen[name] {
			return
		}
		seen[name] = true
		size += len(name)
	}
	for _, entry := range entries {
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		// A process may exit while it is being read.
		dir := filepath.Join(proc, entry.Name())
		if cmdline, err := os.ReadFile(filepath.Join(dir, "cmdline")); err == nil {
			argv0, _, _ := bytes.Cut(cmdline, []byte{0})
			// A process that rewrites its title can put arguments in argv[0].
			if fields := strings.Fields(string(argv0)); len(fields) > 0 {
				add(strings.TrimSuffix(fields[0], ":"))
			}
		}
		if comm, err := os.ReadFile(filepath.Join(dir, "comm")); err == nil {
			add(strings.TrimSpace(string(comm)))
		}
	}
	if len(seen) == 0 {
		return nil
	}
	if len(seen) > maxProcessNames || size > maxProcessBytes {
		log.Printf("host posture: too many processes to report (%d), binaries will not be labelled", len(seen))
		return nil
	}
	names := make([]string, 0, len(seen))
	for name := range seen {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
