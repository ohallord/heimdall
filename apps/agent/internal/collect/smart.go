package collect

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const smartctlBin = "/usr/sbin/smartctl"
const smartctlTimeout = 5 * time.Second
const smartCacheTTL = 10 * time.Minute

// SmartCommandRunner is the same injection point as CommandRunner for nvidia-smi.
type SmartCommandRunner func(name string, args ...string) ([]byte, error)

func defaultSmartRunner(name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), smartctlTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	return out, err
}

// smartCache holds the last scan result so normal scrapes don't hammer the
// kernel with SMART queries. The cache is per-process (agent lifetime).
var smartCache struct {
	sync.Mutex
	devices []SmartDevice
	fetchedAt time.Time
}

// readSmart collects S.M.A.R.T. data for all block devices. If the binary is
// missing or the caller is unprivileged, it returns nil silently so k8s agents
// (no smartctl, no /dev access) produce no data.
func readSmart(run SmartCommandRunner) []SmartDevice {
	if run == nil {
		run = defaultSmartRunner
	}

	smartCache.Lock()
	defer smartCache.Unlock()
	if time.Since(smartCache.fetchedAt) < smartCacheTTL {
		return smartCache.devices
	}

	devices := scanSmartDevices(run)
	smartCache.devices = devices
	smartCache.fetchedAt = time.Now()
	return devices
}

// resetSmartCache clears the in-process cache; used by tests.
func resetSmartCache() {
	smartCache.Lock()
	smartCache.devices = nil
	smartCache.fetchedAt = time.Time{}
	smartCache.Unlock()
}

// scanSmartDevices enumerates devices and collects SMART data for each one.
func scanSmartDevices(run SmartCommandRunner) []SmartDevice {
	entries := enumerateSmartDevices(run)
	if len(entries) == 0 {
		return nil
	}
	var out []SmartDevice
	for _, e := range entries {
		dev, ok := collectSmartDevice(run, e.name, e.devType)
		if ok {
			out = append(out, dev)
		}
	}
	return out
}

type smartEntry struct {
	name    string
	devType string
}

// enumerateSmartDevices tries `smartctl --scan --json` first; on failure falls
// back to glob. Loop/ram/dm devices are skipped.
func enumerateSmartDevices(run SmartCommandRunner) []smartEntry {
	out, err := run(smartctlBin, "--scan", "--json")
	if err == nil && len(out) > 0 {
		return parseSmartScan(out)
	}
	// Fallback: glob block devices
	return globSmartDevices()
}

func parseSmartScan(data []byte) []smartEntry {
	var v map[string]any
	if err := json.Unmarshal(data, &v); err != nil {
		return nil
	}
	raw, _ := v["devices"]
	devList, _ := raw.([]any)
	var out []smartEntry
	for _, item := range devList {
		m, _ := item.(map[string]any)
		if m == nil {
			continue
		}
		name, _ := m["name"].(string)
		devType, _ := m["type"].(string)
		if name == "" {
			continue
		}
		if skipSmartDevice(name, devType) {
			continue
		}
		if devType == "" || devType == "auto" {
			devType = guessDevType(name)
		}
		out = append(out, smartEntry{name: name, devType: devType})
	}
	return out
}

func globSmartDevices() []smartEntry {
	var out []smartEntry
	patterns := []struct {
		glob    string
		devType string
	}{
		{"/dev/sd[a-z]", "sat"},
		{"/dev/sd[a-z][a-z]", "sat"},
		{"/dev/nvme[0-9]n[0-9]", "nvme"},
		{"/dev/nvme[0-9][0-9]n[0-9]", "nvme"},
	}
	seen := make(map[string]bool)
	for _, p := range patterns {
		matches, err := filepath.Glob(p.glob)
		if err != nil {
			continue
		}
		for _, m := range matches {
			if !seen[m] && !skipSmartDevice(m, "") {
				seen[m] = true
				out = append(out, smartEntry{name: m, devType: p.devType})
			}
		}
	}
	return out
}

func skipSmartDevice(name, devType string) bool {
	base := filepath.Base(name)
	if strings.HasPrefix(base, "loop") || strings.HasPrefix(base, "ram") ||
		strings.HasPrefix(base, "dm-") {
		return true
	}
	if devType == "loop" {
		return true
	}
	return false
}

func guessDevType(name string) string {
	base := filepath.Base(name)
	if strings.HasPrefix(base, "nvme") {
		return "nvme"
	}
	return "sat"
}

