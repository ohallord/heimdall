package collect

import (
	"fmt"
	"os"
	"testing"
)

// runFixture returns a CommandRunner that returns the named testdata file for
// per-device queries and optionally a scan file for --scan.
func smartFixtureRunner(scanFile string, deviceFiles map[string]string) SmartCommandRunner {
	return func(name string, args ...string) ([]byte, error) {
		// --scan --json
		if len(args) >= 2 && args[0] == "--scan" {
			if scanFile == "" {
				return nil, fmt.Errorf("no scan fixture")
			}
			return os.ReadFile("testdata/" + scanFile)
		}
		// -j -d <type> <device>
		for _, a := range args {
			for dev, file := range deviceFiles {
				if a == dev {
					return os.ReadFile("testdata/" + file)
				}
			}
		}
		return nil, fmt.Errorf("no fixture for %v", args)
	}
}

func TestParseSATADevice(t *testing.T) {
	data, err := os.ReadFile("testdata/smartctl_sata.json")
	if err != nil {
		t.Fatal(err)
	}
	d, ok := parseSmartDevice("/dev/sda", data)
	if !ok {
		t.Fatal("parse returned false")
	}
	if d.Device != "/dev/sda" {
		t.Errorf("device: %q", d.Device)
	}
	if d.Model != "WDC WD40EFRX-68N32N0" {
		t.Errorf("model: %q", d.Model)
	}
	if d.Serial != "FAKESN001" {
		t.Errorf("serial: %q", d.Serial)
	}
	if d.Passed == nil || !*d.Passed {
		t.Errorf("passed: %v", d.Passed)
	}
	if d.TempC == nil || *d.TempC != 36 {
		t.Errorf("tempC: %v", d.TempC)
	}
	if d.PowerOnHours == nil || *d.PowerOnHours != 24501 {
		t.Errorf("powerOnHours: %v", d.PowerOnHours)
	}
	if d.ReallocatedSectors == nil || *d.ReallocatedSectors != 0 {
		t.Errorf("reallocatedSectors: %v", d.ReallocatedSectors)
	}
	// Attribute 231: raw=95 → wearPct = 100-95 = 5
	if d.WearPct == nil || *d.WearPct != 5 {
		t.Errorf("wearPct: %v", d.WearPct)
	}
}

func TestParseSATAFailedDevice(t *testing.T) {
	data, err := os.ReadFile("testdata/smartctl_sata_failed.json")
	if err != nil {
		t.Fatal(err)
	}
	d, ok := parseSmartDevice("/dev/sdb", data)
	if !ok {
		t.Fatal("parse returned false")
	}
	if d.Passed == nil || *d.Passed {
		t.Errorf("expected passed=false, got %v", d.Passed)
	}
	if d.ReallocatedSectors == nil || *d.ReallocatedSectors != 7 {
		t.Errorf("reallocatedSectors: %v", d.ReallocatedSectors)
	}
}

func TestParseNVMeDevice(t *testing.T) {
	data, err := os.ReadFile("testdata/smartctl_nvme.json")
	if err != nil {
		t.Fatal(err)
	}
	d, ok := parseSmartDevice("/dev/nvme0n1", data)
	if !ok {
		t.Fatal("parse returned false")
	}
	if d.Model != "Samsung SSD 990 PRO 2TB" {
		t.Errorf("model: %q", d.Model)
	}
	if d.Serial != "FAKENVME001" {
		t.Errorf("serial: %q", d.Serial)
	}
	if d.Passed == nil || !*d.Passed {
		t.Errorf("passed: %v", d.Passed)
	}
	// Kelvin 310 → 310-273 = 37°C
	if d.TempC == nil || *d.TempC != 37 {
		t.Errorf("tempC: got %v, want 37", d.TempC)
	}
	if d.WearPct == nil || *d.WearPct != 3 {
		t.Errorf("wearPct: %v", d.WearPct)
	}
	if d.NVMeCriticalWarning == nil || *d.NVMeCriticalWarning != 0 {
		t.Errorf("criticalWarning: %v", d.NVMeCriticalWarning)
	}
	if d.NVMeMediaErrors == nil || *d.NVMeMediaErrors != 0 {
		t.Errorf("mediaErrors: %v", d.NVMeMediaErrors)
	}
}

