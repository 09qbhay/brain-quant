// ==============================================================================
// SYSTEM MONITOR & POWER MANAGEMENT (Telemetry, WoL, Sleep/Restart/Shutdown)
// ==============================================================================

const os = require('os');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const { exec, spawn } = require('child_process');

const POWER_LOG_FILE = path.join(__dirname, 'power_events.json');

function runCmd(cmd, timeout = 5000) {
  return new Promise(resolve => {
    exec(cmd, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function getCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const t of Object.values(c.times)) total += t;
    idle += c.times.idle;
  }
  return { idle, total };
}

class SystemMonitor {
  constructor(opts = {}) {
    this.powerLogFile = opts.powerLogFile || POWER_LOG_FILE;
    this.prevCpu = getCpuTimes();
    this.lastTelemetry = null;
    this.lastTelemetryAt = 0;
    this.capabilities = null;
    this.powerEvents = [];
    this._loadPowerEvents();
  }

  _loadPowerEvents() {
    try {
      if (fs.existsSync(this.powerLogFile)) {
        const raw = JSON.parse(fs.readFileSync(this.powerLogFile, 'utf8'));
        if (Array.isArray(raw)) this.powerEvents = raw;
      }
    } catch (e) {
      this.powerEvents = [];
    }
  }

  _recordPowerEvent(action, status, detail = '') {
    this.powerEvents.push({
      ts: new Date().toISOString(),
      action,
      status,
      detail
    });
    if (this.powerEvents.length > 200) this.powerEvents = this.powerEvents.slice(-200);
    try {
      fs.writeFileSync(this.powerLogFile, JSON.stringify(this.powerEvents, null, 2), 'utf8');
    } catch (e) {}
  }

  async getCapabilities(force = false) {
    if (this.capabilities && !force) return this.capabilities;
    const [pwStates, wakeArmed, nicInfo] = await Promise.all([
      runCmd('powercfg /a'),
      runCmd('powercfg /devicequery wake_armed'),
      runCmd('powershell -NoProfile -Command "Get-NetAdapter | Where-Object {$_.Status -eq \'Up\'} | Select-Object Name,InterfaceDescription,MacAddress,LinkSpeed | ConvertTo-Json -Compress"')
    ]);

    let activeNic = null;
    try {
      const parsed = JSON.parse(nicInfo.stdout.trim() || 'null');
      activeNic = Array.isArray(parsed) ? parsed[0] : parsed;
    } catch (e) {}

    const wakeList = wakeArmed.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const s0ix = /S0 Low Power Idle/i.test(pwStates.stdout);
    const hibernate = /Hibernate/i.test(pwStates.stdout);
    const wifiActive = activeNic && /wi-fi|wireless|wlan/i.test(`${activeNic.Name} ${activeNic.InterfaceDescription}`);
    const wifiWakeArmed = wakeList.some(d => /wi-fi|wireless|mt7921|wlan/i.test(d));
    const ethWakeArmed = wakeList.some(d => /ethernet|realtek|gbe|pcie/i.test(d));

    this.capabilities = {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      modernStandbyS0ix: s0ix,
      hibernateSupported: hibernate,
      s3Supported: /Standby \(S3\)\s*\r?\n\s*The system/i.test(pwStates.stdout) ? false : /Standby \(S3\)/i.test(pwStates.stdout),
      wakeArmedDevices: wakeList,
      activeNic,
      ethernetWakeSupported: ethWakeArmed,
      wifiWakeSupported: wifiWakeArmed,
      wolLimitationNote: wifiActive && !wifiWakeArmed
        ? 'Active NIC is Wi-Fi (not wake-armed). Only Realtek PCIe GbE is wake-armed; waking from Hibernate/Shutdown over the internet requires wired Ethernet + a LAN WoL relay/router forward.'
        : 'Remote WoL across different networks requires a LAN WoL relay or router UDP forward.'
    };
    return this.capabilities;
  }

  async getTelemetry() {
    const now = Date.now();
    if (this.lastTelemetry && now - this.lastTelemetryAt < 2000) {
      return this.lastTelemetry;
    }

    const curCpu = getCpuTimes();
    const dTotal = Math.max(1, curCpu.total - this.prevCpu.total);
    const dIdle = Math.max(0, curCpu.idle - this.prevCpu.idle);
    const cpuUsagePct = Math.round(((dTotal - dIdle) / dTotal) * 100);
    this.prevCpu = curCpu;

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const ramUsagePct = Math.round(((totalMem - freeMem) / totalMem) * 100);

    let storage = { freeGb: null, totalGb: null, usagePct: null };
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(__dirname);
        const total = st.blocks * st.bsize;
        const free = st.bfree * st.bsize;
        storage = {
          totalGb: +(total / 1e9).toFixed(1),
          freeGb: +(free / 1e9).toFixed(1),
          usagePct: Math.round(((total - free) / total) * 100)
        };
      }
    } catch (e) {}

    let battery = { percent: null, status: 'Unknown', acPower: null };
    const batRes = await runCmd('powershell -NoProfile -Command "Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress"', 3000);
    if (batRes.ok && batRes.stdout.trim()) {
      try {
        const b = JSON.parse(batRes.stdout.trim());
        const item = Array.isArray(b) ? b[0] : b;
        if (item) {
          battery = {
            percent: item.EstimatedChargeRemaining ?? null,
            acPower: item.BatteryStatus === 2,
            status: item.BatteryStatus === 2 ? 'AC Charging/Plugged' : 'On Battery'
          };
        }
      } catch (e) {}
    }

    const caps = await this.getCapabilities();
    const nets = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const info of list || []) {
        if (info.family === 'IPv4' && !info.internal) {
          nets.push({ name, address: info.address, mac: info.mac });
        }
      }
    }

    this.lastTelemetry = {
      online: true,
      powerState: battery.acPower === false ? 'Online (Battery)' : 'Online (AC)',
      hostname: os.hostname(),
      uptimeSec: Math.round(os.uptime()),
      battery,
      cpu: { usagePct: cpuUsagePct, cores: os.cpus().length },
      ram: {
        usedGb: +((totalMem - freeMem) / 1e9).toFixed(1),
        totalGb: +(totalMem / 1e9).toFixed(1),
        usagePct: ramUsagePct
      },
      storage,
      network: nets,
      capabilities: caps,
      lastConnectedAt: new Date().toISOString(),
      recentPowerEvents: this.powerEvents.slice(-15).reverse()
    };
    this.lastTelemetryAt = now;
    return this.lastTelemetry;
  }

  sendWakeOnLan({ mac, broadcastIp = '255.255.255.255', port = 9 }) {
    const clean = String(mac || '').replace(/[^a-fA-F0-9]/g, '');
    if (clean.length !== 12) {
      throw new Error('Invalid MAC address (expected 12 hex characters)');
    }
    const macBuf = Buffer.from(clean, 'hex');
    const magic = Buffer.alloc(6 + 16 * 6, 0xff);
    for (let i = 0; i < 16; i++) {
      macBuf.copy(magic, 6 + i * 6);
    }

    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', err => {
        try { sock.close(); } catch (e) {}
        this._recordPowerEvent('WAKE_WOL', 'ERROR', err.message);
        reject(err);
      });
      sock.bind(() => {
        sock.setBroadcast(true);
        sock.send(magic, 0, magic.length, Number(port) || 9, broadcastIp, err => {
          sock.close();
          if (err) {
            this._recordPowerEvent('WAKE_WOL', 'ERROR', err.message);
            return reject(err);
          }
          this._recordPowerEvent('WAKE_WOL', 'SENT', `Magic packet sent to ${mac} via ${broadcastIp}:${port}`);
          resolve({ ok: true, mac, broadcastIp, port, bytes: magic.length });
        });
      });
    });
  }

  triggerPowerAction(action) {
    if (!['sleep', 'restart', 'shutdown'].includes(action)) {
      throw new Error(`Unsupported power action: ${action}`);
    }
    this._recordPowerEvent(action.toUpperCase(), 'REQUESTED', 'Initiated via authenticated mobile dashboard');
    setTimeout(() => {
      if (action === 'sleep') {
        spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      } else if (action === 'restart') {
        spawn('shutdown', ['/r', '/t', '5', '/c', 'Remote restart requested via BRAIN Control Centre'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      } else if (action === 'shutdown') {
        spawn('shutdown', ['/s', '/t', '5', '/c', 'Remote shutdown requested via BRAIN Control Centre'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      }
    }, 800);
    return { ok: true, action, scheduledInSec: action === 'sleep' ? 1 : 5 };
  }

  async installStartupTask() {
    const cmdPath = path.join(__dirname, 'START_PHONE_DASHBOARD.cmd');
    const res = await runCmd(`schtasks /Create /TN "BRAIN_Remote_Control_Centre" /TR "\\"${cmdPath}\\"" /SC ONLOGON /RL LIMITED /F`);
    this._recordPowerEvent('INSTALL_STARTUP', res.ok ? 'OK' : 'FAILED', res.ok ? 'ONLOGON task registered' : res.stderr);
    return {
      ok: res.ok,
      message: res.ok ? 'Registered Windows ONLOGON task BRAIN_Remote_Control_Centre (respects Windows login).' : (res.stderr || res.stdout)
    };
  }
}

module.exports = { SystemMonitor };
