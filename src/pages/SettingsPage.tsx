import { useEffect, useState } from 'react';
import { cmd } from '../lib/api';
import type { Settings } from '../lib/types';

function totalsPreview(configPath: string): string {
  const dot = configPath.lastIndexOf('.');
  const base = dot > 0 ? configPath.slice(0, dot) : configPath;
  return base + '.totals.json';
}

export default function SettingsPage() {
  const [form, setForm] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  // 退出两段确认:WebView2 里 window.confirm 的弹窗不可靠(实测直通/不显),
  // 改成页内 arm——第一下变文案武装,4 秒内第二下才真退。
  const [armQuit, setArmQuit] = useState(false);

  useEffect(() => {
    cmd.settingsGet().then(setForm).catch(() => {});
  }, []);

  if (!form) {
    return <div className="main" style={{ color: 'var(--text-dim)' }}>加载设置…</div>;
  }

  const set = (k: keyof Settings) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [k]: e.target.value });
    setSaved(false);
  };

  const save = async () => {
    setSaving(true);
    try {
      const port = Number(form.port) || 8080;
      await cmd.settingsSet({ ...form, port });
      setSaved(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <h1 className="page-title">设置</h1>
      <div className="card" style={{ maxWidth: 680 }}>
        <div className="form-grid">
          <div className="field">
            <label>主机</label>
            <input value={form.host} onChange={set('host')} />
          </div>
          <div className="field">
            <label>端口</label>
            <input value={String(form.port)} onChange={set('port')} inputMode="numeric" />
          </div>
        </div>
        <div className="field">
          <label>basalt_config.json 路径</label>
          <input value={form.configPath ?? ''} onChange={set('configPath')} />
          <div className="hint">
            累计统计文件: {totalsPreview(form.configPath ?? '')}
          </div>
        </div>
        <div className="field">
          <label>basalt.exe 路径</label>
          <input value={form.exePath ?? ''} onChange={set('exePath')} />
          <div className="hint">服务页启动用:basalt.exe serve --config</div>
        </div>
        <div className="field">
          <label>API Key(可选)</label>
          <input
            value={form.apiKey ?? ''}
            onChange={set('apiKey')}
            type="password"
            placeholder="服务端未设密钥时留空"
          />
        </div>
        <div className="field">
          <label>速率悬浮窗</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <button
              className={form.overlay ? 'btn' : 'btn primary'}
              onClick={() => {
                void (async () => {
                  // 以 settings.json 实测为准:悬浮窗上的 × 会在表单背后改 overlay,
                  // 表单可能陈旧(标签说谎、第一下白按)。读实测值反转,顺带同步表单。
                  let cur: Settings = form;
                  try {
                    cur = await cmd.settingsGet();
                  } catch {}
                  const v = !cur.overlay;
                  setForm({ ...cur, overlay: v });
                  setSaved(false);
                  void cmd.overlaySet(v);
                })();
              }}
            >
              {form.overlay ? '关闭悬浮窗' : '开启悬浮窗'}
            </button>
            <span style={{ fontSize: 12.5, color: 'var(--text-dim)' }}>
              {form.overlay ? '悬浮中 · 屏幕上显示生成 / 填充速率' : '已关闭'}
            </span>
          </div>
          <div className="hint">
            置顶、不占任务栏;按住窗内文字可拖动,位置自动记住;点窗右上角 × 关闭。
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button className="btn primary" onClick={() => void save()} disabled={saving}>
            {saving ? '保存中…' : '保存并重连'}
          </button>
          {saved && <span style={{ color: 'var(--ok)', fontSize: 12.5 }}>✓ 已保存,SSE 中继已重连</span>}
          <span style={{ flex: 1 }} />
          <button
            className={armQuit ? 'btn primary' : 'btn'}
            onClick={() => {
              if (armQuit) {
                void cmd.appQuit();
              } else {
                setArmQuit(true);
                setTimeout(() => setArmQuit(false), 4000);
              }
            }}
            title="退出 = 杀进程;引擎服务独立,不受影响。关窗只是最小化进托盘。"
          >
            {armQuit ? '再点一次确认退出' : '退出 Basalt Studio'}
          </button>
        </div>
      </div>
      <p style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 14, maxWidth: 680 }}>
        设置存储于 %APPDATA%\basalt-studio\settings.json。修改后 Rust 侧会重建 API 客户端并重启
        state / logs 两条 SSE 中继。
      </p>
    </div>
  );
}