package collect

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ContainerSample is one running container's resource use.
type ContainerSample struct {
	ID            string  `json:"id"`
	Name          string  `json:"name"`
	CPUPercent    float64 `json:"cpuPercent"`
	MemUsedBytes  int64   `json:"memUsedBytes"`
	MemLimitBytes int64   `json:"memLimitBytes"`
}

type dockerStats struct {
	CPU struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		System uint64 `json:"system_cpu_usage"`
		Online int    `json:"online_cpus"`
	} `json:"cpu_stats"`
	PreCPU struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		System uint64 `json:"system_cpu_usage"`
	} `json:"precpu_stats"`
	Memory struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
}

func readContainers(socket string) []ContainerSample {
	if socket == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", socket)
		},
	}}
	var list []struct {
		ID    string   `json:"Id"`
		Names []string `json:"Names"`
	}
	if err := dockerGet(ctx, client, "/containers/json", &list); err != nil || len(list) == 0 {
		return nil
	}
	results := make([]*ContainerSample, len(list))
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, c := range list {
		wg.Add(1)
		go func(i int, id string, names []string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			var st dockerStats
			if err := dockerGet(ctx, client, "/containers/"+id+"/stats?stream=false", &st); err != nil {
				return
			}
			name := id
			if len(names) > 0 {
				name = strings.TrimPrefix(names[0], "/")
			}
			used := st.Memory.Usage
			sub := st.Memory.Stats["inactive_file"]
			if sub == 0 {
				sub = st.Memory.Stats["cache"]
			}
			if sub <= used {
				used -= sub
			}
			cpu := 0.0
			if st.CPU.Usage.Total >= st.PreCPU.Usage.Total && st.CPU.System > st.PreCPU.System {
				cpus := st.CPU.Online
				if cpus <= 0 {
					cpus = 1
				}
				cpu = float64(st.CPU.Usage.Total-st.PreCPU.Usage.Total) / float64(st.CPU.System-st.PreCPU.System) * float64(cpus) * 100
			}
			results[i] = &ContainerSample{ID: id, Name: name, CPUPercent: round1(cpu), MemUsedBytes: int64(used), MemLimitBytes: int64(st.Memory.Limit)}
		}(i, c.ID, c.Names)
	}
	wg.Wait()
	var out []ContainerSample
	for _, r := range results {
		if r != nil {
			out = append(out, *r)
		}
	}
	return out
}

func dockerGet(ctx context.Context, client *http.Client, path string, v any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return http.ErrNotSupported
	}
	return json.NewDecoder(resp.Body).Decode(v)
}
