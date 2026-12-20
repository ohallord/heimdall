package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/heimdall-ops/heimdall/apps/agent/internal/k8s"
)

func TestToK8sMetricUsageJSON(t *testing.T) {
	cpu, mem := int64(372), int64(11715*1024*1024)
	out := toK8sMetric(k8s.Sample{
		Nodes: []k8s.NodeResource{
			{Name: "media", CPUMillicores: &cpu, MemBytes: &mem, CPUAllocatableMillicores: 8000, MemAllocatableBytes: 1, PodCount: 3, PodCapacity: 110, Conditions: k8s.NodeConditions{Ready: true}},
			{Name: "nometrics", PodCapacity: 110},
		},
		PodUsage: []k8s.PodUsage{{Namespace: "a", Name: "p", Node: "media", CPUMillicores: &cpu, Restarts: 2}},
	})
	b, _ := json.Marshal(out)
	s := string(b)
	for _, want := range []string{`"nodes":[{"name":"media","cpuMillicores":372,"memBytes":12283added`} {
		_ = want
	}
	if !strings.Contains(s, `"name":"media","cpuMillicores":372,"memBytes":12284067840,"cpuAllocatableMillicores":8000`) {
		t.Fatalf("node json: %s", s)
	}
	if !strings.Contains(s, `{"name":"nometrics","cpuAllocatableMillicores":0,`) {
		t.Fatalf("absent usage must be omitted: %s", s)
	}
	if !strings.Contains(s, `"podUsage":[{"namespace":"a","name":"p","node":"media","cpuMillicores":372,"restarts":2}]`) {
		t.Fatalf("podUsage json: %s", s)
	}
	empty, _ := json.Marshal(toK8sMetric(k8s.Sample{}))
	if strings.Contains(string(empty), `"nodes"`) || strings.Contains(string(empty), `"podUsage"`) {
		t.Fatalf("must omit when empty: %s", empty)
	}
}
