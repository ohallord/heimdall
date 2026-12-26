package vulns

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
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
	_, _, err := ScanRootfs(context.Background(), "/tmp", 0)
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
	raw, _, err := ScanRootfs(context.Background(), root, 0)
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

	if _, _, err := ScanRootfs(context.Background(), root, 0); err != nil {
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

// A file can appear, or lose its permissions, between the walk and Trivy opening
// it. The scan is run again without it.
func TestScanRootfsRetriesWithoutAFileTrivyCouldNotOpen(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	late := filepath.Join(root, "late: [1].json")
	configCopy := filepath.Join(dir, "config-copy")
	ran := filepath.Join(dir, "ran")
	script := filepath.Join(dir, "trivy")
	content := `#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = "--config" ]; then cp "$2" '` + configCopy + `'; fi
  shift
done
if [ ! -e '` + ran + `' ]; then
  touch '` + ran + `'
  echo 'FATAL ansible scan error: walk error open ` + late + `: permission denied: open ` + late + `: permission denied' >&2
  exit 1
fi
echo '{"Results":[]}'
`
	if err := os.WriteFile(script, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)

	_, coverage, err := ScanRootfs(context.Background(), root, 0)
	if err != nil {
		t.Fatalf("ScanRootfs: %v", err)
	}
	raw, err := os.ReadFile(configCopy)
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Scan struct {
			SkipFiles []string `json:"skip-files"`
		} `json:"scan"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("config: %v", err)
	}
	if want := []string{filepath.Join(root, `late: \[1\].json`)}; !slices.Equal(cfg.Scan.SkipFiles, want) {
		t.Fatalf("skip-files = %q, want %q", cfg.Scan.SkipFiles, want)
	}
	if want := []string{"late: [1].json"}; !slices.Equal(coverage.UnreadablePaths, want) {
		t.Fatalf("unreadable = %q, want %q", coverage.UnreadablePaths, want)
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

// rootfsReport runs ScanRootfs against a fake trivy that prints report.
func rootfsReport(t *testing.T, report any) ([]byte, []string) {
	t.Helper()
	dir := t.TempDir()
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	reportPath := filepath.Join(dir, "report.json")
	if err := os.WriteFile(reportPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "trivy")
	if err := os.WriteFile(script, []byte("#!/bin/sh\ncat '"+reportPath+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)
	root := filepath.Join(dir, "root")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	out, coverage, err := ScanRootfs(context.Background(), root, 0)
	if err != nil {
		t.Fatalf("ScanRootfs: %v", err)
	}
	return out, coverage.DroppedSeverities
}

func TestScanRootfsKeepsOnlyWhatTheHubReads(t *testing.T) {
	// The leading byte puts the 500-byte cut inside a two-byte rune.
	long := "a" + strings.Repeat("é", 4000)
	refs := []string{strings.Repeat("https://example.com/", 100)}
	var vulns []map[string]any
	for i := range 2000 {
		vulns = append(vulns, map[string]any{
			"VulnerabilityID": fmt.Sprintf("CVE-%d", i), "PkgName": "pkg", "InstalledVersion": "1",
			"FixedVersion": "", "Severity": "HIGH", "Title": long, "Description": long,
			"PrimaryURL": "https://example.com/cve", "References": refs,
		})
	}
	out, _ := rootfsReport(t, map[string]any{
		"SchemaVersion": 2,
		"Results": []map[string]any{
			{"Target": "clean", "Type": "debian"},
			{"Target": "os", "Type": "debian", "Vulnerabilities": vulns},
			{"Target": "conf", "Misconfigurations": []map[string]any{{
				"ID": "DS-1", "AVDID": "AVD-1", "CheckID": "C-1", "Title": long, "Message": long,
				"Description": long, "Severity": "CRITICAL", "PrimaryURL": "https://example.com/m",
				"Resolution": long, "CauseMetadata": map[string]any{"Code": refs},
			}}},
		},
	})

	if len(out) > 9<<20 {
		t.Fatalf("report is %d bytes, over the 9 MiB budget", len(out))
	}
	for _, unwanted := range []string{"SchemaVersion", "References", "CauseMetadata", "FixedVersion", `"clean"`} {
		if strings.Contains(string(out), unwanted) {
			t.Errorf("report still has %s", unwanted)
		}
	}
	var got struct {
		Results []struct {
			Target, Type                       string
			Vulnerabilities, Misconfigurations []map[string]string
		}
	}
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("json: %v", err)
	}
	if len(got.Results) != 2 || len(got.Results[0].Vulnerabilities) != 2000 || len(got.Results[1].Misconfigurations) != 1 {
		t.Fatalf("findings were lost")
	}
	if got.Results[0].Target != "os" || got.Results[0].Type != "debian" {
		t.Errorf("target/type = %q/%q", got.Results[0].Target, got.Results[0].Type)
	}
	m := got.Results[1].Misconfigurations[0]
	for _, k := range []string{"ID", "AVDID", "CheckID", "Severity", "PrimaryURL"} {
		if m[k] == "" {
			t.Errorf("misconfiguration lost %s", k)
		}
	}
	want := "a" + strings.Repeat("é", 249)
	for _, k := range []string{"Title", "Message", "Description", "Resolution"} {
		if m[k] != want {
			t.Errorf("%s is %d bytes, want %d", k, len(m[k]), len(want))
		}
	}
}

func TestScanRootfsDropsLowestSeveritiesOverBudget(t *testing.T) {
	long := strings.Repeat("x", 500)
	findings := func(counts map[string]int) map[string]any {
		var list []map[string]any
		for severity, n := range counts {
			for i := range n {
				list = append(list, map[string]any{
					"VulnerabilityID": fmt.Sprintf("CVE-%s-%d", severity, i),
					"Severity":        severity, "Title": long, "Description": long,
				})
			}
		}
		return map[string]any{"Results": []map[string]any{{"Target": "os", "Vulnerabilities": list}}}
	}
	// Each finding is about 600 bytes without its description.
	for _, tc := range []struct {
		name   string
		in     map[string]int
		want   map[string]int
		logged string
		// The severities the hub is told were dropped.
		dropped []string
	}{
		{"descriptions only", map[string]int{"LOW": 10000}, map[string]int{"LOW": 10000}, "", []string{}},
		{"low and unknown", map[string]int{"CRITICAL": 10, "MEDIUM": 10, "LOW": 9000, "UNKNOWN": 9000},
			map[string]int{"CRITICAL": 10, "MEDIUM": 10}, "dropped 18000 findings (LOW 9000, UNKNOWN 9000)", []string{"LOW", "UNKNOWN"}},
		{"medium", map[string]int{"HIGH": 10, "MEDIUM": 18000, "LOW": 5},
			map[string]int{"HIGH": 10}, "dropped 18005 findings (MEDIUM 18000, LOW 5)",
			[]string{"LOW", "UNKNOWN", "MEDIUM"}},
		{"never high", map[string]int{"CRITICAL": 9000, "HIGH": 9000},
			map[string]int{"CRITICAL": 9000, "HIGH": 9000}, "", []string{"LOW", "UNKNOWN", "MEDIUM"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			log.SetOutput(&logs)
			defer log.SetOutput(os.Stderr)

			out, dropped := rootfsReport(t, findings(tc.in))
			if dropped == nil || !slices.Equal(dropped, tc.dropped) {
				t.Errorf("dropped = %#v, want %#v", dropped, tc.dropped)
			}
			var got struct {
				Results []struct {
					Vulnerabilities []struct{ Severity, Description string }
				}
			}
			if err := json.Unmarshal(out, &got); err != nil {
				t.Fatalf("json: %v", err)
			}
			counts := map[string]int{}
			for _, r := range got.Results {
				for _, v := range r.Vulnerabilities {
					counts[v.Severity]++
					if v.Description != "" {
						t.Fatal("description kept in an over-budget report")
					}
				}
			}
			if !maps.Equal(counts, tc.want) {
				t.Errorf("kept %v, want %v", counts, tc.want)
			}
			if tc.logged == "" {
				if strings.Contains(logs.String(), "dropped") {
					t.Errorf("unexpected drop log: %s", logs.String())
				}
			} else if !strings.Contains(logs.String(), tc.logged) {
				t.Errorf("log = %q, want %q", logs.String(), tc.logged)
			}
		})
	}
}

// Snap and container runtime directories hold other images' filesystems: they are
// not the host's packages and they multiply the findings.
func TestScanRootfsSkipsSnapAndContainerRuntimeDirs(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	skipped := []string{
		"snap", "var/lib/snapd", "var/snap", "var/lib/rancher",
		"var/lib/docker", "var/lib/containerd", "var/lib/kubelet",
		"run", "tmp", "var/tmp",
	}
	for _, rel := range skipped {
		sub := filepath.Join(root, rel)
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sub, "secret.json"), []byte("{}"), 0); err != nil {
			t.Fatal(err)
		}
	}
	if files, dirs := unreadable(context.Background(), root); len(files)+len(dirs) != 0 {
		t.Errorf("walk entered skipped directories: %q %q", files, dirs)
	}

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
	if _, _, err := ScanRootfs(context.Background(), root, 0); err != nil {
		t.Fatalf("ScanRootfs: %v", err)
	}
	raw, err := os.ReadFile(configCopy)
	if err != nil {
		t.Fatalf("trivy got no config file: %v", err)
	}
	var cfg struct {
		Scan struct {
			SkipDirs []string `json:"skip-dirs"`
		} `json:"scan"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("config: %v", err)
	}
	var want []string
	for _, rel := range skipped {
		want = append(want, filepath.Join(root, rel))
	}
	if !slices.Equal(cfg.Scan.SkipDirs, want) {
		t.Fatalf("skip-dirs = %q, want %q", cfg.Scan.SkipDirs, want)
	}
}

