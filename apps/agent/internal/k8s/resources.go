package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// MaxPodUsage caps podUsage rows per sample (largest CPU first is not needed; list order).
const MaxPodUsage = 500

type NodeConditions struct {
	Ready          bool `json:"ready"`
	MemoryPressure bool `json:"memoryPressure"`
	DiskPressure   bool `json:"diskPressure"`
	PIDPressure    bool `json:"pidPressure"`
}

// NodeResource is node usage vs allocatable. Usage pointers are nil when metrics.k8s.io is unavailable.
type NodeResource struct {
	Name                     string
	CPUMillicores            *int64
	MemBytes                 *int64
	CPUAllocatableMillicores int64
	MemAllocatableBytes      int64
	PodCount                 int
	PodCapacity              int64
	Conditions               NodeConditions
}

// PodUsage is per-pod usage (summed containers) plus restarts. Usage pointers are nil when metrics are absent.
type PodUsage struct {
	Namespace     string
	Name          string
	Node          string
	CPUMillicores *int64
	MemBytes      *int64
	Restarts      int32
}

// ResourceReader is optionally implemented by a Reader to supply node/pod resource usage.
type ResourceReader interface {
	ListNodeResources(ctx context.Context) ([]NodeResource, error)
	ListPodUsage(ctx context.Context) ([]PodUsage, error)
}

type usageQty struct {
	cpu, mem int64
}

type nodeMetricsList struct {
	Items []struct {
		Metadata struct{ Name string } `json:"metadata"`
		Usage    map[string]string     `json:"usage"`
	} `json:"items"`
}

type podMetricsList struct {
	Items []struct {
		Metadata struct {
			Name      string `json:"name"`
			Namespace string `json:"namespace"`
		} `json:"metadata"`
		Containers []struct {
			Usage map[string]string `json:"usage"`
		} `json:"containers"`
	} `json:"items"`
}

func parseUsage(m map[string]string) (usageQty, error) {
	var u usageQty
	c, err := resource.ParseQuantity(m["cpu"])
	if err != nil {
		return u, fmt.Errorf("cpu %q: %w", m["cpu"], err)
	}
	mem, err := resource.ParseQuantity(m["memory"])
	if err != nil {
		return u, fmt.Errorf("memory %q: %w", m["memory"], err)
	}
	return usageQty{cpu: c.MilliValue(), mem: mem.Value()}, nil
}

// ParseNodeMetrics parses a metrics.k8s.io NodeMetricsList body into name -> usage.
func ParseNodeMetrics(raw []byte) (map[string]usageQty, error) {
	var l nodeMetricsList
	if err := json.Unmarshal(raw, &l); err != nil {
		return nil, err
	}
	out := map[string]usageQty{}
	for _, it := range l.Items {
		u, err := parseUsage(it.Usage)
		if err != nil {
			continue
		}
		out[it.Metadata.Name] = u
	}
	return out, nil
}

// ParsePodMetrics parses a PodMetricsList body into "ns/name" -> usage summed over containers.
func ParsePodMetrics(raw []byte) (map[string]usageQty, error) {
	var l podMetricsList
	if err := json.Unmarshal(raw, &l); err != nil {
		return nil, err
	}
	out := map[string]usageQty{}
	for _, it := range l.Items {
		var sum usageQty
		ok := len(it.Containers) > 0
		for _, c := range it.Containers {
			u, err := parseUsage(c.Usage)
			if err != nil {
				ok = false
				break
			}
			sum.cpu += u.cpu
			sum.mem += u.mem
		}
		if ok {
			out[it.Metadata.Namespace+"/"+it.Metadata.Name] = sum
		}
	}
	return out, nil
}

func countsTowardNode(p corev1.Pod) bool {
	return p.Spec.NodeName != "" && p.Status.Phase != corev1.PodSucceeded && p.Status.Phase != corev1.PodFailed
}

// BuildNodeResources joins Node objects, Pods and optional node metrics (nil = absent).
func BuildNodeResources(nodes []corev1.Node, pods []corev1.Pod, metrics map[string]usageQty) []NodeResource {
	counts := map[string]int{}
	for _, p := range pods {
		if countsTowardNode(p) {
			counts[p.Spec.NodeName]++
		}
	}
	out := make([]NodeResource, 0, len(nodes))
	for _, n := range nodes {
		r := NodeResource{
			Name:                     n.Name,
			CPUAllocatableMillicores: n.Status.Allocatable.Cpu().MilliValue(),
			MemAllocatableBytes:      n.Status.Allocatable.Memory().Value(),
			PodCount:                 counts[n.Name],
			PodCapacity:              n.Status.Capacity.Pods().Value(),
		}
		for _, c := range n.Status.Conditions {
			on := c.Status == corev1.ConditionTrue
			switch c.Type {
			case corev1.NodeReady:
				r.Conditions.Ready = on
			case corev1.NodeMemoryPressure:
				r.Conditions.MemoryPressure = on
			case corev1.NodeDiskPressure:
				r.Conditions.DiskPressure = on
			case corev1.NodePIDPressure:
				r.Conditions.PIDPressure = on
			}
		}
		if u, ok := metrics[n.Name]; ok {
			cpu, mem := u.cpu, u.mem
			r.CPUMillicores, r.MemBytes = &cpu, &mem
		}
		out = append(out, r)
	}
	return out
}

// BuildPodUsage joins Pod objects with optional pod metrics (nil = absent).
func BuildPodUsage(pods []corev1.Pod, metrics map[string]usageQty) []PodUsage {
	out := make([]PodUsage, 0, len(pods))
	for _, p := range pods {
		if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
			continue
		}
		var restarts int32
		for _, cs := range p.Status.ContainerStatuses {
			restarts += cs.RestartCount
		}
		pu := PodUsage{Namespace: p.Namespace, Name: p.Name, Node: p.Spec.NodeName, Restarts: restarts}
		if u, ok := metrics[p.Namespace+"/"+p.Name]; ok {
			cpu, mem := u.cpu, u.mem
			pu.CPUMillicores, pu.MemBytes = &cpu, &mem
		}
		out = append(out, pu)
		if len(out) >= MaxPodUsage {
			break
		}
	}
	return out
}

var errNoRESTClient = errors.New("no REST client")

func (r *ClientsetReader) rawMetrics(ctx context.Context, path string) ([]byte, error) {
	rc := r.Client.Discovery().RESTClient()
	if rc == nil {
		return nil, errNoRESTClient
	}
	return rc.Get().AbsPath(path).DoRaw(ctx)
}

// metrics returns nil map on any failure (absent, not zero).
func (r *ClientsetReader) metrics(ctx context.Context, path string, parse func([]byte) (map[string]usageQty, error)) map[string]usageQty {
	raw, err := r.rawMetrics(ctx, path)
	if err != nil {
		return nil
	}
	m, err := parse(raw)
	if err != nil {
		return nil
	}
	return m
}

func (r *ClientsetReader) ListNodeResources(ctx context.Context) ([]NodeResource, error) {
	nodes, err := r.Client.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	pods, err := r.Client.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	m := r.metrics(ctx, "/apis/metrics.k8s.io/v1beta1/nodes", ParseNodeMetrics)
	return BuildNodeResources(nodes.Items, pods.Items, m), nil
}

func (r *ClientsetReader) ListPodUsage(ctx context.Context) ([]PodUsage, error) {
	pods, err := r.Client.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	m := r.metrics(ctx, "/apis/metrics.k8s.io/v1beta1/pods", ParsePodMetrics)
	return BuildPodUsage(pods.Items, m), nil
}
