// ─────────────────────────── 数值 / 单位 ───────────────────────────

export function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n));
}

export function fmtInt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return Math.round(n).toLocaleString('en-US');
}

/** 字节 → GiB 字符串(快照里的 mem_used 等都是字节)。 */
export function fmtGiB(bytes: number | null | undefined, digits = 1): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  return (bytes / 1024 ** 3).toFixed(digits) + ' GiB';
}

export function fmtFixed(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return n.toFixed(digits);
}

export function fmtPct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return n.toFixed(1) + '%';
}

/** WMI 原始 cpu_name("Intel64 Family 6 Model 183 Stepping 1, GenuineIntel")→ 可读代号。 */
export function fmtCpuName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (!/GenuineIntel/i.test(raw)) return raw;
  const m = /Model\s+(\d+)/i.exec(raw);
  const model = m ? Number(m[1]) : null;
  const known: Record<number, string> = {
    183: 'Raptor Lake',
    151: 'Alder Lake',
    158: 'Coffee Lake',
    142: 'Kaby Lake',
    94: 'Skylake',
    78: 'Skylake',
  };
  if (model != null && known[model]) return `Intel ${known[model]}`;
  if (model != null) return `Intel Family ${model}`;
  return 'Intel';
}

// ─────────────────────────── 时间 ───────────────────────────

export function fmtDur(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.floor(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${ss}s`;
  return `${ss}s`;
}

export function fmtClock(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}