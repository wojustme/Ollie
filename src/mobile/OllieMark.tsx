import React, { useId } from "react";

export interface OllieMarkProps {
  size?: number;
  className?: string;
}

const PETAL_CHARCOAL =
  "M 35.41 43.14 A 22.42 22.42 0 0 1 8.24 12.87 A 30.50 30.50 0 0 1 51.13 8.24 A 22.42 22.42 0 0 0 20.86 35.41 A 11.65 11.65 0 0 0 35.41 43.14 Z";
const PETAL_OCHRE =
  "M 20.86 35.41 A 22.42 22.42 0 0 1 51.13 8.24 A 30.50 30.50 0 0 1 55.76 51.13 A 22.42 22.42 0 0 0 28.59 20.86 A 11.65 11.65 0 0 0 20.86 35.41 Z";
const PETAL_COBALT =
  "M 28.59 20.86 A 22.42 22.42 0 0 1 55.76 51.13 A 30.50 30.50 0 0 1 12.87 55.76 A 22.42 22.42 0 0 0 43.14 28.59 A 11.65 11.65 0 0 0 28.59 20.86 Z";
const PETAL_TEAL =
  "M 43.14 28.59 A 22.42 22.42 0 0 1 12.87 55.76 A 30.50 30.50 0 0 1 8.24 12.87 A 22.42 22.42 0 0 0 35.41 43.14 A 11.65 11.65 0 0 0 43.14 28.59 Z";

const BEVEL_OCHRE_TOP =
  "M 20.86 35.41 A 22.42 22.42 0 0 1 53.24 9.28 L 56.55 12.91 A 22.04 22.04 0 0 0 20.86 35.41 Z";
const BEVEL_OCHRE_RIGHT =
  "M 28.59 20.86 A 22.42 22.42 0 0 1 54.72 53.24 L 57.33 50.05 A 22.80 22.80 0 0 0 28.59 20.86 Z";
const BEVEL_COBALT =
  "M 43.14 28.59 A 22.42 22.42 0 0 1 10.76 54.72 L 14.11 57.44 A 22.82 22.82 0 0 0 43.14 28.59 Z";
const BEVEL_TEAL =
  "M 35.41 43.14 A 22.42 22.42 0 0 1 9.28 10.76 L 6.56 14.11 A 22.82 22.82 0 0 0 35.41 43.14 Z";

const SPARK_STAR =
  "M 31.75 27.19 Q 32.00 26.79 32.25 27.19 C 32.70 30.12 33.88 31.30 36.81 31.75 Q 37.21 32.00 36.81 32.25 C 33.88 32.70 32.70 33.88 32.25 36.81 Q 32.00 37.21 31.75 36.81 C 31.30 33.88 30.12 32.70 27.19 32.25 Q 26.79 32.00 27.19 31.75 C 30.12 31.30 31.30 30.12 31.75 27.19 Z";

/**
 * Ollie brand mark: 4-petal swirling aperture (Deep Charcoal, Warm Ochre,
 * Slate-Cobalt, Forest Emerald Teal) around a Warm Alabaster medallion
 * with a golden 4-point spark.
 */
export const OllieMark: React.FC<OllieMarkProps> = ({ size = 28, className }) => {
  const uid = useId().replace(/:/g, "");
  const clipId = `ollie-mark-clip-${uid}`;
  const charcoalId = `ollie-mark-charcoal-${uid}`;
  const ochreId = `ollie-mark-ochre-${uid}`;
  const cobaltId = `ollie-mark-cobalt-${uid}`;
  const tealId = `ollie-mark-teal-${uid}`;
  const diskId = `ollie-mark-disk-${uid}`;
  const starId = `ollie-mark-star-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="32" cy="32" r="30.5" />
        </clipPath>
        <linearGradient id={charcoalId} x1="0.15" y1="0.1" x2="0.85" y2="0.85">
          <stop offset="0%" stopColor="#2B271B" />
          <stop offset="100%" stopColor="#1D1A11" />
        </linearGradient>
        <linearGradient id={ochreId} x1="0.2" y1="0.05" x2="0.85" y2="0.95">
          <stop offset="0%" stopColor="#9B651C" />
          <stop offset="100%" stopColor="#7C4D11" />
        </linearGradient>
        <linearGradient id={cobaltId} x1="0.8" y1="0.15" x2="0.2" y2="0.9">
          <stop offset="0%" stopColor="#295877" />
          <stop offset="100%" stopColor="#1D415A" />
        </linearGradient>
        <linearGradient id={tealId} x1="0.1" y1="0.15" x2="0.85" y2="0.85">
          <stop offset="0%" stopColor="#267F65" />
          <stop offset="100%" stopColor="#1B604C" />
        </linearGradient>
        <radialGradient id={diskId} cx="46%" cy="38%" r="62%">
          <stop offset="0%" stopColor="#FFFEF9" />
          <stop offset="75%" stopColor="#FCFBF3" />
          <stop offset="100%" stopColor="#F3EDE0" />
        </radialGradient>
        <linearGradient id={starId} x1="0.3" y1="0" x2="0.7" y2="1">
          <stop offset="0%" stopColor="#F3B62A" />
          <stop offset="55%" stopColor="#E5A11A" />
          <stop offset="100%" stopColor="#D48D0F" />
        </linearGradient>
      </defs>

      <g clipPath={`url(#${clipId})`}>
        <path d={PETAL_CHARCOAL} fill={`url(#${charcoalId})`} />

        <path d={PETAL_TEAL} fill={`url(#${tealId})`} />
        <path d={BEVEL_TEAL} fill="#5DA38E" opacity="0.92" />

        <path d={PETAL_COBALT} fill={`url(#${cobaltId})`} />
        <path d={BEVEL_COBALT} fill="#4D7E9B" opacity="0.92" />

        <path d={PETAL_OCHRE} fill={`url(#${ochreId})`} />
        <path d={BEVEL_OCHRE_TOP} fill="#B5813F" opacity="0.94" />
        <path d={BEVEL_OCHRE_RIGHT} fill="#A97536" opacity="0.92" />
      </g>

      <circle cx="32" cy="32" r="11.65" fill={`url(#${diskId})`} />
      <path d={SPARK_STAR} fill={`url(#${starId})`} />
    </svg>
  );
};

export default OllieMark;
