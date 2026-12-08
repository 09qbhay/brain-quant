# Always-Available Cloud Control Server — Hosting & Setup Guide

## Architecture Overview

To ensure the dashboard stays **100% accessible from your phone even when your Windows PC is shut down, sleeping, restarting, or offline**, the system is separated into three components:

1. **Always-Available Cloud Control Server (`cloud_server.js`)** — Runs independently in the cloud (Linux/Docker/Node 22, zero external npm dependencies). Manages user auth (Password + WebAuthn Passkeys), saved prompts, saved commands, queued tasks, permission approvals, audit logs, and real-time SSE updates.
2. **Local Windows Agent (`windows_agent.js`)** — Runs on your Windows PC and connects *outbound* over HTTPS to `cloud_server.js` using HMAC-SHA256 request signing (`agent_auth.js`) with automatic exponential-backoff reconnect. No inbound router ports are needed on your laptop.
3. **Mobile Dashboard** — Served by `cloud_server.js`. Shows whether the PC is `ONLINE` or `OFFLINE / SLEEPING`, lets you manage prompts/commands/history at any time, and queues tasks to run automatically when the PC reconnects.

---

## Hosting Options Evaluation (Honest Limitations & Costs)

> **Important:** Free PaaS tiers do **not** guarantee 24/7 uninterrupted availability or persistent local disk storage. Below is the accurate comparison:

| Provider | Tier / Plan | Monthly Cost | Always-On? | Persistent Disk? | Key Limitations |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Oracle Cloud (OCI)** | Always Free VM (ARM Ampere A1 / AMD Micro) | **\$0/mo** | **Yes (24/7)** | **Yes (47–200 GB)** | Requires credit card for identity verification; free-tier capacity can be scarce in some regions; you manage Linux/TLS (e.g. Caddy/Nginx). |
| **Fly.io** | 1x `shared-cpu-1x` (256MB) + 1GB Volume | **~\$2–\$3/mo** | **Yes (24/7)** | **Yes (1 GB Vol)** | No true \$0 always-on free tier for new accounts; Pay-as-you-go billing required (auto-stop must be disabled). |
| **Railway** | Hobby Plan | **\$5/mo** (includes \$5 usage credit) | **Yes (24/7)** | **Yes (Volume)** | Trial credit expires; \$5/mo minimum subscription for continuous uptime. |
| **Render** | Starter Web Service + 1GB Disk | **\$7/mo + \$0.25/GB** | **Yes (24/7)** | **Yes** | **Render Free (\$0/mo) sleeps after 15 min of inactivity** (30–60s cold start) and has **ephemeral disk** (resets `cloud_data/` on redeploy). |

### Recommendation
- **Best \$0/mo 24/7 option:** **Oracle Cloud Always Free VM** (run `node cloud_server.js` behind Caddy for automatic HTTPS, which WebAuthn Passkeys require).
- **Easiest low-cost 24/7 option:** **Render Starter (\$7/mo)** using the included `render.yaml` and `Dockerfile.cloud` (automatically provides HTTPS + persistent `/var/data/cloud_data` disk).

---

## Quick Setup

### 1. Deploy the Cloud Control Server
Set these environment variables on your cloud host:
- `PORT=3000`
- `CLOUD_DATA_DIR=/var/data/cloud_data` (or a persistent volume path)
- `DASHBOARD_PASSWORD=<strong-password>`
- `AGENT_TOKEN=<long-random-hex-or-base64-secret>`

Start command:
```bash
node cloud_server.js
```

### 2. Connect Your Windows PC (`windows_agent.js`)
Run in PowerShell on your laptop to save config and register the Windows `AtLogOn` startup task (respects Windows lock screen and login):
```powershell
.\install_windows_agent.ps1 -CloudUrl "https://your-cloud-server.example.com" -AgentToken "YOUR_AGENT_TOKEN"
```
Or run manually for testing:
```cmd
set CLOUD_URL=https://your-cloud-server.example.com
set AGENT_TOKEN=YOUR_AGENT_TOKEN
node windows_agent.js
```