func TestParseNVMeWarnDevice(t *testing.T) {
	data, err := os.ReadFile("testdata/smartctl_nvme_warn.json")
	if err != nil {
		t.Fatal(err)
	}
	d, ok := parseSmartDevice("/dev/nvme1n1", data)
	if !ok {
		t.Fatal("parse returned false")
	}
	if d.Passed == nil || *d.Passed {
		t.Errorf("expected passed=false, got %v", d.Passed)
	}
	// Kelvin 328 → 55°C
	if d.TempC == nil || *d.TempC != 55 {
		t.Errorf("tempC: got %v, want 55", d.TempC)
	}
	if d.NVMeCriticalWarning == nil || *d.NVMeCriticalWarning != 1 {
		t.Errorf("criticalWarning: %v", d.NVMeCriticalWarning)
	}
	if d.NVMeMediaErrors == nil || *d.NVMeMediaErrors != 5 {
		t.Errorf("mediaErrors: %v", d.NVMeMediaErrors)
	}
	if d.WearPct == nil || *d.WearPct != 12 {
		t.Errorf("wearPct: %v", d.WearPct)
	}
}

func TestSmartMissingBinaryReturnsNil(t *testing.T) {
	run := func(string, ...string) ([]byte, error) {
		return nil, os.ErrNotExist
	}
	resetSmartCache()
	got := readSmart(run)
	if got != nil {
		t.Fatalf("expected nil, got %+v", got)
	}
}

func TestSmartOneDeviceFailingOthersKept(t *testing.T) {
	resetSmartCache()
	// Scan returns two devices; sdb fails, sda succeeds.
	run := smartFixtureRunner("smartctl_scan.json", map[string]string{
		"/dev/sda":    "smartctl_sata.json",
		"/dev/nvme0":  "smartctl_nvme.json",
		// /dev/sdb missing → error → skipped
	})
	got := readSmart(run)
	// sda and nvme0 should be present, sdb absent, loop0 skipped
	for _, d := range got {
		if d.Device == "/dev/sdb" {
			t.Fatalf("sdb should have been skipped (no fixture)")
		}
		if d.Device == "/dev/loop0" {
			t.Fatalf("loop device should be skipped")
		}
	}
	found := 0
	for _, d := range got {
		if d.Device == "/dev/sda" || d.Device == "/dev/nvme0" {
			found++
		}
	}
	if found != 2 {
		t.Fatalf("expected 2 devices (sda, nvme0), got %v", got)
	}
}

func TestSmartCacheIsReused(t *testing.T) {
	resetSmartCache()
	calls := 0
	run := func(name string, args ...string) ([]byte, error) {
		calls++
		return nil, fmt.Errorf("no devices")
	}
	readSmart(run) // fills cache (nil)
	callsAfterFirst := calls
	readSmart(run) // should reuse cache
	if calls != callsAfterFirst {
		t.Fatalf("cache not reused: calls went from %d to %d", callsAfterFirst, calls)
	}
}

func TestSmartScanIgnoresLoopDevice(t *testing.T) {
	data, _ := os.ReadFile("testdata/smartctl_scan.json")
	entries := parseSmartScan(data)
	for _, e := range entries {
		if e.name == "/dev/loop0" {
			t.Fatalf("loop0 should be filtered out by parseSmartScan")
		}
	}
}

func TestSmartMissingStatusIsNil(t *testing.T) {
	// A device JSON without smart_status should return Passed==nil (not false).
	jsonNoStatus := []byte(`{
		"device": {"name": "/dev/sdc", "type": "sat"},
		"model_name": "TestModel",
		"serial_number": "FAKESN003"
	}`)
	d, ok := parseSmartDevice("/dev/sdc", jsonNoStatus)
	if !ok {
		t.Fatal("parse returned false for minimal device")
	}
	if d.Passed != nil {
		t.Fatalf("Passed should be nil when smart_status absent, got %v", *d.Passed)
	}
}
