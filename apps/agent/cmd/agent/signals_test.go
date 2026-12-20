package main

import (
	"encoding/json"
	"testing"

	"github.com/heimdall-ops/heimdall/apps/agent/internal/collect"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/handshake"
)

func ptr[T any](v T) *T { return &v }

func bodyKeys(t *testing.T, p handshake.MetricsPayload) map[string]json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestApplyHostSignalsSendsHubFieldNames(t *testing.T) {
	s := collect.HostSample{
		Net:            []collect.NetSample{{Iface: "eth0", RxBytes: 1, TxBytes: 2}},
		DiskIO:         []collect.DiskIOSample{{Device: "sda", ReadBytes: 3, WriteBytes: 4}},
		SwapUsedBytes:  ptr(int64(5)),
		SwapTotalBytes: ptr(int64(6)),
		UptimeSeconds:  ptr(7.5),
		ProcessCount:   ptr(8),
		TCPConnections: &collect.TCPStats{Established: 1, Listen: 2, TimeWait: 3},
		Temperatures:   []collect.TempSample{{Sensor: "cpu", Celsius: 40}},
		GPUs: []collect.GPUSample{{
			Index: 0, UUID: "GPU-abc", Name: "RTX", UtilPercent: 10,
			MemUsedBytes: 100, MemTotalBytes: 200, TemperatureC: 50, PowerW: 75,
		}},
	}
	var p handshake.MetricsPayload
	applyHostSignals(&p, s)
	m := bodyKeys(t, p)
	for _, k := range []string{"net", "diskIO", "swapUsedBytes", "swapTotalBytes", "uptimeSeconds", "processCount", "tcpConnections", "temperatures", "gpus"} {
		if _, ok := m[k]; !ok {
			t.Errorf("missing key %s", k)
		}
	}
	var tcp map[string]int
	_ = json.Unmarshal(m["tcpConnections"], &tcp)
	if tcp["established"] != 1 || tcp["listen"] != 2 || tcp["timeWait"] != 3 {
		t.Errorf("tcp = %v", tcp)
	}
	var net []map[string]any
	_ = json.Unmarshal(m["net"], &net)
	if net[0]["iface"] != "eth0" || net[0]["rxBytes"] != float64(1) {
		t.Errorf("net = %v", net)
	}
}

func TestApplyHostSignalsEmptyAddsNoKeys(t *testing.T) {
	var p handshake.MetricsPayload
	applyHostSignals(&p, collect.HostSample{})
	m := bodyKeys(t, p)
	for _, k := range []string{"net", "diskIO", "swapUsedBytes", "swapTotalBytes", "uptimeSeconds", "processCount", "tcpConnections", "temperatures", "gpus"} {
		if _, ok := m[k]; ok {
			t.Errorf("unexpected key %s", k)
		}
	}
}

func TestApplyHostSignalsFillsContainerStatsFromHostSample(t *testing.T) {
	p := handshake.MetricsPayload{Containers: []handshake.ContainerMetric{{Name: "a"}, {Name: "b", CPUPercent: ptr(1.0)}}}
	applyHostSignals(&p, collect.HostSample{Containers: []collect.ContainerSample{
		{Name: "a", CPUPercent: 12.5, MemUsedBytes: 100, MemLimitBytes: 400},
		{Name: "b", CPUPercent: 99, MemUsedBytes: 5},
	}})
	a, b := p.Containers[0], p.Containers[1]
	if a.CPUPercent == nil || *a.CPUPercent != 12.5 || a.MemUsageBytes == nil || *a.MemUsageBytes != 100 {
		t.Errorf("a not filled: %+v", a)
	}
	if *b.CPUPercent != 1.0 {
		t.Errorf("existing cpu overwritten: %v", *b.CPUPercent)
	}
}
