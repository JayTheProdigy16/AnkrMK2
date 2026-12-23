/**
 * Host resource monitor: CPU, RAM, NVIDIA GPUs (nvidia-smi), AMD GPUs (sysfs).
 * Everything degrades gracefully: a machine without nvidia-smi just has no NVIDIA entries.
 */
import { readFileSync, readdirSync, existsSync, statfsSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { cpus } from 'node:os';
import { procName } from './procs.ts';
import type { GpuInfo, GpuProc, HostInfo } from './types.ts';

const read = (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const num = (s: string | undefined) => { const n = Number(s); return Number.isFinite(n) ? n : undefined; };

interface NvRow { index: number; uuid: string; name: string; used: number; total: number; util: number; temp?: number; power?: number }

export class HostMonitor {
  private prevCpu: { idle: number; total: number } | null = null;
  private cpuUtil = 0;
  private nv = new Map<number, NvRow>();
  private nvProcs = new Map<string, GpuProc[]>(); // by GPU uuid
  private nvProc: ReturnType<typeof spawn> | null = null;
  private cpuModel = (read('/proc/cpuinfo').match(/model name\s*:\s*(.*)/) ?? [])[1]?.trim() ?? cpus()[0]?.model ?? 'CPU';
  private timers: NodeJS.Timeout[] = [];
  /** pid → engine id, supplied by the engine registry so GPU processes can be labelled. */
  enginePids = new Map<number, string>();

  private disks: import('./types.ts').DiskInfo[] = [];
  /** Real filesystems from /proc/mounts, one per device (NixOS bind-mounts /nix/store from the same disk). */
  private sampleDisks() {
    const REAL = new Set(['ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'zfs', 'f2fs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'bcachefs']);
    const seen = new Set<string>();
    const out: import('./types.ts').DiskInfo[] = [];
    for (const line of read('/proc/mounts').split('\n')) {
      const [dev, mount, fs] = line.split(' ');
      if (!mount || !REAL.has(fs)) continue;
      const m = mount.replace(/\\040/g, ' ');
      try {
        const st = statfsSync(m);
        const key = `${dev}|${st.blocks}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const total = st.blocks * st.bsize, free = st.bavail * st.bsize, used = total - st.bfree * st.bsize;
        if (total <= 0) continue;
        out.push({ mount: m, fs, totalGiB: +(total / 2 ** 30).toFixed(1), usedGiB: +(used / 2 ** 30).toFixed(1), usedPct: Math.round((100 * used) / (used + free)) });
      } catch { /* gone or no permission */ }
    }
    this.disks = out.sort((a, b) => a.mount.localeCompare(b.mount));
  }

  start() {
    this.sampleDisks();
    this.timers.push(setInterval(() => this.sampleDisks(), 30_000));
    this.sampleCpu();
    this.timers.push(setInterval(() => this.sampleCpu(), 1000));
    if (this.hasNvidia()) {
      this.streamNvidia();
      this.pollNvProcs();
      this.timers.push(setInterval(() => this.pollNvProcs(), 3000));
    }
  }

  private stopped = false;
  stop() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.nvProc?.kill();
  }

  private hasNvidia() {
    return ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi'].some(existsSync) || existsSync('/proc/driver/nvidia');
  }

  private sampleCpu() {
    const f = read('/proc/stat').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    if (f.length < 4) return;
    const idle = f[3] + (f[4] ?? 0);
    const total = f.reduce((a, b) => a + b, 0);
    if (this.prevCpu) {
      const dt = total - this.prevCpu.total;
      this.cpuUtil = dt > 0 ? Math.round(100 * (1 - (idle - this.prevCpu.idle) / dt)) : 0;
    }
    this.prevCpu = { idle, total };
  }

  /** One long-lived nvidia-smi in loop mode: far cheaper than spawning it every second. */
  private streamNvidia() {
    const p = spawn('nvidia-smi', [
      '--query-gpu=index,uuid,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw',
      '--format=csv,noheader,nounits', '-lms', '1000',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.nvProc = p;
    let buf = '';
    p.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const c = line.split(',').map((s) => s.trim());
        if (c.length < 8) continue;
        const index = Number(c[0]);
        this.nv.set(index, {
          index, uuid: c[1], name: c[2], used: num(c[3]) ?? 0, total: num(c[4]) ?? 0,
          util: num(c[5]) ?? 0, temp: num(c[6]), power: num(c[7]),
        });
      }
    });
    p.on('exit', () => {
      this.nvProc = null;
      // Its last figures are not current any more (a stale 70% would mark the GPU busy for good).
      this.nv.clear();
      this.nvProcs = new Map();
      if (!this.stopped) setTimeout(() => this.streamNvidia(), 5000).unref(); // driver reload, transient failure: retry
    });
    p.on('error', () => {});
  }

  private pollNvProcs() {
    execFile('nvidia-smi', ['--query-compute-apps=pid,gpu_uuid,used_memory', '--format=csv,noheader,nounits'], { timeout: 4000 }, (err, out) => {
      if (err) return;
      const by = new Map<string, GpuProc[]>();
      for (const line of out.split('\n')) {
        const c = line.split(',').map((s) => s.trim());
        if (c.length < 3 || !c[0]) continue;
        const pid = Number(c[0]);
        const list = by.get(c[1]) ?? [];
        list.push({ pid, name: procName(pid), memMiB: num(c[2]) ?? 0 });
        by.set(c[1], list);
      }
      this.nvProcs = by;
    });
  }

  private amdGpus(): GpuInfo[] {
    const out: GpuInfo[] = [];
    let cards: string[] = [];
    try { cards = readdirSync('/sys/class/drm').filter((d) => /^card\d+$/.test(d)); } catch { return out; }
    for (const card of cards) {
      const dev = `/sys/class/drm/${card}/device`;
      if (read(`${dev}/vendor`).trim() !== '0x1002') continue;
      const vramTotal = num(read(`${dev}/mem_info_vram_total`).trim()) ?? 0;
      const vramUsed = num(read(`${dev}/mem_info_vram_used`).trim()) ?? 0;
      const gttTotal = num(read(`${dev}/mem_info_gtt_total`).trim()) ?? 0;
      const gttUsed = num(read(`${dev}/mem_info_gtt_used`).trim()) ?? 0;
      // APUs carve out a tiny VRAM window and do real work in GTT (system RAM).
      const shared = vramTotal > 0 && vramTotal < 2 * 2 ** 30 && gttTotal > vramTotal;
      const fromCpu = this.cpuModel.match(/w\/\s*(Radeon.*)$/i)?.[1];
      out.push({
        id: `amd:${card}`, vendor: 'amd',
        name: read(`${dev}/product_name`).trim() || (shared && fromCpu ? `AMD ${fromCpu}` : 'AMD Radeon'),
        memUsedMiB: Math.round((shared ? gttUsed + vramUsed : vramUsed) / 2 ** 20),
        memTotalMiB: Math.round((shared ? gttTotal + vramTotal : vramTotal) / 2 ** 20),
        util: num(read(`${dev}/gpu_busy_percent`).trim()) ?? 0,
        shared, procs: [], foreign: false,
      });
    }
    return out;
  }

  snapshot(busyThreshold: number, busyEngineGpus: Set<string>): HostInfo {
    const mem = Object.fromEntries(
      read('/proc/meminfo').split('\n').map((l) => l.split(':')).filter((p) => p.length === 2).map(([k, v]) => [k.trim(), parseInt(v) / 1024]),
    ) as Record<string, number>;

    const gpus: GpuInfo[] = [...this.nv.values()].sort((a, b) => a.index - b.index).map((g) => {
      const id = `nvidia:${g.index}`;
      const procs = (this.nvProcs.get(g.uuid) ?? []).map((p) => ({ ...p, engine: this.enginePids.get(p.pid) }));
      return {
        id, vendor: 'nvidia' as const, name: g.name.replace(/^NVIDIA\s+/, ''),
        memUsedMiB: g.used, memTotalMiB: g.total, util: g.util, tempC: g.temp, powerW: g.power,
        procs: procs.sort((a, b) => b.memMiB - a.memMiB),
        // Busy, and not because one of our engines is working: someone else owns it right now.
        foreign: g.util >= busyThreshold && !busyEngineGpus.has(id),
      };
    });
    for (const g of this.amdGpus()) gpus.push({ ...g, foreign: g.util >= busyThreshold && !busyEngineGpus.has(g.id) });

    return {
      at: Date.now(),
      disks: this.disks,
      cpu: { model: this.cpuModel, threads: cpus().length, util: this.cpuUtil, load1: Number(read('/proc/loadavg').split(' ')[0]) || 0 },
      ram: {
        totalMiB: Math.round(mem.MemTotal ?? 0),
        availMiB: Math.round(mem.MemAvailable ?? 0),
        swapUsedMiB: Math.round((mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0)),
      },
      gpus,
    };
  }

  /** GPU ids each of these pids holds memory on. */
  gpusFor(pids: number[]): { gpus: string[]; vramMiB: number } {
    const set = new Set(pids);
    const gpus: string[] = [];
    let vram = 0;
    for (const g of this.nv.values()) {
      const mine = (this.nvProcs.get(g.uuid) ?? []).filter((p) => set.has(p.pid));
      if (mine.length) {
        gpus.push(`nvidia:${g.index}`);
        vram += mine.reduce((n, p) => n + p.memMiB, 0);
      }
    }
    return { gpus, vramMiB: vram };
  }
}
