package vulns

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// ScanImage runs `trivy image --format json` when the binary is available.
// Returns the raw JSON report for the hub to parse.
func ScanImage(image string, timeout time.Duration) (json.RawMessage, error) {
	image = strings.TrimSpace(image)
	if image == "" {
		return nil, fmt.Errorf("image is required")
	}
	if timeout <= 0 {
		timeout = 2 * time.Minute
	}
	return runTrivy(timeout, "image", "--quiet", "--format", "json", image)
}

// ScanRootfs runs `trivy rootfs --scanners vuln,misconfig --format json`.
// Returns the report, trimmed to fit the upload cap, for the hub to parse as host_posture,
// and what the report does not cover.
func ScanRootfs(root string, timeout time.Duration) (json.RawMessage, Coverage, error) {
	root = strings.TrimSpace(root)
	if root == "" {
		root = ResolveHostRoot()
	}
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, Coverage{}, fmt.Errorf("resolve scan root: %w", err)
	}
	skip, skipDirs := unreadable(root)
	if len(skip) > 0 {
		log.Printf("host posture: skipping %d files this user cannot read", len(skip))
	}
	report, skip, err := scanSkipping(root, skip, timeout)
	if err != nil {
		return nil, Coverage{}, err
	}
	trimmed, dropped, err := trimReport(report)
	if err != nil {
		return nil, Coverage{}, err
	}
	return trimmed, newCoverage(dropped, root, append(skip, skipDirs...)), nil
}

// maxRetries bounds the reruns for files the walk did not catch.
const maxRetries = 3

// unopened matches the file Trivy gave up on.
var unopened = regexp.MustCompile(`walk error open (.+?): permission denied`)

// scanSkipping scans root without the skip files. A file that appears after the
// walk (or that only Trivy is refused) aborts the scan, so it is added to the list
// and the scan is run again. The returned list is what the last run skipped.
func scanSkipping(root string, skip []string, timeout time.Duration) (json.RawMessage, []string, error) {
	for retry := 0; ; retry++ {
		report, err := scanOnce(root, skip, timeout)
		if err == nil {
			return report, skip, nil
		}
		m := unopened.FindStringSubmatch(err.Error())
		if m == nil || retry == maxRetries || slices.Contains(skip, m[1]) {
			return nil, nil, err
		}
		log.Printf("host posture: trivy could not open %s, scanning again without it", m[1])
		skip = append(skip, m[1])
	}
}

func scanOnce(root string, skip []string, timeout time.Duration) (json.RawMessage, error) {
	config, err := writeSkipConfig(root, skip)
	if err != nil {
		return nil, fmt.Errorf("write trivy config: %w", err)
	}
	defer os.Remove(config)
	return runTrivy(timeout,
		"rootfs", "--quiet", "--format", "json",
		"--scanners", "vuln,misconfig",
		"--config", config,
		root,
	)
}

// Coverage says what a rootfs report does not cover, so that the hub does not take
// a finding's absence to mean it is fixed. Nil lists mean that is unknown.
type Coverage struct {
	DroppedSeverities []string
	// Relative to the scan root, like the report's targets.
	UnreadablePaths []string
}

// maxPathsBytes is what the upload cap leaves for paths beside the report.
const maxPathsBytes = 768 << 10

func newCoverage(dropped []string, root string, paths []string) Coverage {
	relative := make([]string, 0, len(paths))
	for _, p := range paths {
		if rel, err := filepath.Rel(root, p); err == nil {
			relative = append(relative, filepath.ToSlash(rel))
		}
	}
	slices.Sort(relative)
	if encoded, err := json.Marshal(relative); err != nil || len(encoded) > maxPathsBytes {
		log.Printf("host posture: too many unreadable paths to report (%d), the hub will resolve nothing", len(relative))
		return Coverage{}
	}
	return Coverage{DroppedSeverities: dropped, UnreadablePaths: relative}
}

