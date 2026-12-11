import { memo, useEffect, useRef, useState } from 'react';
import type { LogLine } from '../lib/types';
import { fmtClock } from '../lib/format';

interface Props {
  lines: LogLine[];
}

/** 单行日志:旧行对象跨帧保持引用身份,memo 让日志帧到来时只有新行真正
 *  渲染——避免每秒把 800 行全部重画一遍。 */
const LogRow = memo(function LogRow({ l }: { l: LogLine }) {
  return (
    <div className={`log-line lvl-${l.lvl}`}>
      <span className="lt">{fmtClock(l.t)}</span>
      <span className={'lsrc ' + (l.src === 'eng' ? 'eng' : 'srv')}>
        {l.src === 'eng' ? 'eng' : 'srv'}
      </span>
      <span className="lmsg">{l.msg}</span>
    </div>
  );
});

export default function LogTail({ lines }: Props) {
  const [follow, setFollow] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    if (follow || nearBottomRef.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, [lines, follow]);

  const onScroll = () => {
    const box = boxRef.current;
    if (!box) return;
    nearBottomRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  };

  return (
    <div className="card wide">
      <div className="log-tools">
        <span className="card-label" style={{ margin: 0 }}>日志</span>
        <span className="card-sub">{lines.length} 行</span>
        <label className="toggle" style={{ marginLeft: 'auto' }}>
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          自动滚动
        </label>
      </div>
      <div className="log-box" ref={boxRef} onScroll={onScroll}>
        {lines.length === 0 && <span style={{ color: '#5d6773' }}>暂无日志…</span>}
        {lines.map((l) => (
          <LogRow key={l.id} l={l} />
        ))}
      </div>
    </div>
  );
}