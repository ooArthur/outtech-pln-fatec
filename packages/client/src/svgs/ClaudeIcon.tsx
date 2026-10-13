import React from 'react';
import { cn } from '~/utils';

/**
 * Claude logomark ("o laranjinha") — the clay-orange sunburst/spark.
 *
 * Renders ~12 rounded rays radiating from the center in Claude's
 * signature clay-orange (#D97757). Used as the model icon for any
 * Claude model, including those served via custom endpoints
 * (Bedrock / LiteLLM proxies) where the endpoint name does not
 * identify the provider.
 */
export default function ClaudeIcon({
  size = 25,
  className = '',
}: {
  size?: number;
  className?: string;
}): JSX.Element {
  // 12 rays evenly spaced around the center (every 30°), each drawn as a
  // rounded line from an inner radius out to the rim. Some rays are slightly
  // shorter to give the organic, hand-drawn "spark" feel of the Claude mark.
  const cx = 12;
  const cy = 12;
  const innerR = 2.6;
  const rays = Array.from({ length: 12 }, (_, i) => {
    const angle = (i * 30 * Math.PI) / 180;
    const outerR = i % 2 === 0 ? 9.4 : 8.2;
    const x1 = cx + innerR * Math.cos(angle);
    const y1 = cy + innerR * Math.sin(angle);
    const x2 = cx + outerR * Math.cos(angle);
    const y2 = cy + outerR * Math.sin(angle);
    return { x1, y1, x2, y2 };
  });

  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={cn('shrink-0', className)}
      aria-hidden="true"
      focusable="false"
    >
      <g stroke="#D97757" strokeWidth="2.1" strokeLinecap="round" fill="none">
        {rays.map((r, i) => (
          <line key={i} x1={r.x1} y1={r.y1} x2={r.x2} y2={r.y2} />
        ))}
      </g>
      <circle cx={cx} cy={cy} r="1.7" fill="#D97757" />
    </svg>
  );
}
