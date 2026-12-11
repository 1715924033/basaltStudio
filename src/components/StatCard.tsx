import type { ReactNode } from 'react';

interface Props {
  label: string;
  sub?: ReactNode;
  value: ReactNode;
  unit?: string;
  note?: ReactNode;
  small?: boolean;
  wide?: boolean;
  children?: ReactNode;
}

export default function StatCard({ label, sub, value, unit, note, small, wide, children }: Props) {
  return (
    <div className={'card' + (wide ? ' wide' : '')}>
      <div className="card-head">
        <span className="card-label">{label}</span>
        {sub != null && <span className="card-sub">{sub}</span>}
      </div>
      <div className={'card-value' + (small ? ' small' : '')}>
        {value}
        {unit != null && <span className="unit">{unit}</span>}
      </div>
      {note != null && <div className="card-note">{note}</div>}
      {children}
    </div>
  );
}