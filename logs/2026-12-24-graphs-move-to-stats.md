# 2026-12-24 — Window graphs move from Activity to Stats (+ dumbo deploy prep)

## Symptom / request

"The set of graphs we pushed to /activity are better placed at /stats
what do you say" — then confirmed: graphs only, placed at the top of
the Stats page. Afterwards: deploy the latest build on dumbo; user
will load it themselves.

## Diagnosis

/activity is a request browser (in-flight + table + captures); the
window graphs are aggregate analytics and belong on Stats, which
already held the model rollups and Tools & MCP. Moving the card gives
each tab one identity.

## Change

- stats.js: mounts ActivityGraphs at the top (above the summary),
  destroys it with the page.
- activity.js: graphs card removed; no overview/diagnostics fetches;
  the "Speed histograms" graphs-menu entry is gone (it only toggled
  the activity summary card's histograms — histograms always render
  there now).
- activityGraphs.js: SECTION_DEFS drops the histograms pseudo-entry;
  doc comment says Stats tab.

## Deployment prep (dumbo)

- Recon: dumbo resolves over the tailnet (100.104.37.48); llama-swap
  responds on :8080; /api/version = v217-315-ge12eccb (300+ commits
  behind, no fleet page); /api/hardware reports x86_64, Intel UHD 730
  + Arc Pro B70.
- Built build/llama-swap-dumbo-linux-amd64 (trimpath,
  sha256 1dc232be4d5bb166…). SSH from this container is denied
  (publickey/password; no key here) — the user loads it themselves:

    scp build/llama-swap-dumbo-linux-amd64 dumbo:/tmp/llama-swap.new
    ssh dumbo 'sudo systemctl stop llama-swap && sudo mv \
      /tmp/llama-swap.new /path/to/llama-swap && sudo systemctl start llama-swap'
    curl -s http://dumbo:8080/api/version   # new commit = deployed

  (binary path/service name to be confirmed by the user; if dumbo
  ever runs `sudo tailscale up --ssh`, future sessions can deploy
  directly over the tailnet.)

## Commands

    go build -o build/llama-swap . ; ui-selftest   # 192/192 fresh server

## Verification

192/192 selftests (new: graphs card leads the stats page; activity
page must not fetch overview/diagnostics and still sends peer+model
on list requests). Screenshot of /stats with mocked overview/
diagnostics confirms the layout. semgrep/gitleaks clean.
