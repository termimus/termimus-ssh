import {
  siClaude,
  siDeepseek,
  siOllama,
  siOpenrouter,
  siGooglegemini,
  siMistralai,
  siQwen,
  siHuawei,
  siMeta,
  siKimi,
  siMinimax,
  siNvidia,
  siPerplexity,
  siLmstudio,
} from "simple-icons";
import type { AiBrand } from "../../lib/aiBrand";

interface BrandLogo {
  path: string;
  /** Brand color. Left out for black logos, which take the text color instead. */
  hex?: string;
  fillRule?: "evenodd";
}

// OpenAI, Groq, xAI and Z.ai are not in Simple Icons; their paths come from
// LobeHub Icons (MIT, https://github.com/lobehub/lobe-icons).
const LOGOS: Record<AiBrand, BrandLogo> = {
  claude: siClaude,
  deepseek: siDeepseek,
  ollama: { path: siOllama.path },
  openrouter: siOpenrouter,
  gemini: siGooglegemini,
  mistral: siMistralai,
  qwen: siQwen,
  huawei: siHuawei,
  meta: siMeta,
  kimi: { path: siKimi.path },
  minimax: siMinimax,
  nvidia: siNvidia,
  perplexity: siPerplexity,
  lmstudio: { path: siLmstudio.path },
  openai: {
    path: "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
    fillRule: "evenodd",
  },
  groq: {
    path: "M12.036 2c-3.853-.035-7 3-7.036 6.781-.035 3.782 3.055 6.872 6.908 6.907h2.42v-2.566h-2.292c-2.407.028-4.38-1.866-4.408-4.23-.029-2.362 1.901-4.298 4.308-4.326h.1c2.407 0 4.358 1.915 4.365 4.278v6.305c0 2.342-1.944 4.25-4.323 4.279a4.375 4.375 0 01-3.033-1.252l-1.851 1.818A7 7 0 0012.029 22h.092c3.803-.056 6.858-3.083 6.879-6.816v-6.5C18.907 4.963 15.817 2 12.036 2z",
    fillRule: "evenodd",
  },
  xai: {
    path: "M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z",
    fillRule: "evenodd",
  },
  zai: {
    path: "M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z",
    fillRule: "evenodd",
  },
};

interface AiBrandIconProps {
  brand: AiBrand;
  size?: number;
  className?: string;
}

/** Logo of an AI service or model maker. Decorative: show a name next to it. */
export function AiBrandIcon({ brand, size = 16, className = "" }: AiBrandIconProps) {
  const { path, hex, fillRule }: BrandLogo = LOGOS[brand];
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={hex ? `#${hex}` : "currentColor"}
      fillRule={fillRule}
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}
