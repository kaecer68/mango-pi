import { useId } from "react";

export function MangoMark({ size = 28 }: { size?: number }) {
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const grad = `mgG_${rawId}`;
  const mask = `mgM_${rawId}`;
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width={size} height={size} aria-hidden="true">
      <defs>
        <linearGradient id={grad} x1="18%" y1="8%" x2="86%" y2="86%">
          <stop offset="0%" stopColor="#fe8700" />
          <stop offset="30%" stopColor="#ff1a24" />
          <stop offset="60%" stopColor="#ff52c8" />
          <stop offset="100%" stopColor="#4b73ff" />
        </linearGradient>
        <mask id={mask}>
          <rect width="512" height="512" fill="black" />
          <path d="M294 64 C394 64, 444 156, 424 268 C404 382, 314 452, 168 456 C130 456, 98 440, 82 414 C68 392, 68 360, 82 326 C100 284, 118 242, 130 198 C150 122, 200 64, 294 64 Z" fill="white" />
          <path d="M108 238 C156 172, 216 170, 292 174 C364 178, 408 162, 434 128" fill="none" stroke="black" strokeWidth="38" strokeLinecap="round" />
          <path d="M226 184 C214 286, 190 374, 116 440" fill="none" stroke="black" strokeWidth="36" strokeLinecap="round" />
          <path d="M326 184 C308 278, 298 358, 344 418" fill="none" stroke="black" strokeWidth="36" strokeLinecap="round" />
        </mask>
      </defs>
      <g mask={`url(#${mask})`}>
        <rect width="512" height="512" fill={`url(#${grad})`} />
      </g>
    </svg>
  );
}
