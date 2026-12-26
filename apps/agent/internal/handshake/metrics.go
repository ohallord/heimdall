package handshake

import (
	"context"
	"encoding/json"

	"github.com/heimdall-ops/heimdall/apps/agent/internal/vulns"
)

type MountMetric struct {
	Path        string  `json:"path"`
	Present     bool    `json:"present"`
	FSType      string  `json:"fsType,omitempty"`
	Device      string  `json:"device,omitempty"`
	TotalBytes  int64   `json:"totalBytes,omitempty"`
	UsedBytes   int64   `json:"usedBytes,omitempty"`
	UsedPercent float64 `json:"usedPercent,omitempty"`
}

type DiskMetric struct {
	MountPoint  string  `json:"mountPoint"`
	Device      string  `json:"device"`
	TotalBytes  int64   `json:"totalBytes"`
	UsedBytes   int64   `json:"usedBytes"`
	FreeBytes   int64   `json:"freeBytes"`
	UsedPercent float64 `json:"usedPercent"`
}

type ContainerMetric struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Image         string   `json:"image"`
	State         string   `json:"state"`
	Status        string   `json:"status"`
	RestartCount  int      `json:"restartCount"`
	ExitCode      *int     `json:"exitCode,omitempty"`
	OOMKilled     bool     `json:"oomKilled"`
	RestartLoop   bool     `json:"restartLoop"`
	CPUPercent    *float64 `json:"cpuPercent,omitempty"`
	MemUsageBytes *int64   `json:"memUsageBytes,omitempty"`
	MemLimitBytes *int64   `json:"memLimitBytes,omitempty"`
	MemPercent    *float64 `json:"memPercent,omitempty"`
	StartedAt     string   `json:"startedAt,omitempty"`
	FinishedAt    string   `json:"finishedAt,omitempty"`
}

type NetMetric struct {
	Iface   string `json:"iface"`
	RxBytes int64  `json:"rxBytes"`
	TxBytes int64  `json:"txBytes"`
}

type DiskIOMetric struct {
	Device     string `json:"device"`
	ReadBytes  int64  `json:"readBytes"`
	WriteBytes int64  `json:"writeBytes"`
	ReadOps    int64  `json:"readOps"`
	WriteOps   int64  `json:"writeOps"`
}

type TempMetric struct {
	Sensor  string  `json:"sensor"`
	Celsius float64 `json:"celsius"`
}

type GPUMetric struct {
	Index         int     `json:"index"`
	UUID          string  `json:"uuid,omitempty"`
	Name          string  `json:"name,omitempty"`
	UtilPercent   float64 `json:"utilPercent"`
	MemUsedBytes  int64   `json:"memUsedBytes"`
	MemTotalBytes int64   `json:"memTotalBytes"`
	TemperatureC  float64 `json:"temperatureC"`
	PowerW        float64 `json:"powerW"`
}

type TcpMetric struct {
	Established int `json:"established"`
	Listen      int `json:"listen"`
	TimeWait    int `json:"timeWait"`
}

type K8sNodeMetric struct {
	Name    string `json:"name"`
	Ready   bool   `json:"ready"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
}

type K8sPodProblemMetric struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Phase     string `json:"phase"`
	Reason    string `json:"reason,omitempty"`
	Restarts  int32  `json:"restarts"`
	Problem   string `json:"problem"`
}

type K8sPodConditionMetric struct {
	Type    string `json:"type"`
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
}

type K8sPodContainerMetric struct {
	Name     string `json:"name"`
	Image    string `json:"image,omitempty"`
	Ready    bool   `json:"ready"`
	Restarts int32  `json:"restarts"`
	State    string `json:"state,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

type K8sPodResourcesMetric struct {
	CPURequest string `json:"cpuRequest,omitempty"`
	CPULimit   string `json:"cpuLimit,omitempty"`
	MemRequest string `json:"memRequest,omitempty"`
	MemLimit   string `json:"memLimit,omitempty"`
}

type K8sPodEventMetric struct {
	Type          string `json:"type,omitempty"`
	Reason        string `json:"reason,omitempty"`
	Message       string `json:"message,omitempty"`
	Count         int32  `json:"count,omitempty"`
	LastTimestamp string `json:"lastTimestamp,omitempty"`
}

type K8sPodMetric struct {
	Namespace  string                   `json:"namespace"`
	Name       string                   `json:"name"`
	Phase      string                   `json:"phase"`
	Ready      string                   `json:"ready"`
	Restarts   int32                    `json:"restarts"`
	Reason     string                   `json:"reason,omitempty"`
	Healthy    bool                     `json:"healthy"`
	NodeName   string                   `json:"nodeName,omitempty"`
	CreatedAt  string                   `json:"createdAt,omitempty"`
	Conditions []K8sPodConditionMetric  `json:"conditions,omitempty"`
	Containers []K8sPodContainerMetric  `json:"containers,omitempty"`
	Resources  *K8sPodResourcesMetric   `json:"resources,omitempty"`
	Events     []K8sPodEventMetric      `json:"events,omitempty"`
	LogTail    string                   `json:"logTail,omitempty"`
}

type K8sDeploymentMetric struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Desired   int32  `json:"desired"`
	Ready     int32  `json:"ready"`
	Available int32  `json:"available"`
	Healthy   bool   `json:"healthy"`
}

