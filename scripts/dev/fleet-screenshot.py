#!/usr/bin/env python3
"""Screenshot the /fleet page with mock data for design review.

Usage: python3 scripts/dev/fleet-screenshot.py --url http://127.0.0.1:8081 [--out /tmp/opencode/fleet.png] [--theme dark]
"""

import argparse
import json

from playwright.sync_api import sync_playwright

MOCK_FLEET = {
    "fetched_at": "2026-12-24T12:00:00Z",
    "peers": [
        {
            "id": "box-a", "status": "live", "kind": "llama-swap", "version": "v1.2.3 (abcdef1)",
            "url": "http://10.0.0.12:8080",
            "models": ["model_a", "model_b", "embedder"],
            "performance": {"enabled": True,
                "sys_stats": [
                    {"timestamp": "2026-01-01T00:00:00Z", "cpu_util_per_core": [10, 30], "mem_total_mb": 16384, "mem_used_mb": 4096, "disk_total_mb": 512000, "disk_free_mb": 102400},
                    {"timestamp": "2026-01-01T00:00:10Z", "cpu_util_per_core": [50, 70], "mem_total_mb": 16384, "mem_used_mb": 6144, "disk_total_mb": 512000, "disk_free_mb": 102400},
                ],
                "gpu_stats": [
                    {"timestamp": "2026-01-01T00:00:00Z", "gpu_util_pct": 10, "mem_used_mb": 2048, "mem_total_mb": 24576, "temp_c": 48},
                    {"timestamp": "2026-01-01T00:00:00Z", "gpu_util_pct": 30, "mem_used_mb": 1024, "mem_total_mb": 24576, "temp_c": 0},
                    {"timestamp": "2026-01-01T00:00:10Z", "gpu_util_pct": 65, "mem_used_mb": 4096, "mem_total_mb": 24576, "temp_c": 62},
                    {"timestamp": "2026-01-01T00:00:10Z", "gpu_util_pct": 45, "mem_used_mb": 2048, "mem_total_mb": 24576, "temp_c": 70},
                ]},
            "loaded_models": [{"model": "model_a", "state": "loaded"}],
            "stats": {"total_requests": 6234, "total_input_tokens": 43700000, "total_output_tokens": 2100000, "total_cache_tokens": 267400000,
                      "models": [{"model": "model_a", "avg_gen_speed": 41.3}]},
        },
        {
            "id": "gpu-box", "status": "live", "kind": "llama-swap", "version": "v1.2.3 (abcdef1)",
            "url": "http://10.0.0.20:8080",
            "models": ["gpt-oss-20b"],
            "performance": {"enabled": True,
                "sys_stats": [
                    {"timestamp": "2026-01-01T00:00:00Z", "cpu_util_per_core": [33], "mem_total_mb": 65536, "mem_used_mb": 20000, "disk_total_mb": 915000, "disk_free_mb": 300000},
                    {"timestamp": "2026-01-01T00:00:10Z", "cpu_util_per_core": [61], "mem_total_mb": 65536, "mem_used_mb": 28000, "disk_total_mb": 915000, "disk_free_mb": 300000},
                ],
                "gpu_stats": [
                    {"timestamp": "2026-01-01T00:00:00Z", "gpu_util_pct": 80, "mem_used_mb": 30000, "mem_total_mb": 49140, "temp_c": 74},
                    {"timestamp": "2026-01-01T00:00:10Z", "gpu_util_pct": 95, "mem_used_mb": 34000, "mem_total_mb": 49140, "temp_c": 79},
                ]},
            "loaded_models": [{"model": "gpt-oss-20b", "state": "loaded"}, {"model": "embedder", "state": "loaded"}],
            "stats": {"total_requests": 991, "total_input_tokens": 5600000, "total_output_tokens": 880000, "total_cache_tokens": 4100000,
                      "models": [{"model": "gpt-oss-20b", "avg_gen_speed": 55.2}]},
        },
        {
            "id": "spark-box", "status": "live", "kind": "llama-swap", "version": "v1.2.3 (abcdef1)",
            "url": "http://10.0.0.30:8080",
            "models": ["gb10-model"],
            "performance": {"enabled": True,
                "sys_stats": [
                    {"timestamp": "2026-01-01T00:00:00Z", "cpu_util_per_core": [20], "mem_total_mb": 131072, "mem_used_mb": 40000, "disk_total_mb": 1024000, "disk_free_mb": 900000},
                    {"timestamp": "2026-01-01T00:00:10Z", "cpu_util_per_core": [60], "mem_total_mb": 131072, "mem_used_mb": 60000, "disk_total_mb": 1024000, "disk_free_mb": 890000},
                ],
                "gpu_stats": [
                    {"timestamp": "2026-01-01T00:00:00Z", "gpu_util_pct": 15, "mem_used_mb": 40000, "mem_total_mb": 131072, "temp_c": 44},
                    {"timestamp": "2026-01-01T00:00:10Z", "gpu_util_pct": 75, "mem_used_mb": 60000, "mem_total_mb": 131072, "temp_c": 50},
                ]},
            "loaded_models": [],
            "stats": {"total_requests": 12, "total_input_tokens": 50000, "total_output_tokens": 20000, "total_cache_tokens": 0},
        },
        {"id": "nas-box", "status": "upstream", "url": "http://10.0.0.40:9000", "models": ["relay/model"]},
        {"id": "dead-box", "status": "unreachable", "error": "dial tcp 10.0.0.99:8080: connect: connection refused", "url": "http://10.0.0.99:8080"},
    ],
}

MOCK_HISTORY = {
    "start": 1000, "end": 100000, "bucket_seconds": 60,
    "peers": [
        {"id": "box-a", "samples": [
            {"ts": 1000 + i * 600, "live": True, "temp_c": 55 + (i % 7) * 3, "gpu_util": 30 + (i * 7) % 50, "mem_pct": 35 + (i % 5) * 4,
             "vram_pct": 20 + (i % 6) * 3, "decode_tps": 35 + (i % 9), "req_per_min": 6 + (i % 5), "err_per_min": i % 3}
            for i in range(30)]},
        {"id": "gpu-box", "samples": [
            {"ts": 1000 + i * 600, "live": True, "temp_c": 68 + (i % 4) * 2, "gpu_util": 60 + (i * 3) % 35, "mem_pct": 55, "vram_pct": 65,
             "decode_tps": 50 + (i % 6), "req_per_min": 3, "err_per_min": 0}
            for i in range(30)]},
    ],
}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8081")
    parser.add_argument("--out", default="/tmp/opencode/fleet-after.png")
    parser.add_argument("--theme", default="")
    args = parser.parse_args()

    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1600, "height": 1200})

        def route_handler(route):
            url = route.request.url
            if "/api/fleet/history" in url:
                route.fulfill(status=200, content_type="application/json", body=json.dumps(MOCK_HISTORY))
            elif "/api/fleet" in url:
                route.fulfill(status=200, content_type="application/json", body=json.dumps(MOCK_FLEET))
            else:
                route.continue_()

        page.route(lambda url: "/api/" in url, route_handler)
        page.on("console", lambda m: print("console:", m.type, m.text) if m.type == "error" else None)
        page.goto(args.url + "/ui/#/fleet")
        if args.theme:
            page.evaluate(f"localStorage.setItem('theme-mode', JSON.stringify('{args.theme}'))")
            page.reload()
        page.wait_for_selector(".fleet-peer")
        page.wait_for_timeout(1200)  # let history card + kpis settle
        page.screenshot(path=args.out, full_page=True)
        print("saved", args.out)
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
