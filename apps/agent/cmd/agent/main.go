package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/heimdall-ops/heimdall/apps/agent/internal/collect"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/config"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/containers"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/handshake"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/k8s"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/logs"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/state"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/vulns"
)

var k8sUnavailableOnce sync.Once

// containerWarn keeps a missing/unreadable container socket from logging every interval.
var containerWarn containers.SkipWarner

// version is overridden at build time: -ldflags "-X main.version=<ver>" (scripts/build-dist.sh).
var version = "0.7.0-phase7"

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	switch os.Args[1] {
	case "register":
		runRegister(os.Args[2:])
	case "run":
		runLoop(os.Args[2:])
	case "collect":
		runCollectOnce(os.Args[2:])
	case "scan-image":
		runScanImage(os.Args[2:])
	case "scan-host":
		runScanHost(os.Args[2:])
	case "watch-logs":
		runWatchLogs(os.Args[2:])
	case "version":
		fmt.Println(version)
	case "help", "-h", "--help":
		printUsage()
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", os.Args[1])
		printUsage()
		os.Exit(2)
	}
}

func loadConfig(args []string) config.Config {
	fs := flag.NewFlagSet("agent", flag.ExitOnError)
	hubURL := fs.String("hub", "", "Heimdall hub base URL (or HEIMDALL_HUB_URL)")
	token := fs.String("token", "", "Bootstrap/agent token (or HEIMDALL_BOOTSTRAP_TOKEN)")
	hostname := fs.String("hostname", "", "Agent hostname (defaults to OS hostname)")
	interval := fs.Duration("interval", 0, "Sample interval (or HEIMDALL_INTERVAL)")
	watch := fs.String("watch-mounts", "", "Comma-separated mounts that must be present (default: host root)")
	logPaths := fs.String("log-paths", "", "Comma-separated log files to tail (HEIMDALL_LOG_PATHS)")
	clusterID := fs.String("cluster-id", "", "Cluster id for multi-cluster reserve (HEIMDALL_CLUSTER_ID)")
	// Empty = defer to HEIMDALL_ENABLE_K8S / default false (do not force true).
	enableK8sFlag := fs.String("enable-k8s", "", "Collect Kubernetes health (true/false). Empty uses HEIMDALL_ENABLE_K8S (default false)")
	_ = fs.Parse(args)

	cfg, err := config.Load(config.Overrides{
		HubURL:      *hubURL,
		Token:       *token,
		Hostname:    *hostname,
		Version:     version,
		Interval:    *interval,
		WatchMounts: *watch,
		LogPaths:    *logPaths,
		ClusterID:   *clusterID,
		EnableK8s:   parseOptionalBoolFlag(*enableK8sFlag),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "config error: %v\n", err)
		os.Exit(1)
	}
	logConfigWarnings(cfg)
	return cfg
}

// logConfigWarnings prints non-fatal config notes (e.g. a plain-http hub URL).
func logConfigWarnings(cfg config.Config) {
	for _, w := range cfg.Warnings {
		fmt.Fprintf(os.Stderr, "warning: %s\n", w)
	}
}

// newClient builds a hub client backed by the persistent per-agent secret store.
// A store that cannot be read is fatal: registering without the stored secret would 409.
func newClient(cfg config.Config) *handshake.Client {
	client := handshake.NewClient(cfg.HubURL, cfg.Token)
	if err := client.UseSecretStore(state.NewStore(state.Dir())); err != nil {
		fmt.Fprintf(os.Stderr, "state error: %v\n", err)
		os.Exit(1)
	}
	return client
}

// retryRegisterOn401 re-registers (presenting the stored secret) after an auth failure,
// e.g. the hub was restored from backup or an admin re-enrolled this host. Nothing is cleared.
func retryRegisterOn401(client *handshake.Client, cfg config.Config, err error) {
	if err == nil || !strings.Contains(err.Error(), "status 401") {
		return
	}
	fmt.Fprintln(os.Stderr, "ingest unauthorized; re-registering")
	if _, rerr := client.Register(handshake.RegisterRequest{Token: cfg.Token, Hostname: cfg.Hostname, Version: cfg.Version}); rerr != nil {
		fmt.Fprintf(os.Stderr, "re-register failed: %v\n", rerr)
	}
}