// The hub keeps findings under a path the scan could not read, so it is told which.
func TestScanRootfsReportsUnreadablePaths(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read every file")
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	private := filepath.Join(root, "srv", "private")
	if err := os.MkdirAll(private, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "secret.json"), []byte("{}"), 0); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(private, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(private, 0o755) })
	script := filepath.Join(dir, "trivy")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho '{\"Results\":[]}'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)

	_, coverage, err := ScanRootfs(context.Background(), root, 0)
	if err != nil {
		t.Fatalf("ScanRootfs: %v", err)
	}
	if want := []string{"secret.json", "srv/private"}; !slices.Equal(coverage.UnreadablePaths, want) {
		t.Errorf("unreadable = %q, want %q", coverage.UnreadablePaths, want)
	}
	if coverage.DroppedSeverities == nil {
		t.Error("a complete scan must say it dropped nothing")
	}
}

// A list too long to upload leaves the hub unable to tell what was scanned.
func TestCoverageTooLongToSendClaimsNothing(t *testing.T) {
	got := newCoverage([]string{}, "/r", []string{"/r/" + strings.Repeat("x", maxPathsBytes)})
	if got.DroppedSeverities != nil || got.UnreadablePaths != nil {
		t.Errorf("coverage = %d dropped, %d paths, want none", len(got.DroppedSeverities), len(got.UnreadablePaths))
	}
}

// The agent is shutting down: Trivy is killed and not run again, even though its
// last words would otherwise earn a retry.
func TestScanRootfsStopsWhenCancelled(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	runs := filepath.Join(dir, "runs")
	script := filepath.Join(dir, "trivy")
	content := "#!/bin/sh\necho run >> '" + runs + "'\necho 'walk error open " + root + "/late: permission denied' >&2\nexec sleep 60\n"
	if err := os.WriteFile(script, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HEIMDALL_TRIVY_BIN", script)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(runs); err == nil {
				cancel()
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()

	start := time.Now()
	_, _, err := ScanRootfs(ctx, root, 0)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if took := time.Since(start); took > 30*time.Second {
		t.Errorf("took %s", took)
	}
	raw, err := os.ReadFile(runs)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(raw), "run"); got != 1 {
		t.Errorf("trivy ran %d times", got)
	}
}
