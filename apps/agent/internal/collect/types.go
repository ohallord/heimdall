package collect

import "time"

// HostSample is one scrape of host health signals.
type HostSample struct {
	CollectedAt   time.Time     `json:"collectedAt"`
	CPUPercent    float64       `json:"cpuPercent"`
	MemPercent    float64       `json:"memPercent"`
	MemUsedBytes  int64         `json:"memUsedBytes"`
	MemTotalBytes int64         `json:"memTotalBytes"`
	Load1         float64       `json:"load1"`
	Load5         float64       `json:"load5"`
	Load15        float64       `json:"load15"`
	Disks         []DiskSample  `json:"disks"`
	Mounts        []MountSample `json:"mounts"`

	// Tier 2 signals. All optional: absent when the host does not expose them.
	Net            []NetSample       `json:"net,omitempty"`
	DiskIO         []DiskIOSample    `json:"diskIO,omitempty"`
	SwapUsedBytes  *int64            `json:"swapUsedBytes,omitempty"`
	SwapTotalBytes *int64            `json:"swapTotalBytes,omitempty"`
	UptimeSeconds  *float64          `json:"uptimeSeconds,omitempty"`
	ProcessCount   *int              `json:"processCount,omitempty"`
	TCPConnections *TCPStats         `json:"tcpConnections,omitempty"`
	Temperatures   []TempSample      `json:"temperatures,omitempty"`
	Containers     []ContainerSample `json:"containers,omitempty"`
	GPUs           []GPUSample       `json:"gpus,omitempty"`
	Smart          []SmartDevice     `json:"smart,omitempty"`
}

// SmartDevice is one block device's S.M.A.R.T. health reading.
type SmartDevice struct {
	Device  string `json:"device"`
	Model   string `json:"model,omitempty"`
	Serial  string `json:"serial,omitempty"`
	// Passed is nil when SMART status was not available.
	Passed       *bool    `json:"passed,omitempty"`
	TempC        *float64 `json:"tempC,omitempty"`
	PowerOnHours *int64   `json:"powerOnHours,omitempty"`
	// WearPct is set for NVMe (percentage_used) or ATA attribute id 231.
	WearPct            *float64 `json:"wearPct,omitempty"`
	ReallocatedSectors *int64   `json:"reallocatedSectors,omitempty"`
	// NVMe-specific fields from the SMART health information log.
	NVMeCriticalWarning *int   `json:"nvmeCriticalWarning,omitempty"`
	NVMeMediaErrors     *int64 `json:"nvmeMediaErrors,omitempty"`
	NVMeErrLogEntries   *int64 `json:"nvmeErrLogEntries,omitempty"`
}

// GPUSample is one NVIDIA GPU reading from nvidia-smi.
type GPUSample struct {
	Index         int     `json:"index"`
	UUID          string  `json:"uuid,omitempty"`
	Name          string  `json:"name,omitempty"`
	UtilPercent   float64 `json:"utilPercent"`
	MemUsedBytes  int64   `json:"memUsedBytes"`
	MemTotalBytes int64   `json:"memTotalBytes"`
	TemperatureC  float64 `json:"temperatureC"`
	PowerW        float64 `json:"powerW"`
}

type DiskSample struct {
	MountPoint  string  `json:"mountPoint"`
	Device      string  `json:"device"`
	FSType      string  `json:"fsType,omitempty"`
	TotalBytes  int64   `json:"totalBytes"`
	UsedBytes   int64   `json:"usedBytes"`
	FreeBytes   int64   `json:"freeBytes"`
	UsedPercent float64 `json:"usedPercent"`
}

type MountSample struct {
	Path        string  `json:"path"`
	Present     bool    `json:"present"`
	FSType      string  `json:"fsType,omitempty"`
	Device      string  `json:"device,omitempty"`
	TotalBytes  int64   `json:"totalBytes,omitempty"`
	UsedBytes   int64   `json:"usedBytes,omitempty"`
	UsedPercent float64 `json:"usedPercent,omitempty"`
}