type K8sServiceExposureMetric struct {
	Namespace         string   `json:"namespace"`
	Name              string   `json:"name"`
	Type              string   `json:"type"`
	ExternalIPs       []string `json:"externalIPs,omitempty"`
	NodePorts         []int32  `json:"nodePorts,omitempty"`
	LoadBalancerHosts []string `json:"loadBalancerHosts,omitempty"`
}

type K8sNetworkPolicySummary struct {
	NamespacesTotal         int      `json:"namespacesTotal"`
	NamespacesWithPolicy    int      `json:"namespacesWithPolicy"`
	NamespacesWithoutPolicy int      `json:"namespacesWithoutPolicy"`
	WithoutPolicy           []string `json:"withoutPolicy,omitempty"`
}

type K8sNodeConditionsMetric struct {
	Ready          bool `json:"ready"`
	MemoryPressure bool `json:"memoryPressure"`
	DiskPressure   bool `json:"diskPressure"`
	PIDPressure    bool `json:"pidPressure"`
}

// K8sNodeResourceMetric: usage fields are pointers and omitted when metrics.k8s.io is unavailable.
type K8sNodeResourceMetric struct {
	Name                     string                  `json:"name"`
	CPUMillicores            *int64                  `json:"cpuMillicores,omitempty"`
	MemBytes                 *int64                  `json:"memBytes,omitempty"`
	CPUAllocatableMillicores int64                   `json:"cpuAllocatableMillicores"`
	MemAllocatableBytes      int64                   `json:"memAllocatableBytes"`
	PodCount                 int                     `json:"podCount"`
	PodCapacity              int64                   `json:"podCapacity"`
	Conditions               K8sNodeConditionsMetric `json:"conditions"`
}

type K8sPodUsageMetric struct {
	Namespace     string `json:"namespace"`
	Name          string `json:"name"`
	Node          string `json:"node,omitempty"`
	CPUMillicores *int64 `json:"cpuMillicores,omitempty"`
	MemBytes      *int64 `json:"memBytes,omitempty"`
	Restarts      int32  `json:"restarts"`
}

type K8sClusterMetric struct {
	Enabled              bool                      `json:"enabled"`
	ClusterID            string                    `json:"clusterId"`
	APIServerReachable   bool                      `json:"apiServerReachable"`
	APIServerLatencyMs   float64                   `json:"apiServerLatencyMs"`
	APIServerError       string                    `json:"apiServerError,omitempty"`
	NodesTotal           int                       `json:"nodesTotal"`
	NodesReady           int                       `json:"nodesReady"`
	NodesNotReady        []K8sNodeMetric           `json:"nodesNotReady"`
	PodsPending          int                       `json:"podsPending"`
	PodsCrashLoop        int                       `json:"podsCrashLoop"`
	PodsTotal            int                       `json:"podsTotal"`
	PodProblems          []K8sPodProblemMetric     `json:"podProblems"`
	Pods                 []K8sPodMetric            `json:"pods"`
	DeploymentsTotal     int                       `json:"deploymentsTotal"`
	DeploymentsUnhealthy int                       `json:"deploymentsUnhealthy"`
	Deployments          []K8sDeploymentMetric     `json:"deployments"`
	ExposedServices      []K8sServiceExposureMetric `json:"exposedServices,omitempty"`
	NetworkPolicy        *K8sNetworkPolicySummary  `json:"networkPolicy,omitempty"`
	Nodes                []K8sNodeResourceMetric   `json:"nodes,omitempty"`
	PodUsage             []K8sPodUsageMetric       `json:"podUsage,omitempty"`
}

type MetricsPayload struct {
	AgentID          string            `json:"agentId"`
	ClusterID        string            `json:"clusterId,omitempty"`
	CollectedAt      string            `json:"collectedAt"`
	CPUPercent       float64           `json:"cpuPercent"`
	MemPercent       float64           `json:"memPercent"`
	MemUsedBytes     int64             `json:"memUsedBytes"`
	MemTotalBytes    int64             `json:"memTotalBytes"`
	Load1            float64           `json:"load1"`
	Load5            float64           `json:"load5"`
	Load15           float64           `json:"load15"`
	Disks            []DiskMetric      `json:"disks"`
	Mounts           []MountMetric     `json:"mounts"`
	ContainerRuntime string            `json:"containerRuntime,omitempty"`
	Containers       []ContainerMetric `json:"containers,omitempty"`
	K8sEnabled       bool              `json:"k8sEnabled"`

	// Phase 38 tier 2 host signals; all omitted when the host does not expose them.
	Net            []NetMetric    `json:"net,omitempty"`
	DiskIO         []DiskIOMetric `json:"diskIO,omitempty"`
	SwapUsedBytes  *int64         `json:"swapUsedBytes,omitempty"`
	SwapTotalBytes *int64         `json:"swapTotalBytes,omitempty"`
	UptimeSeconds  *float64       `json:"uptimeSeconds,omitempty"`
	ProcessCount   *int           `json:"processCount,omitempty"`
	TCPConnections *TcpMetric     `json:"tcpConnections,omitempty"`
	Temperatures   []TempMetric   `json:"temperatures,omitempty"`
	GPUs           []GPUMetric    `json:"gpus,omitempty"`
	Smart          []SmartDeviceMetric `json:"smart,omitempty"`
	Kubernetes       *K8sClusterMetric `json:"kubernetes,omitempty"`
}

