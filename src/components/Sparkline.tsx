interface Props {
  values: number[]; // 0-100
  color?: string;
}

/** 迷你折线(最近 60s),纯 SVG,0-100 定标(GPU/CPU 利用率都是百分比,两条卡同一把尺)。 */
export default function Sparkline({ values, color = '#67e8f9' }: Props) {
  const W = 220;
  const H = 42;
  const pts = values.slice(-60);
  if (pts.length < 2) {
    return <svg className="sparkline" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" />;
  }
  const step = W / (pts.length - 1);
  const path = pts
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(H - 2 - (Math.min(100, Math.max(0, v)) / 100) * (H - 6)).toFixed(1)}`)
    .join(' ');

  return (
    <svg className="sparkline" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      <path d={`${path} L${W},${H} L0,${H} Z`} fill={color} opacity="0.08" />
      <path d={path} fill="none" stroke={color} strokeWidth="1.4" strokeLinejoin="round" opacity="0.85" />
    </svg>
  );
}