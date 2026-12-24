package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/mostlygeek/llama-swap/internal/config"
	"github.com/mostlygeek/llama-swap/internal/store"
)

// TestServer_FleetHistory_SamplerAndEndpoint runs one sampler round against
// a live and a dead peer, then reads the readings back through the
// endpoint: gauge folding, the dead peer's downtime row, the tier switch
// and window validation.
func TestServer_FleetHistory_SamplerAndEndpoint(t *testing.T) {
	live := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/metrics/stats":
			_, _ = w.Write([]byte(`{"total_requests":42,"total_http_errors":3,
				"models":[{"avg_gen_speed":20},{"avg_gen_speed":40},{"tokens_per_second":-1}]}`))
		case "/api/performance":
			_, _ = w.Write([]byte(`{"enabled":true,
				"sys_stats":[{"timestamp":"2026-01-01T00:00:00Z","cpu_util_per_core":[10],"mem_total_mb":16384,"mem_used_mb":8192,"disk_total_mb":512000,"disk_free_mb":102400},
				             {"timestamp":"2026-01-01T00:01:00Z","cpu_util_per_core":[90],"mem_total_mb":16384,"mem_used_mb":4096,"disk_total_mb":512000,"disk_free_mb":204800}],
				"gpu_stats":[{"timestamp":"2026-01-01T00:00:00Z","gpu_util_pct":10,"mem_used_mb":100,"mem_total_mb":1000,"temp_c":44},
				            {"timestamp":"2026-01-01T00:01:00Z","gpu_util_pct":30,"mem_used_mb":2048,"mem_total_mb":24576,"temp_c":60},
				            {"timestamp":"2026-01-01T00:01:00Z","gpu_util_pct":50,"mem_used_mb":1024,"mem_total_mb":24576,"temp_c":0}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer live.Close()

	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := dead.URL
	dead.Close()

	cfg := fleetConfig(t, map[string]config.PeerConfig{
		"a-live": {Proxy: live.URL, ApiKey: "peer-key"},
		"z-dead": {Proxy: deadURL},
	})
	s := newTestServerWithConfig(cfg, newStubRouter(nil, ""), newStubRouter(nil, ""))

	s.fleetHistoryRound(context.Background())

	end := time.Now().Add(time.Minute)
	hist, err := s.store.FleetHistory().History(context.Background(), store.FleetHistoryQuery{
		Start: end.Add(-2 * time.Hour), End: end, Tier: "raw",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hist.Peers) != 2 {
		t.Fatalf("peers = %d, want 2", len(hist.Peers))
	}
	byID := map[string]store.FleetPeerHistory{}
	for _, p := range hist.Peers {
		byID[p.PeerID] = p
	}
	liveHist, ok := byID["a-live"]
	if !ok || len(liveHist.Samples) != 1 {
		t.Fatalf("live peer history = %+v", liveHist)
	}
	// Latest-tick folding: sys 4096/16384 MB -> 25%; GPU mem sums across
	// the tick's two GPUs (3072/49152 MB -> 6.25%); temp averages over the
	// GPUs that report one (60, unreported 0 excluded); decode is the mean
	// of the reported model speeds (20, 40).
	pt := liveHist.Samples[0]
	if !pt.Live || pt.TempC != 60 || pt.GPUUtil != 40 || pt.DecodeTPS != 30 {
		t.Fatalf("live point = %+v", pt)
	}
	if pt.MemPct != 25 || pt.VRAMPct != 3072.0/49152.0*100 {
		t.Fatalf("live memory pct = %v/%v", pt.MemPct, pt.VRAMPct)
	}
	if pt.ReqPerMin != 0 || pt.ErrPerMin != 0 {
		t.Fatalf("live rates = %v/%v, want 0/0 (peer's first ever sample has no counter baseline)", pt.ReqPerMin, pt.ErrPerMin)
	}
	deadHist, ok := byID["z-dead"]
	if !ok || len(deadHist.Samples) != 1 || deadHist.Samples[0].Live {
		t.Fatalf("dead peer history = %+v", deadHist)
	}

	// ── endpoint ──
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/fleet/history?window=1h", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d body=%q", w.Code, w.Body.String())
	}
	var got store.FleetHistoryResult
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.BucketSeconds != 60 || len(got.Peers) != 2 {
		t.Fatalf("raw window = %+v", got)
	}

	w = httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/fleet/history?window=30d", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d body=%q", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.BucketSeconds != 900 {
		t.Fatalf("30d bucket seconds = %d, want 900", got.BucketSeconds)
	}

	for _, bad := range []string{"", "window=2h", "window=nonsense"} {
		w = httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/fleet/history?"+bad, nil))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("query %q: status = %d, want 400", bad, w.Code)
		}
	}
}
