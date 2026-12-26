package vulns

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestScanImageMissingBinary(t *testing.T) {
	t.Setenv("HEIMDALL_TRIVY_BIN", "trivy-does-not-exist-heimdall")
	_, err := ScanImage("nginx:1.21", 0)
	if err == nil {
		t.Fatal("expected error when trivy binary missing")
	}
}

func TestScanRootfsMissingBinary(t *testing.T) {
	t.Setenv("HEIMDALL_TRIVY_BIN", "trivy-does-not-exist-heimdall")
	_, err := ScanRootfs("/tmp", 0)
	if err == nil {
		t.Fatal("expected error when trivy binary missing")
	}
}

func TestScanImageWithFakeTrivy(t *testing.T) {
	dir := t.TempDir()
	reportPath := filepath.Join(dir, "report.json")
	report := []byte(`{"Results":[{"Target":"nginx:fake","Vulnerabilities":[{"VulnerabilityID":"CVE-TEST","PkgName":"x","Severity":"HIGH","Title":"t"}]}]}`)
	if err := os.WriteFile(reportPath, report, 0o644); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "trivy")
	content := "#!/bin/sh\ncat '" + reportPath + "'\n"
	if err := os.WriteFile(script, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)

	raw, err := ScanImage("nginx:fake", 0)
	if err != nil {
		t.Fatalf("ScanImage: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("json: %v", err)
	}
	results, ok := parsed["Results"].([]any)
	if !ok || len(results) != 1 {
		t.Fatalf("unexpected report: %s", string(raw))
	}
}

func TestScanRootfsWithFakeTrivy(t *testing.T) {
	dir := t.TempDir()
	reportPath := filepath.Join(dir, "report.json")
	report := []byte(`{"Results":[{"Target":"rootfs","Misconfigurations":[{"ID":"DSV-1","Severity":"HIGH","Title":"t"}]}]}`)
	if err := os.WriteFile(reportPath, report, 0o644); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "trivy")
	// Echo args to a side file so we can assert rootfs + scanners flags.
	argsPath := filepath.Join(dir, "args.txt")
	content := "#!/bin/sh\necho \"$@\" > '" + argsPath + "'\ncat '" + reportPath + "'\n"
	if err := os.WriteFile(script, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)

	root := filepath.Join(dir, "root")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	raw, err := ScanRootfs(root, 0)
	if err != nil {
		t.Fatalf("ScanRootfs: %v", err)
	}
	args, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	got := string(args)
	if !containsAll(got, "rootfs", "--scanners", "vuln,misconfig", root) {
		t.Fatalf("unexpected trivy args: %q", got)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("json: %v", err)
	}
}

// Trivy aborts the whole rootfs scan when a post-analyzer opens a file it cannot
// read, so every such file has to be named in skip-files.
func TestScanRootfsSkipsUnreadableFiles(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read every file")
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	etc := filepath.Join(root, "etc")
	if err := os.MkdirAll(etc, 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(path string, mode os.FileMode) {
		if err := os.WriteFile(path, []byte("{}"), mode); err != nil {
			t.Fatal(err)
		}
	}
	readable := filepath.Join(etc, "readable.json")
	write(readable, 0o644)
	write(filepath.Join(etc, "secret.json"), 0)
	write(filepath.Join(etc, "a[1]{b,c}*?.json"), 0)

	// The fake trivy keeps a copy of whatever --config file it was given.
	configCopy := filepath.Join(dir, "config-copy")
	script := filepath.Join(dir, "trivy")
	content := `#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = "--config" ]; then cp "$2" '` + configCopy + `'; fi
  shift
done
echo '{"Results":[]}'
`
	if err := os.WriteFile(script, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)

	if _, err := ScanRootfs(root, 0); err != nil {
		t.Fatalf("ScanRootfs: %v", err)
	}
	raw, err := os.ReadFile(configCopy)
	if err != nil {
		t.Fatalf("trivy got no config file: %v", err)
	}
	var cfg struct {
		Scan struct {
			SkipFiles []string `json:"skip-files"`
		} `json:"scan"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("config: %v", err)
	}
	want := []string{
		filepath.Join(etc, `a\[1\]\{b,c\}\*\?.json`),
		filepath.Join(etc, "secret.json"),
	}
	if !slices.Equal(cfg.Scan.SkipFiles, want) {
		t.Fatalf("skip-files = %q, want %q", cfg.Scan.SkipFiles, want)
	}
}

func TestResolveHostRoot(t *testing.T) {
	t.Setenv("HEIMDALL_HOST_ROOT", "/custom/root")
	if got := ResolveHostRoot(); got != "/custom/root" {
		t.Fatalf("got %q", got)
	}
}

func containsAll(s string, parts ...string) bool {
	for _, p := range parts {
		if !contains(s, p) {
			return false
		}
	}
	return true
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (s == sub || len(sub) == 0 ||
		indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