// skippedDirs, relative to the scan root, hold snap and container filesystems
// rather than the host's own, or runtime and temporary files that come and go
// while the scan runs.
var skippedDirs = []string{
	"snap", "var/lib/snapd", "var/snap", "var/lib/rancher",
	"var/lib/docker", "var/lib/containerd", "var/lib/kubelet",
	"run", "tmp", "var/tmp",
}

// unreadable lists the regular files and the directories under root that this
// process may not open. Trivy's post-analyzers (the misconfig walk among them) abort the whole
// scan on the first such file, so those are skipped rather than given to the agent.
func unreadable(root string) (files, dirs []string) {
	// The callback never returns an error: an unreadable directory is passed over
	// here as Trivy passes over it.
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrPermission) {
				dirs = append(dirs, path)
			}
			return nil
		}
		if d.IsDir() {
			// Trivy does not scan these either.
			rel, _ := filepath.Rel(root, path)
			switch rel = filepath.ToSlash(rel); {
			case rel == "proc", rel == "sys", rel == "dev", slices.Contains(skippedDirs, rel):
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		f, err := os.Open(path)
		if errors.Is(err, fs.ErrPermission) {
			files = append(files, path)
		} else if err == nil {
			_ = f.Close()
		}
		return nil
	})
	return files, dirs
}

// Trivy reads skip-files as glob patterns.
var globEscaper = strings.NewReplacer(
	`\`, `\\`, `*`, `\*`, `?`, `\?`, `[`, `\[`, `]`, `\]`, `{`, `\{`, `}`, `\}`,
)

// writeSkipConfig writes a temporary Trivy config naming skippedDirs and files to
// skip. Trivy makes an absolute pattern relative to the scan root; a relative one
// could be read against the working directory instead. A config
// file, unlike --skip-files, has no argument-length limit and keeps commas in
// file names. The caller removes it.
func writeSkipConfig(root string, files []string) (string, error) {
	patterns := make([]string, 0, len(files))
	for _, f := range files {
		patterns = append(patterns, globEscaper.Replace(f))
	}
	dirs := make([]string, 0, len(skippedDirs))
	for _, d := range skippedDirs {
		dirs = append(dirs, globEscaper.Replace(filepath.Join(root, d)))
	}
	f, err := os.CreateTemp("", "heimdall-trivy-*.yaml")
	if err != nil {
		return "", err
	}
	// JSON is valid YAML.
	err = json.NewEncoder(f).Encode(map[string]any{
		"scan": map[string]any{"skip-dirs": dirs, "skip-files": patterns},
	})
	if err = errors.Join(err, f.Close()); err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

// ResolveHostRoot picks HEIMDALL_HOST_ROOT, else /host if present, else /.
func ResolveHostRoot() string {
	if v := strings.TrimSpace(os.Getenv("HEIMDALL_HOST_ROOT")); v != "" {
		return v
	}
	if st, err := os.Stat("/host"); err == nil && st.IsDir() {
		return "/host"
	}
	return "/"
}

func runTrivy(timeout time.Duration, args ...string) (json.RawMessage, error) {
	bin := firstNonEmpty(os.Getenv("HEIMDALL_TRIVY_BIN"), "trivy")
	if _, err := exec.LookPath(bin); err != nil {
		return nil, fmt.Errorf("trivy not found on PATH (%s): %w", bin, err)
	}

	cmd := exec.Command(bin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	done := make(chan error, 1)
	go func() { done <- cmd.Run() }()

	select {
	case err := <-done:
		if err != nil {
			return nil, fmt.Errorf("trivy failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
		}
	case <-time.After(timeout):
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("trivy timed out after %s", timeout)
	}

	raw := bytes.TrimSpace(stdout.Bytes())
	if len(raw) == 0 {
		return nil, fmt.Errorf("trivy returned empty report")
	}
	if !json.Valid(raw) {
		return nil, fmt.Errorf("trivy output is not valid JSON")
	}
	return json.RawMessage(raw), nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
