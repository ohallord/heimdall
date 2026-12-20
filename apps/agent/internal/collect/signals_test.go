package collect

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func TestReadNet(t *testing.T) {
	got := readNet("testdata/proc")
	if len(got) != 1 || got[0].Iface != "eth0" || got[0].RxBytes != 123456789 || got[0].TxBytes != 987654321 {
		t.Fatalf("got %+v", got)
	}
	if readNet("testdata/missing") != nil {
		t.Fatal("expected nil")
	}
}

func TestReadDiskIO(t *testing.T) {
	got := readDiskIO("testdata/proc")
	names := map[string]DiskIOSample{}
	for _, d := range got {
		names[d.Device] = d
	}
	if len(got) != 3 || names["nvme0n1"].Device == "" || names["sda"].Device == "" || names["mmcblk0"].Device == "" {
		t.Fatalf("got %+v", got)
	}
	n := names["nvme0n1"]
	if n.ReadOps != 100 || n.WriteOps != 200 || n.ReadBytes != 2000*512 || n.WriteBytes != 4000*512 {
		t.Fatalf("nvme %+v", n)
	}
}

func TestReadSwap(t *testing.T) {
	used, total := readSwap("testdata/proc")
	if used == nil || total == nil || *total != 2097152*1024 || *used != 1048576*1024 {
		t.Fatalf("%v %v", used, total)
	}
	u, tt := readSwap("testdata/missing")
	if u != nil || tt != nil {
		t.Fatal("expected nil")
	}
}

func TestReadUptime(t *testing.T) {
	v := readUptime("testdata/proc")
	if v == nil || *v != 12345.67 {
		t.Fatalf("%v", v)
	}
	if readUptime("testdata/missing") != nil {
		t.Fatal("expected nil")
	}
}

func TestReadProcessCount(t *testing.T) {
	v := readProcessCount("testdata/proc")
	if v == nil || *v != 2 {
		t.Fatalf("%v", v)
	}
	if readProcessCount("testdata/missing") != nil {
		t.Fatal("expected nil")
	}
}

func TestReadTCP(t *testing.T) {
	v := readTCP("testdata/proc")
	if v == nil || v.Established != 3 || v.Listen != 2 || v.TimeWait != 1 {
		t.Fatalf("%+v", v)
	}
	if readTCP("testdata/missing") != nil {
		t.Fatal("expected nil")
	}
}

func TestReadTemperatures(t *testing.T) {
	got := readTemperatures("testdata/sys")
	m := map[string]float64{}
	for _, s := range got {
		m[s.Sensor] = s.Celsius
	}
	if len(got) != 3 || m["Package id 0"] != 45 || m["coretemp temp2"] != 41.5 || m["nvme temp1"] != 38 {
		t.Fatalf("%+v", got)
	}
	if readTemperatures("testdata/missing") != nil {
		t.Fatal("expected nil")
	}
}

func TestReadContainers(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "d.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Skip(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/containers/json", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`[{"Id":"abc123","Names":["/web"]}]`))
	})
	mux.HandleFunc("/containers/abc123/stats", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"cpu_stats":{"cpu_usage":{"total_usage":300},"system_cpu_usage":2000,"online_cpus":2},
"precpu_stats":{"cpu_usage":{"total_usage":100},"system_cpu_usage":1000},
"memory_stats":{"usage":1000,"limit":4000,"stats":{"inactive_file":200}}}`))
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(l)
	defer srv.Close()

	got := readContainers(sock)
	if len(got) != 1 {
		t.Fatalf("%+v", got)
	}
	c := got[0]
	if c.ID != "abc123" || c.Name != "web" || c.CPUPercent != 40 || c.MemUsedBytes != 800 || c.MemLimitBytes != 4000 {
		t.Fatalf("%+v", c)
	}
	if readContainers(filepath.Join(t.TempDir(), "nope.sock")) != nil {
		t.Fatal("expected nil")
	}
}

func TestSignalFieldsOmittedWhenAbsent(t *testing.T) {
	raw, _ := json.Marshal(HostSample{})
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	for _, k := range []string{"net", "diskIO", "swapUsedBytes", "swapTotalBytes", "uptimeSeconds", "processCount", "tcpConnections", "temperatures", "containers"} {
		if _, ok := m[k]; ok {
			t.Fatalf("%s present", k)
		}
	}
	_ = os.Stdout
}