func runRegister(args []string) {
	cfg := loadConfig(args)
	client := newClient(cfg)
	result, err := client.Register(handshake.RegisterRequest{
		Token:    cfg.Token,
		Hostname: cfg.Hostname,
		Version:  cfg.Version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "register failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("registered agent %s as %s cluster=%s\n", result.AgentID, result.Hostname, cfg.ClusterID)

	if err := pushSample(client, result.AgentID, cfg); err != nil {
		fmt.Fprintf(os.Stderr, "metrics ingest failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Println("metrics ingest ok")
}

func runLoop(args []string) {
	cfg := loadConfig(args)
	client := newClient(cfg)

	result, err := client.Register(handshake.RegisterRequest{
		Token:    cfg.Token,
		Hostname: cfg.Hostname,
		Version:  cfg.Version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "register failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("running agent %s hostname=%s cluster=%s interval=%s k8s=%v logs=%d\n",
		result.AgentID, result.Hostname, cfg.ClusterID, cfg.Interval, cfg.EnableK8s, len(cfg.LogPaths))

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	ticker := time.NewTicker(cfg.Interval)
	defer ticker.Stop()

	logOffsets := map[string]int64{}
	// Scans take minutes, so they run beside the loop that samples and logs.
	var scans sync.WaitGroup
	if envTruthy("HEIMDALL_HOST_POSTURE") {
		every := hostPostureInterval()
		fmt.Printf("host posture enabled interval=%s root=%s\n", every, vulns.ResolveHostRoot())
		scans.Add(1)
		go func() {
			defer scans.Done()
			runHostPosture(ctx, client, result.AgentID, every)
		}()
	}

	if err := pushSample(client, result.AgentID, cfg); err != nil {
		fmt.Fprintf(os.Stderr, "initial metrics failed: %v\n", err)
	}
	if err := pushLogs(client, result.AgentID, cfg, logOffsets); err != nil {
		fmt.Fprintf(os.Stderr, "initial log ingest failed: %v\n", err)
	}

	for {
		select {
		case <-ctx.Done():
			fmt.Println("shutting down")
			scans.Wait()
			return
		case <-ticker.C:
			if err := pushSample(client, result.AgentID, cfg); err != nil {
				fmt.Fprintf(os.Stderr, "metrics ingest failed: %v\n", err)
				retryRegisterOn401(client, cfg, err)
			}
			if err := pushLogs(client, result.AgentID, cfg, logOffsets); err != nil {
				fmt.Fprintf(os.Stderr, "log ingest failed: %v\n", err)
			}
		}
	}
}

// runHostPosture scans now and then on every tick, one scan at a time, until ctx ends.
func runHostPosture(ctx context.Context, client *handshake.Client, agentID string, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	label := "initial host posture scan"
	for {
		if err := pushHostPosture(ctx, client, agentID); err != nil && ctx.Err() == nil {
			fmt.Fprintf(os.Stderr, "%s skipped: %v\n", label, err)
		}
		label = "host posture scan"
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func envTruthy(key string) bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

func hostPostureInterval() time.Duration {
	raw := strings.TrimSpace(os.Getenv("HEIMDALL_HOST_POSTURE_INTERVAL"))
	if raw == "" {
		return 24 * time.Hour
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d <= 0 {
		return 24 * time.Hour
	}
	return d
}

func pushHostPosture(ctx context.Context, client *handshake.Client, agentID string) error {
	timeout := 10 * time.Minute
	if raw := strings.TrimSpace(os.Getenv("HEIMDALL_TRIVY_TIMEOUT")); raw != "" {
		if d, err := time.ParseDuration(raw); err == nil && d > 0 {
			timeout = d
		}
	}
	report, coverage, err := vulns.ScanRootfs(ctx, vulns.ResolveHostRoot(), timeout)
	if err != nil {
		return err
	}
	return client.IngestVulnsScan(ctx, agentID, report, "host_posture", coverage.DroppedSeverities, coverage.UnreadablePaths, coverage.Runtime)
}

func runCollectOnce(args []string) {
	cfg := loadConfig(args)
	sample, err := collect.Collect(collect.Options{WatchMounts: cfg.WatchMounts, HostRoot: vulns.ResolveHostRoot()})
	if err != nil {
		fmt.Fprintf(os.Stderr, "collect failed: %v\n", err)
		os.Exit(1)
	}
	ctrSample, err := containers.Collect(containers.SharedRuntime())
	if err != nil {
		fmt.Fprintf(os.Stderr, "container collect warning: %v\n", err)
		ctrSample.Runtime = "error"
	}
	k8sInfo := "disabled"
	if cfg.EnableK8s {
		reader, rerr := k8s.DetectReader()
		if rerr != nil {
			k8sInfo = "unavailable"
		} else {
			ks, kerr := k8s.Collect(k8s.Options{Reader: reader, ClusterID: cfg.ClusterID})
			if kerr != nil {
				k8sInfo = "error"
			} else {
				k8sInfo = fmt.Sprintf("reachable=%v nodes=%d/%d pending=%d crash=%d unhealthyDeps=%d",
					ks.APIServerReachable, ks.NodesReady, ks.NodesTotal, ks.PodsPending, ks.PodsCrashLoop, ks.DeploymentsUnhealthy)
			}
		}
	}
	fmt.Printf("cpu=%.1f%% mem=%.1f%% load1=%.2f mounts=%d disks=%d containers=%d runtime=%s k8s=[%s]\n",
		sample.CPUPercent, sample.MemPercent, sample.Load1, len(sample.Mounts), len(sample.Disks),
		len(ctrSample.Containers), ctrSample.Runtime, k8sInfo)
}

func runWatchLogs(args []string) {
	cfg := loadConfig(args)
	if len(cfg.LogPaths) == 0 {
		fmt.Fprintln(os.Stderr, "set --log-paths or HEIMDALL_LOG_PATHS")
		os.Exit(2)
	}
	client := newClient(cfg)
	result, err := client.Register(handshake.RegisterRequest{
		Token:    cfg.Token,
		Hostname: cfg.Hostname,
		Version:  cfg.Version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "register failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("watching logs for agent %s paths=%v\n", result.AgentID, cfg.LogPaths)

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	ticker := time.NewTicker(cfg.Interval)
	defer ticker.Stop()
	offsets := map[string]int64{}

	if err := pushLogs(client, result.AgentID, cfg, offsets); err != nil {
		fmt.Fprintf(os.Stderr, "initial log ingest failed: %v\n", err)
	}
	for {
		select {
		case <-stop:
			fmt.Println("shutting down")
			return
		case <-ticker.C:
			if err := pushLogs(client, result.AgentID, cfg, offsets); err != nil {
				fmt.Fprintf(os.Stderr, "log ingest failed: %v\n", err)
			}
		}
	}
}

// The hub accepts 500 lines and 2 MiB per log request (apps/hub/src/lib/logs/ingest.ts,
// app/api/v1/agents/logs/route.ts); stay under both.
const (
	maxBatchLines = 500
	maxBatchBytes = 1536 << 10
	maxPathLines  = 200
)

// pushLogs sends the next batch of log lines. Offsets move only once the hub has
// accepted the lines, or has rejected them in a way a retry cannot fix.
func pushLogs(client *handshake.Client, agentID string, cfg config.Config, offsets map[string]int64) error {
	if len(cfg.LogPaths) == 0 {
		return nil
	}
	var batch []handshake.LogLinePayload
	now := time.Now().UTC().Format(time.RFC3339Nano)
	pending := map[string]int64{}
	// Each path gets an equal share, so a busy file cannot starve the others.
	lineShare := min(maxPathLines, max(1, maxBatchLines/len(cfg.LogPaths)))
	byteShare := maxBatchBytes / len(cfg.LogPaths)
	batchBytes := 0
	for _, path := range cfg.LogPaths {
		room := min(lineShare, maxBatchLines-len(batch))
		if room <= 0 {
			break
		}
		lines, next, err := logs.ReadNewLines(path, offsets[path], room)
		if err != nil {
			fmt.Fprintf(os.Stderr, "tail %s: %v\n", path, err)
			continue
		}
		pathBytes, taken := 0, 0
		for _, line := range lines {
			item := handshake.LogLinePayload{Source: line.Source, Line: line.Text, ObservedAt: now}
			// Measure as encoded: escaping can grow a line six-fold.
			raw, err := json.Marshal(item)
			if err != nil {
				return err
			}
			size := len(raw) + 1
			if batchBytes+size > maxBatchBytes || (taken > 0 && pathBytes+size > byteShare) {
				break
			}
			batch = append(batch, item)
			batchBytes += size
			pathBytes += size
			taken++
		}
		switch {
		case taken == len(lines):
			pending[path] = next
		case taken > 0:
			pending[path] = lines[taken-1].End
		}
	}
	commit := func() {
		for path, off := range pending {
			offsets[path] = off
		}
	}
	if len(batch) == 0 {
		commit()
		return nil
	}
	res, err := client.IngestLogs(agentID, batch)
	if err != nil {
		if permanentlyRejected(err) {
			commit()
			return fmt.Errorf("hub rejected %d log lines, skipping them: %w", len(batch), err)
		}
		return err
	}
	commit()
	if res.Matches > 0 {
		fmt.Printf("log ingest lines=%d matches=%d alerts=%d\n", res.Lines, res.Matches, res.AlertsFired)
	}
	return nil
}

// permanentlyRejected reports a status that means the batch itself is bad, so resending it
// cannot help. Everything else, including a proxy's 404, is retried.
func permanentlyRejected(err error) bool {
	var se *handshake.StatusError
	if !errors.As(err, &se) {
		return false
	}
	switch se.Status {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return true
	}
	return false
}

func runScanImage(args []string) {
	fs := flag.NewFlagSet("scan-image", flag.ExitOnError)
	hubURL := fs.String("hub", "", "Heimdall hub base URL")
	token := fs.String("token", "", "Bootstrap/agent token")
	hostname := fs.String("hostname", "", "Agent hostname")
	image := fs.String("image", "", "Container image to scan with Trivy")
	_ = fs.Parse(args)

	cfg, err := config.Load(config.Overrides{
		HubURL:   *hubURL,
		Token:    *token,
		Hostname: *hostname,
		Version:  version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "config error: %v\n", err)
		os.Exit(1)
	}
	logConfigWarnings(cfg)
	if *image == "" {
		fmt.Fprintln(os.Stderr, "--image is required")
		os.Exit(2)
	}

	report, err := vulns.ScanImage(*image, 0)
	if err != nil {
		fmt.Fprintf(os.Stderr, "trivy scan failed: %v\n", err)
		os.Exit(1)
	}

	client := newClient(cfg)
	reg, err := client.Register(handshake.RegisterRequest{
		Token:    cfg.Token,
		Hostname: cfg.Hostname,
		Version:  cfg.Version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "register failed: %v\n", err)
		os.Exit(1)
	}
	if err := client.IngestVulns(reg.AgentID, report); err != nil {
		fmt.Fprintf(os.Stderr, "vuln ingest failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("trivy scan ingested for %s agent=%s\n", *image, reg.AgentID)
}

func runScanHost(args []string) {
	fs := flag.NewFlagSet("scan-host", flag.ExitOnError)
	hubURL := fs.String("hub", "", "Heimdall hub base URL")
	token := fs.String("token", "", "Bootstrap/agent token")
	hostname := fs.String("hostname", "", "Agent hostname")
	root := fs.String("root", "", "Host root path (or HEIMDALL_HOST_ROOT)")
	_ = fs.Parse(args)

	cfg, err := config.Load(config.Overrides{
		HubURL:   *hubURL,
		Token:    *token,
		Hostname: *hostname,
		Version:  version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "config error: %v\n", err)
		os.Exit(1)
	}
	logConfigWarnings(cfg)

	scanRoot := strings.TrimSpace(*root)
	if scanRoot == "" {
		scanRoot = vulns.ResolveHostRoot()
	}
	timeout := 10 * time.Minute
	if raw := strings.TrimSpace(os.Getenv("HEIMDALL_TRIVY_TIMEOUT")); raw != "" {
		if d, err := time.ParseDuration(raw); err == nil && d > 0 {
			timeout = d
		}
	}

	report, _, err := vulns.ScanRootfs(context.Background(), scanRoot, timeout)
	if err != nil {
		fmt.Fprintf(os.Stderr, "trivy rootfs scan failed: %v\n", err)
		os.Exit(1)
	}

	client := newClient(cfg)
	reg, err := client.Register(handshake.RegisterRequest{
		Token:    cfg.Token,
		Hostname: cfg.Hostname,
		Version:  cfg.Version,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "register failed: %v\n", err)
		os.Exit(1)
	}
	if err := client.IngestVulnsScan(context.Background(), reg.AgentID, report, "host_posture", nil, nil, nil); err != nil {
		fmt.Fprintf(os.Stderr, "vuln ingest failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("host posture scan ingested root=%s agent=%s\n", scanRoot, reg.AgentID)
}

// applyHostSignals copies the phase 38 tier 2 signals onto the payload using the
// field names the hub reads, and fills container CPU/memory from the host-level
// docker stats when the container snapshot lacks them (matched by name).
func applyHostSignals(payload *handshake.MetricsPayload, sample collect.HostSample) {
	for _, n := range sample.Net {
		payload.Net = append(payload.Net, handshake.NetMetric{Iface: n.Iface, RxBytes: n.RxBytes, TxBytes: n.TxBytes})
	}
	for _, d := range sample.DiskIO {
		payload.DiskIO = append(payload.DiskIO, handshake.DiskIOMetric{
			Device: d.Device, ReadBytes: d.ReadBytes, WriteBytes: d.WriteBytes, ReadOps: d.ReadOps, WriteOps: d.WriteOps,
		})
	}
	payload.SwapUsedBytes = sample.SwapUsedBytes
	payload.SwapTotalBytes = sample.SwapTotalBytes
	payload.UptimeSeconds = sample.UptimeSeconds
	payload.ProcessCount = sample.ProcessCount
	if t := sample.TCPConnections; t != nil {
		payload.TCPConnections = &handshake.TcpMetric{Established: t.Established, Listen: t.Listen, TimeWait: t.TimeWait}
	}
	for _, t := range sample.Temperatures {
		payload.Temperatures = append(payload.Temperatures, handshake.TempMetric{Sensor: t.Sensor, Celsius: t.Celsius})
	}
	for _, g := range sample.GPUs {
		payload.GPUs = append(payload.GPUs, handshake.GPUMetric{
			Index: g.Index, UUID: g.UUID, Name: g.Name, UtilPercent: g.UtilPercent,
			MemUsedBytes: g.MemUsedBytes, MemTotalBytes: g.MemTotalBytes,
			TemperatureC: g.TemperatureC, PowerW: g.PowerW,
		})
	}
	for _, s := range sample.Smart {
		payload.Smart = append(payload.Smart, handshake.SmartDeviceMetric{
			Device: s.Device, Model: s.Model, Serial: s.Serial,
			Passed: s.Passed, TempC: s.TempC, PowerOnHours: s.PowerOnHours,
			WearPct: s.WearPct, ReallocatedSectors: s.ReallocatedSectors,
			NVMeCriticalWarning: s.NVMeCriticalWarning,
			NVMeMediaErrors: s.NVMeMediaErrors, NVMeErrLogEntries: s.NVMeErrLogEntries,
		})
	}
	byName := make(map[string]collect.ContainerSample, len(sample.Containers))
	for _, c := range sample.Containers {
		byName[c.Name] = c
	}
	for i := range payload.Containers {
		c := &payload.Containers[i]
		hs, ok := byName[c.Name]
		if !ok {
			continue
		}
		if c.CPUPercent == nil {
			v := hs.CPUPercent
			c.CPUPercent = &v
		}
		if c.MemUsageBytes == nil {
			v := hs.MemUsedBytes
			c.MemUsageBytes = &v
		}
		if c.MemLimitBytes == nil && hs.MemLimitBytes > 0 {
			v := hs.MemLimitBytes
			c.MemLimitBytes = &v
		}
	}
}

func pushSample(client *handshake.Client, agentID string, cfg config.Config) error {
	sample, err := collect.Collect(collect.Options{WatchMounts: cfg.WatchMounts, HostRoot: vulns.ResolveHostRoot()})
	if err != nil {
		return err
	}
	payload := handshake.MetricsPayload{
		AgentID:       agentID,
		ClusterID:     cfg.ClusterID,
		CollectedAt:   sample.CollectedAt.Format(time.RFC3339Nano),
		CPUPercent:    sample.CPUPercent,
		MemPercent:    sample.MemPercent,
		MemUsedBytes:  sample.MemUsedBytes,
		MemTotalBytes: sample.MemTotalBytes,
		Load1:         sample.Load1,
		Load5:         sample.Load5,
		Load15:        sample.Load15,
	}
	for _, d := range sample.Disks {
		payload.Disks = append(payload.Disks, handshake.DiskMetric{
			MountPoint:  d.MountPoint,
			Device:      d.Device,
			TotalBytes:  d.TotalBytes,
			UsedBytes:   d.UsedBytes,
			FreeBytes:   d.FreeBytes,
			UsedPercent: d.UsedPercent,
		})
	}
	for _, m := range sample.Mounts {
		payload.Mounts = append(payload.Mounts, handshake.MountMetric{
			Path:        m.Path,
			Present:     m.Present,
			FSType:      m.FSType,
			Device:      m.Device,
			TotalBytes:  m.TotalBytes,
			UsedBytes:   m.UsedBytes,
			UsedPercent: m.UsedPercent,
		})
	}

	ctrSample, err := containers.Collect(containers.SharedRuntime())
	if msg, ok := containerWarn.Check(err); ok {
		fmt.Fprintln(os.Stderr, msg)
	}
	if err != nil {
		payload.ContainerRuntime = "error"
	} else {
		payload.ContainerRuntime = ctrSample.Runtime
		for _, c := range ctrSample.Containers {
			payload.Containers = append(payload.Containers, handshake.ContainerMetric{
				ID:            c.ID,
				Name:          c.Name,
				Image:         c.Image,
				State:         c.State,
				Status:        c.Status,
				RestartCount:  c.RestartCount,
				ExitCode:      c.ExitCode,
				OOMKilled:     c.OOMKilled,
				RestartLoop:   c.RestartLoop,
				CPUPercent:    c.CPUPercent,
				MemUsageBytes: c.MemUsageBytes,
				MemLimitBytes: c.MemLimitBytes,
				MemPercent:    c.MemPercent,
				StartedAt:     c.StartedAt,
				FinishedAt:    c.FinishedAt,
			})
		}
	}

	applyHostSignals(&payload, sample)

	payload.K8sEnabled = cfg.EnableK8s
	if !cfg.EnableK8s {
		// Explicit disabled sample so the hub never treats an empty/stale row as API down.
		payload.Kubernetes = &handshake.K8sClusterMetric{
			Enabled:            false,
			ClusterID:          cfg.ClusterID,
			APIServerReachable: false,
		}
	} else {
		reader, rerr := k8s.DetectReader()
		if rerr != nil {
			k8sUnavailableOnce.Do(func() {
				fmt.Fprintf(os.Stderr, "k8s enabled but config unavailable: %v\n", rerr)
			})
			payload.Kubernetes = &handshake.K8sClusterMetric{
				Enabled:            true,
				ClusterID:          cfg.ClusterID,
				APIServerReachable: false,
				APIServerError:     rerr.Error(),
			}
		} else if ks, kerr := k8s.Collect(k8s.Options{
			Reader:    reader,
			ClusterID: cfg.ClusterID,
			Timeout:   5 * time.Second,
		}); kerr != nil {
			k8sUnavailableOnce.Do(func() {
				fmt.Fprintf(os.Stderr, "k8s collect failed; will retry quietly: %v\n", kerr)
			})
			payload.Kubernetes = &handshake.K8sClusterMetric{
				Enabled:            true,
				ClusterID:          cfg.ClusterID,
				APIServerReachable: false,
				APIServerError:     kerr.Error(),
			}
		} else {
			payload.Kubernetes = toK8sMetric(ks)
		}
	}

	_, err = client.IngestMetrics(payload)
	return err
}

func toK8sMetric(ks k8s.Sample) *handshake.K8sClusterMetric {
	out := &handshake.K8sClusterMetric{
		Enabled:              true,
		ClusterID:            ks.ClusterID,
		APIServerReachable:   ks.APIServerReachable,
		APIServerLatencyMs:   ks.APIServerLatencyMs,
		APIServerError:       ks.APIServerError,
		NodesTotal:           ks.NodesTotal,
		NodesReady:           ks.NodesReady,
		PodsPending:          ks.PodsPending,
		PodsCrashLoop:        ks.PodsCrashLoop,
		PodsTotal:            ks.PodsTotal,
		DeploymentsTotal:     ks.DeploymentsTotal,
		DeploymentsUnhealthy: ks.DeploymentsUnhealthy,
	}
	for _, n := range ks.NodesNotReady {
		out.NodesNotReady = append(out.NodesNotReady, handshake.K8sNodeMetric{
			Name: n.Name, Ready: n.Ready, Reason: n.Reason, Message: n.Message,
		})
	}
	for _, p := range ks.PodProblems {
		out.PodProblems = append(out.PodProblems, handshake.K8sPodProblemMetric{
			Namespace: p.Namespace, Name: p.Name, Phase: p.Phase, Reason: p.Reason,
			Restarts: p.Restarts, Problem: p.Problem,
		})
	}
	for _, p := range ks.Pods {
		pod := handshake.K8sPodMetric{
			Namespace: p.Namespace, Name: p.Name, Phase: p.Phase, Ready: p.Ready,
			Restarts: p.Restarts, Reason: p.Reason, Healthy: p.Healthy,
			NodeName: p.NodeName, CreatedAt: p.CreatedAt, LogTail: p.LogTail,
		}
		for _, c := range p.Conditions {
			pod.Conditions = append(pod.Conditions, handshake.K8sPodConditionMetric{
				Type: c.Type, Status: c.Status, Reason: c.Reason, Message: c.Message,
			})
		}
		for _, c := range p.Containers {
			pod.Containers = append(pod.Containers, handshake.K8sPodContainerMetric{
				Name: c.Name, Image: c.Image, Ready: c.Ready, Restarts: c.Restarts,
				State: c.State, Reason: c.Reason,
			})
		}
		if p.Resources != nil {
			pod.Resources = &handshake.K8sPodResourcesMetric{
				CPURequest: p.Resources.CPURequest, CPULimit: p.Resources.CPULimit,
				MemRequest: p.Resources.MemRequest, MemLimit: p.Resources.MemLimit,
			}
		}
		for _, e := range p.Events {
			pod.Events = append(pod.Events, handshake.K8sPodEventMetric{
				Type: e.Type, Reason: e.Reason, Message: e.Message,
				Count: e.Count, LastTimestamp: e.LastTimestamp,
			})
		}
		out.Pods = append(out.Pods, pod)
	}
	for _, d := range ks.Deployments {
		out.Deployments = append(out.Deployments, handshake.K8sDeploymentMetric{
			Namespace: d.Namespace, Name: d.Name, Desired: d.Desired,
			Ready: d.Ready, Available: d.Available, Healthy: d.Healthy,
		})
	}
	for _, s := range ks.ExposedServices {
		out.ExposedServices = append(out.ExposedServices, handshake.K8sServiceExposureMetric{
			Namespace: s.Namespace, Name: s.Name, Type: s.Type,
			ExternalIPs: s.ExternalIPs, NodePorts: s.NodePorts,
			LoadBalancerHosts: s.LoadBalancerHosts,
		})
	}
	if ks.NetworkPolicy != nil {
		out.NetworkPolicy = &handshake.K8sNetworkPolicySummary{
			NamespacesTotal:         ks.NetworkPolicy.NamespacesTotal,
			NamespacesWithPolicy:    ks.NetworkPolicy.NamespacesWithPolicy,
			NamespacesWithoutPolicy: ks.NetworkPolicy.NamespacesWithoutPolicy,
			WithoutPolicy:           ks.NetworkPolicy.WithoutPolicy,
		}
	}
	for _, n := range ks.Nodes {
		out.Nodes = append(out.Nodes, handshake.K8sNodeResourceMetric{
			Name: n.Name, CPUMillicores: n.CPUMillicores, MemBytes: n.MemBytes,
			CPUAllocatableMillicores: n.CPUAllocatableMillicores,
			MemAllocatableBytes:      n.MemAllocatableBytes,
			PodCount:                 n.PodCount, PodCapacity: n.PodCapacity,
			Conditions: handshake.K8sNodeConditionsMetric{
				Ready: n.Conditions.Ready, MemoryPressure: n.Conditions.MemoryPressure,
				DiskPressure: n.Conditions.DiskPressure, PIDPressure: n.Conditions.PIDPressure,
			},
		})
	}
	for _, p := range ks.PodUsage {
		out.PodUsage = append(out.PodUsage, handshake.K8sPodUsageMetric{
			Namespace: p.Namespace, Name: p.Name, Node: p.Node,
			CPUMillicores: p.CPUMillicores, MemBytes: p.MemBytes, Restarts: p.Restarts,
		})
	}
	return out
}

func parseOptionalBoolFlag(raw string) *bool {
	raw = strings.TrimSpace(strings.ToLower(raw))
	if raw == "" {
		return nil
	}
	switch raw {
	case "1", "true", "yes", "on":
		t := true
		return &t
	case "0", "false", "no", "off":
		f := false
		return &f
	default:
		return nil
	}
}

func printUsage() {
	fmt.Fprintf(os.Stderr, `heimdall-agent %s

Usage:
  heimdall-agent register [--hub URL] [--token TOKEN] [--hostname NAME] [--cluster-id ID]
  heimdall-agent run [--hub URL] [--token TOKEN] [--hostname NAME] [--interval 10s] [--cluster-id ID]
  heimdall-agent collect [--watch-mounts /,/data]
  heimdall-agent scan-image --image NAME [--hub URL] [--token TOKEN]
  heimdall-agent scan-host [--root PATH] [--hub URL] [--token TOKEN]
  heimdall-agent watch-logs [--log-paths /var/log/auth.log] [--hub URL] [--token TOKEN]
  heimdall-agent version

Environment:
  HEIMDALL_HUB_URL
  HEIMDALL_BOOTSTRAP_TOKEN
  HEIMDALL_HOSTNAME
  HEIMDALL_INTERVAL
  HEIMDALL_WATCH_MOUNTS
  HEIMDALL_LOG_PATHS
  HEIMDALL_CLUSTER_ID
  HEIMDALL_ENABLE_K8S
  HEIMDALL_TRIVY_BIN
  HEIMDALL_TRIVY_TIMEOUT
  HEIMDALL_HOST_ROOT
  HEIMDALL_HOST_POSTURE
  HEIMDALL_HOST_POSTURE_INTERVAL
  DOCKER_HOST_SOCKET / PODMAN_SOCKET
  KUBECONFIG / in-cluster service account
`, version)
}