// SmartDeviceMetric mirrors collect.SmartDevice for the wire payload.
type SmartDeviceMetric struct {
	Device  string `json:"device"`
	Model   string `json:"model,omitempty"`
	Serial  string `json:"serial,omitempty"`
	Passed       *bool    `json:"passed,omitempty"`
	TempC        *float64 `json:"tempC,omitempty"`
	PowerOnHours *int64   `json:"powerOnHours,omitempty"`
	WearPct            *float64 `json:"wearPct,omitempty"`
	ReallocatedSectors *int64   `json:"reallocatedSectors,omitempty"`
	NVMeCriticalWarning *int   `json:"nvmeCriticalWarning,omitempty"`
	NVMeMediaErrors     *int64 `json:"nvmeMediaErrors,omitempty"`
	NVMeErrLogEntries   *int64 `json:"nvmeErrLogEntries,omitempty"`
}

type MetricsResponse struct {
	Accepted   bool   `json:"accepted"`
	AgentID    string `json:"agentId"`
	LastSeenAt string `json:"lastSeenAt"`
	AlertsFired int   `json:"alertsFired"`
}

func (c *Client) IngestMetrics(payload MetricsPayload) (MetricsResponse, error) {
	var out MetricsResponse
	if err := c.postJSON("/api/v1/agents/metrics", payload, &out, 202, 200); err != nil {
		return MetricsResponse{}, err
	}
	return out, nil
}

type VulnsIngestPayload struct {
	AgentID     string          `json:"agentId"`
	TrivyReport json.RawMessage `json:"trivyReport,omitempty"`
	OsvReport   json.RawMessage `json:"osvReport,omitempty"`
	// ScanKind is "image" (default) or "host_posture".
	ScanKind string `json:"scanKind,omitempty"`
	// DroppedSeverities, for host_posture, are the severities trimmed from a whole-host
	// report ([] for none). The hub resolves findings absent from the report only when it
	// is set, so it must not be omitempty.
	DroppedSeverities []string `json:"droppedSeverities"`
	// UnreadablePaths are what that scan could not read; findings under them stay open.
	UnreadablePaths []string `json:"unreadablePaths"`
	// HostRuntime, for host_posture, is what the host was running at scan time.
	HostRuntime *vulns.HostRuntime `json:"hostRuntime,omitempty"`
}

type VulnsIngestResponse struct {
	Accepted bool           `json:"accepted"`
	AgentID  string         `json:"agentId"`
	Written  int            `json:"written"`
	BySource map[string]int `json:"bySource"`
}

func (c *Client) IngestVulns(agentID string, trivyReport json.RawMessage) error {
	return c.IngestVulnsScan(context.Background(), agentID, trivyReport, "image", nil, nil, nil)
}

func (c *Client) IngestVulnsScan(ctx context.Context, agentID string, trivyReport json.RawMessage, scanKind string, dropped, unreadable []string, runtime *vulns.HostRuntime) error {
	var out VulnsIngestResponse
	payload := VulnsIngestPayload{
		AgentID:     agentID,
		TrivyReport: trivyReport,
		ScanKind:    scanKind,

		DroppedSeverities: dropped,
		UnreadablePaths:   unreadable,
		HostRuntime:       runtime,
	}
	if err := c.postJSONContext(ctx, vulnsPath, payload, &out, 202, 200); err != nil {
		return err
	}
	return nil
}

type LogLinePayload struct {
	Source     string `json:"source"`
	Line       string `json:"line"`
	ObservedAt string `json:"observedAt,omitempty"`
}

type LogsIngestPayload struct {
	AgentID string           `json:"agentId"`
	Lines   []LogLinePayload `json:"lines"`
}

type LogsIngestResponse struct {
	Accepted    bool `json:"accepted"`
	Lines       int  `json:"lines"`
	Matches     int  `json:"matches"`
	AlertsFired int  `json:"alertsFired"`
}

func (c *Client) IngestLogs(agentID string, lines []LogLinePayload) (LogsIngestResponse, error) {
	var out LogsIngestResponse
	payload := LogsIngestPayload{AgentID: agentID, Lines: lines}
	if err := c.postJSON("/api/v1/agents/logs", payload, &out, 202, 200); err != nil {
		return LogsIngestResponse{}, err
	}
	return out, nil
}
