package logs

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// FollowSymlinksEnv opts in to tailing a log path whose final component is a symlink.
const FollowSymlinksEnv = "HEIMDALL_LOG_FOLLOW_SYMLINKS"

// symlinkTrustedDirs hold kubelet-managed symlinks (/var/log/containers/*.log ->
// /var/log/pods/...) that must keep working without the opt-in.
var symlinkTrustedDirs = []string{"/var/log/containers", "/var/log/pods"}

// openLog opens path for tailing. A symlink as the final component is refused by the open itself
// (no check-then-open window): a writable log directory would otherwise let a local user point the
// (often root) agent at any file (/etc/shadow) and ship it to the hub. O_NONBLOCK keeps a FIFO
// from blocking the open; the caller rejects anything that is not a regular file.
func openLog(path string) (*os.File, error) {
	flags := os.O_RDONLY | syscall.O_NONBLOCK
	follow := followSymlinks() || underTrustedDir(path)
	if !follow {
		flags |= syscall.O_NOFOLLOW
	}
	f, err := os.OpenFile(path, flags, 0)
	if !follow && errors.Is(err, syscall.ELOOP) {
		return nil, fmt.Errorf("refusing to follow symlink %s (set %s=1 to allow)", path, FollowSymlinksEnv)
	}
	return f, err
}

func followSymlinks() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(FollowSymlinksEnv))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func underTrustedDir(path string) bool {
	clean := filepath.Clean(path)
	for _, dir := range symlinkTrustedDirs {
		if strings.HasPrefix(clean, dir+string(filepath.Separator)) {
			return true
		}
	}
	return false
}
