import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { Point } from '../lib/types';

interface Props {
  points: Point[];
  color?: string;
  areaColor?: string;
  unit?: string;
  /** 窗口秒数 */
  window?: number;
}

/** 极简深色 ECharts:隐藏坐标轴、渐变面积、60s 滑动窗口。 */
export default function RateChart({ points, color = '#4c8dff', areaColor, unit = 'tok/s', window: secs = 62 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const pointsRef = useRef<Point[]>(points);
  pointsRef.current = points;
  const renderRef = useRef<() => void>(() => {});
  const lastKeyRef = useRef('');

  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current, undefined, { renderer: 'canvas' });
    chartRef.current = chart;

    const render = () => {
      const now = Date.now();
      const t0 = now - secs * 1000;
      const data = pointsRef.current.filter((p) => p.t >= t0).map((p) => [p.t, p.v]);
      // 空转跳过:窗口内容没变(点数、首末点相同)就不必每秒重画一遍画布。
      const first = data.length > 0 ? data[0] : null;
      const last = data.length > 0 ? data[data.length - 1] : null;
      const key = `${data.length}|${first ? first[0] : ''}|${last ? `${last[0]},${last[1]}` : ''}`;
      if (key === lastKeyRef.current) return;
      lastKeyRef.current = key;
      chart.setOption({
        animation: false,
        grid: { left: 8, right: 8, top: 14, bottom: 6 },
        xAxis: {
          type: 'time',
          min: t0,
          max: now,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { show: false },
          splitLine: { show: false },
        },
        yAxis: {
          type: 'value',
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { show: false },
          splitLine: { show: true, lineStyle: { color: '#1e252e' } },
          scale: true,
        },
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#1c232c',
          borderColor: '#262d37',
          textStyle: { color: '#e6edf3', fontSize: 11, fontFamily: 'Consolas' },
          valueFormatter: (v: number) => `${(v ?? 0).toFixed(1)} ${unit}`,
        },
        series: [
          {
            type: 'line',
            data,
            showSymbol: false,
            smooth: 0.25,
            lineStyle: { width: 1.6, color },
            areaStyle: {
              color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: (areaColor ?? color) + '55' },
                { offset: 1, color: (areaColor ?? color) + '05' },
              ]),
            },
          },
        ],
      });
    };

    renderRef.current = render;
    render();
    const timer = window.setInterval(() => {
      if (!document.hidden) render(); // 后台不空转
    }, 1000);
    const onVis = () => {
      if (!document.hidden) {
        lastKeyRef.current = ''; // 回前台强制重画一次(时间窗已滑动)
        render();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(ref.current);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, [color, areaColor, unit, secs]);

  // points 变化时立即重绘(不等 1s 定时器)
  useEffect(() => {
    renderRef.current();
  }, [points]);

  return <div ref={ref} className="chart" />;
}