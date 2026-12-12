export function Sparkline({ color = "#1f7a4c", id = "spark-green" }) {
  return (
    <svg viewBox="0 0 96 36" className="stat-sparkline" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path
        d="M2 30 C 18 28, 22 18, 36 20 C 48 22, 54 10, 68 12 C 78 13, 84 5, 94 4 L 94 34 L 2 34 Z"
        fill={`url(#${id})`}
      />
      <path
        d="M2 30 C 18 28, 22 18, 36 20 C 48 22, 54 10, 68 12 C 78 13, 84 5, 94 4"
        fill="none"
        stroke={color}
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IntegrityDonut({
  confirmed = 0,
  pending = 0,
  unanchored = 0,
  failed = 0,
  percentage = 0
}) {
  const total = confirmed + pending + unanchored + failed;
  const radius = 58;
  const strokeWidth = 18;
  const circumference = 2 * Math.PI * radius;

  const segments = [
    { key: "confirmed", value: confirmed, color: "#156f42" },
    { key: "pending", value: pending, color: "#eab308" },
    { key: "failed", value: failed, color: "#dc2626" },
    { key: "unanchored", value: unanchored, color: "#dfe6e2" }
  ].filter((s) => s.value > 0);

  let cumulativeOffset = 0;

  return (
    <div className="donut-wrap">
      <div className="donut-svg-box">
        <svg viewBox="0 0 156 156" className="donut-svg" role="img" aria-label={`${percentage}% records anchored on Cardano Preprod`}>
          <circle
            cx="78"
            cy="78"
            r={radius}
            fill="none"
            stroke="#e8eeeb"
            strokeWidth={strokeWidth}
          />
          {total > 0 &&
            segments.map((seg) => {
              const segLen = (seg.value / total) * circumference;
              const dashArray = `${Math.max(segLen - 2, 1)} ${circumference}`;
              const dashOffset = -cumulativeOffset;
              cumulativeOffset += segLen;
              return (
                <circle
                  key={seg.key}
                  cx="78"
                  cy="78"
                  r={radius}
                  fill="none"
                  stroke={seg.color}
                  strokeWidth={strokeWidth}
                  strokeDasharray={dashArray}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 78 78)"
                />
              );
            })}
        </svg>

        <div className="donut-center">
          <strong>{percentage}%</strong>
          <span>Records anchored</span>
        </div>
      </div>

      <div className="donut-legend">
        <div className="legend-row">
          <span className="legend-swatch" style={{ background: "#156f42" }} />
          <span>Confirmed on Cardano Preprod ({confirmed})</span>
        </div>
        <div className="legend-row">
          <span className="legend-swatch" style={{ background: "#eab308" }} />
          <span>Pending ({pending})</span>
        </div>
        <div className="legend-row">
          <span className="legend-swatch" style={{ background: "#dfe6e2" }} />
          <span>Not yet anchored ({unanchored})</span>
        </div>
        {failed > 0 && (
          <div className="legend-row">
            <span className="legend-swatch" style={{ background: "#dc2626" }} />
            <span>Failed ({failed})</span>
          </div>
        )}
      </div>
    </div>
  );
}
