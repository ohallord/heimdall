package k8s

import (
	"context"
	"errors"
	"os"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func testNode(name string, ready, memP bool) corev1.Node {
	st := func(b bool) corev1.ConditionStatus {
		if b {
			return corev1.ConditionTrue
		}
		return corev1.ConditionFalse
	}
	return corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Status: corev1.NodeStatus{
			Allocatable: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse("8"),
				corev1.ResourceMemory: resource.MustParse("16000Mi"),
				corev1.ResourcePods:   resource.MustParse("110"),
			},
			Capacity: corev1.ResourceList{corev1.ResourcePods: resource.MustParse("110")},
			Conditions: []corev1.NodeCondition{
				{Type: corev1.NodeReady, Status: st(ready)},
				{Type: corev1.NodeMemoryPressure, Status: st(memP)},
				{Type: corev1.NodeDiskPressure, Status: corev1.ConditionFalse},
				{Type: corev1.NodePIDPressure, Status: corev1.ConditionFalse},
			},
		},
	}
}

func testPod(ns, name, node string, phase corev1.PodPhase, restarts ...int32) corev1.Pod {
	p := corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name},
		Spec:       corev1.PodSpec{NodeName: node},
		Status:     corev1.PodStatus{Phase: phase},
	}
	for _, r := range restarts {
		p.Status.ContainerStatuses = append(p.Status.ContainerStatuses, corev1.ContainerStatus{RestartCount: r})
	}
	return p
}

func TestParseNodeMetricsMatchesKubectlTop(t *testing.T) {
	m, err := ParseNodeMetrics(fixture(t, "nodemetrics.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := m["media"]; got.cpu != 372 || got.mem != 11715*1024*1024 {
		t.Fatalf("media = %+v", got)
	}
	// nanocores round down to millicores like kubectl top; Ki memory parsed.
	if got := m["idle"]; got.cpu != 2 && got.cpu != 1 || got.mem != 2048*1024 {
		t.Fatalf("idle = %+v", got)
	}
}

func TestParsePodMetricsSumsContainers(t *testing.T) {
	m, err := ParsePodMetrics(fixture(t, "podmetrics.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := m["apps/web-1"]; got.cpu != 15 || got.mem != 120*1024*1024 {
		t.Fatalf("web-1 = %+v", got)
	}
	if got := m["data/db-0"]; got.cpu != 250 || got.mem != 1<<30 {
		t.Fatalf("db-0 = %+v", got)
	}
}

func TestBuildNodeResources(t *testing.T) {
	nm, _ := ParseNodeMetrics(fixture(t, "nodemetrics.json"))
	nodes := []corev1.Node{testNode("media", true, true)}
	pods := []corev1.Pod{
		testPod("a", "p1", "media", corev1.PodRunning),
		testPod("a", "p2", "media", corev1.PodPending),
		testPod("a", "done", "media", corev1.PodSucceeded),
		testPod("a", "other", "elsewhere", corev1.PodRunning),
	}
	got := BuildNodeResources(nodes, pods, nm)
	if len(got) != 1 {
		t.Fatalf("len=%d", len(got))
	}
	n := got[0]
	if n.CPUMillicores == nil || *n.CPUMillicores != 372 || *n.MemBytes != 11715*1024*1024 {
		t.Fatalf("usage = %+v", n)
	}
	if n.CPUAllocatableMillicores != 8000 || n.MemAllocatableBytes != 16000*1024*1024 {
		t.Fatalf("allocatable = %+v", n)
	}
	if n.PodCount != 2 || n.PodCapacity != 110 {
		t.Fatalf("pods = %d/%d", n.PodCount, n.PodCapacity)
	}
	if !n.Conditions.Ready || !n.Conditions.MemoryPressure || n.Conditions.DiskPressure || n.Conditions.PIDPressure {
		t.Fatalf("conditions = %+v", n.Conditions)
	}
}

func TestBuildNodeResourcesAbsentMetrics(t *testing.T) {
	got := BuildNodeResources([]corev1.Node{testNode("media", true, false)}, nil, nil)
	if got[0].CPUMillicores != nil || got[0].MemBytes != nil {
		t.Fatalf("usage should be absent, got %+v", got[0])
	}
	if got[0].CPUAllocatableMillicores != 8000 {
		t.Fatal("allocatable should still be set")
	}
}

func TestBuildPodUsage(t *testing.T) {
	pm, _ := ParsePodMetrics(fixture(t, "podmetrics.json"))
	pods := []corev1.Pod{
		testPod("apps", "web-1", "media", corev1.PodRunning, 2, 3),
		testPod("data", "db-0", "media", corev1.PodRunning),
		testPod("x", "nometrics", "media", corev1.PodRunning, 1),
		testPod("x", "job", "media", corev1.PodSucceeded),
	}
	got := BuildPodUsage(pods, pm)
	if len(got) != 3 {
		t.Fatalf("len=%d", len(got))
	}
	if got[0].Restarts != 5 || *got[0].CPUMillicores != 15 || *got[0].MemBytes != 120*1024*1024 || got[0].Namespace != "apps" || got[0].Node != "media" {
		t.Fatalf("web-1 = %+v", got[0])
	}
	if got[2].CPUMillicores != nil || got[2].MemBytes != nil || got[2].Restarts != 1 {
		t.Fatalf("nometrics = %+v", got[2])
	}
}

func TestClientsetReaderMetricsUnavailableDoesNotError(t *testing.T) {
	// Fake discovery has no REST client: usage is absent but listing succeeds.
	n := testNode("media", true, false)
	r := &ClientsetReader{Client: fake.NewSimpleClientset(&n)}
	nodes, err := r.ListNodeResources(context.Background())
	if err != nil || len(nodes) != 1 || nodes[0].CPUMillicores != nil {
		t.Fatalf("nodes=%+v err=%v", nodes, err)
	}
	pu, err := r.ListPodUsage(context.Background())
	if err != nil || len(pu) != 0 {
		t.Fatalf("pu=%+v err=%v", pu, err)
	}
}

type failingResourceReader struct{ Reader }

func (failingResourceReader) ListNodeResources(context.Context) ([]NodeResource, error) {
	return nil, errors.New("forbidden")
}
func (failingResourceReader) ListPodUsage(context.Context) ([]PodUsage, error) {
	return nil, errors.New("forbidden")
}

func TestCollectSurvivesResourceReaderErrors(t *testing.T) {
	base := &ClientsetReader{Client: fake.NewSimpleClientset()}
	s, err := Collect(Options{Reader: failingResourceReader{base}})
	if err != nil || !s.APIServerReachable || s.Nodes != nil || s.PodUsage != nil {
		t.Fatalf("s=%+v err=%v", s, err)
	}
}