// collectSmartDevice runs smartctl for one device and parses the result.
// smartctl's exit code is a bitmask: bits 0-1 indicate CLI/open errors, while
// bits 2-7 indicate SMART status warnings or failures even when valid JSON is
// printed. Accept output whenever bits 0-1 are clear and stdout is non-empty.
func collectSmartDevice(run SmartCommandRunner, name, devType string) (SmartDevice, bool) {
	// smartctl --scan reports SATA drives as type "scsi", which strips ATA
	// SMART attributes if passed via -d scsi. Omit -d for scsi/auto so smartctl
	// auto-detects SAT/ATA/NVMe.
	var args []string
	if devType == "" || devType == "auto" || devType == "scsi" {
		args = []string{"-a", "-j", name}
	} else {
		args = []string{"-a", "-j", "-d", devType, name}
	}
	out, err := run(smartctlBin, args...)
	if len(out) == 0 {
		return SmartDevice{}, false
	}
	if err != nil {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || (exitErr.ExitCode()&0x03) != 0 {
			return SmartDevice{}, false
		}
	}
	return parseSmartDevice(name, out)
}

func parseSmartDevice(devName string, data []byte) (SmartDevice, bool) {
	var v map[string]any
	if err := json.Unmarshal(data, &v); err != nil {
		return SmartDevice{}, false
	}
	d := SmartDevice{Device: devName}

	// Model: model_name > model_number > vendor+" "+product
	if s := strField(v, "model_name"); s != "" {
		d.Model = s
	} else if s := strField(v, "model_number"); s != "" {
		d.Model = s
	} else {
		vendor := strField(v, "vendor")
		product := strField(v, "product")
		d.Model = strings.TrimSpace(vendor + " " + product)
	}

	d.Serial = strField(v, "serial_number")

	// SMART status — absent means unknown (nil pointer), not failed
	if ss, ok := v["smart_status"].(map[string]any); ok {
		if passed, ok := ss["passed"].(bool); ok {
			d.Passed = &passed
		}
	}

	// Temperature — smartctl ≥7.3 puts it in temperature.current (Celsius)
	if tempMap, ok := v["temperature"].(map[string]any); ok {
		if c, ok := numField(tempMap, "current"); ok {
			t := c
			if t > 200 {
				t -= 273 // Kelvin → Celsius
			}
			d.TempC = &t
		}
	}

	// Power-on hours
	if ponMap, ok := v["power_on_time"].(map[string]any); ok {
		if h, ok := numField(ponMap, "hours"); ok {
			hi := int64(h)
			d.PowerOnHours = &hi
		}
	}

	// NVMe log
	if nvme, ok := v["nvme_smart_health_information_log"].(map[string]any); ok {
		if cw, ok := numField(nvme, "critical_warning"); ok {
			cwi := int(cw)
			d.NVMeCriticalWarning = &cwi
		}
		if pu, ok := numField(nvme, "percentage_used"); ok {
			pct := pu
			d.WearPct = &pct
		}
		if me, ok := numField(nvme, "media_errors"); ok {
			mei := int64(me)
			d.NVMeMediaErrors = &mei
		}
		if nel, ok := numField(nvme, "num_err_log_entries"); ok {
			neli := int64(nel)
			d.NVMeErrLogEntries = &neli
		}
		// NVMe temp from log (Kelvin) overrides top-level if not already set
		if d.TempC == nil {
			if t, ok := numField(nvme, "temperature"); ok && t > 0 {
				c := t
				if c > 200 {
					c -= 273
				}
				d.TempC = &c
			}
		}
	}

	// ATA attributes: id 5 (reallocated sectors), id 231 (SSD life left → wear)
	if attrs, ok := v["ata_smart_attributes"].(map[string]any); ok {
		if table, ok := attrs["table"].([]any); ok {
			for _, row := range table {
				m, _ := row.(map[string]any)
				if m == nil {
					continue
				}
				id, _ := numField(m, "id")
				rawMap, _ := m["raw"].(map[string]any)
				if rawMap == nil {
					continue
				}
				rawVal, hasRaw := numField(rawMap, "value")
				if !hasRaw {
					continue
				}
				switch int(id) {
				case 5: // Reallocated_Sector_Ct
					ri := int64(rawVal)
					d.ReallocatedSectors = &ri
				case 231: // SSD_Life_Left; raw = % remaining
					if rawVal >= 0 && rawVal <= 100 {
						wear := 100 - rawVal
						d.WearPct = &wear
					}
				}
			}
		}
	}

	return d, true
}

// strField reads a string field from a map[string]any.
func strField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return strings.TrimSpace(s)
}

// numField reads a numeric field (any JSON number type) from a map[string]any.
func numField(m map[string]any, key string) (float64, bool) {
	v, ok := m[key]
	if !ok {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	}
	return 0, false
}
