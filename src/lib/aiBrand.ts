import type { AiProviderSummary } from "./api";

export type AiBrand =
  | "openai"
  | "claude"
  | "deepseek"
  | "ollama"
  | "openrouter"
  | "groq"
  | "gemini"
  | "mistral"
  | "qwen"
  | "huawei"
  | "meta"
  | "xai"
  | "kimi"
  | "zai"
  | "minimax"
  | "nvidia"
  | "perplexity"
  | "lmstudio";

const DOMAINS: [string, AiBrand][] = [
  ["openai.com", "openai"],
  ["openai.azure.com", "openai"],
  ["anthropic.com", "claude"],
  ["deepseek.com", "deepseek"],
  ["ollama.com", "ollama"],
  ["openrouter.ai", "openrouter"],
  ["groq.com", "groq"],
  ["googleapis.com", "gemini"],
  ["mistral.ai", "mistral"],
  ["aliyuncs.com", "qwen"],
  ["modelarts-maas.com", "huawei"],
  ["huaweicloud.com", "huawei"],
  ["myhuaweicloud.com", "huawei"],
  ["x.ai", "xai"],
  ["moonshot.ai", "kimi"],
  ["moonshot.cn", "kimi"],
  ["kimi.com", "kimi"],
  ["z.ai", "zai"],
  ["bigmodel.cn", "zai"],
  ["minimax.io", "minimax"],
  ["minimaxi.com", "minimax"],
  ["nvidia.com", "nvidia"],
  ["perplexity.ai", "perplexity"],
];

/** Default ports of local model servers. */
const LOCAL_PORTS: Record<string, AiBrand> = { "11434": "ollama", "1234": "lmstudio" };

/** Checked in order, so a distill such as `deepseek-r1-distill-llama` is DeepSeek. */
const MODELS: [RegExp, AiBrand][] = [
  [/deepseek/, "deepseek"],
  [/claude/, "claude"],
  [/nemotron/, "nvidia"],
  [/gemini|gemma/, "gemini"],
  [/qwen|qwq/, "qwen"],
  [/(mi|mini|mag|code|dev)stral|mixtral/, "mistral"],
  [/grok/, "xai"],
  [/kimi|moonshot/, "kimi"],
  [/(^|[^a-z])glm/, "zai"],
  [/minimax/, "minimax"],
  [/(^|[^a-z])llama/, "meta"],
  [/(^|[^a-z])((chat)?gpt|o[1345])([^a-z]|$)/, "openai"],
];

function brandFromUrl(baseUrl: string): AiBrand | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return undefined; // Still being typed.
  }
  const host = url.hostname;
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return LOCAL_PORTS[url.port];
  return DOMAINS.find(([domain]) => host === domain || host.endsWith(`.${domain}`))?.[1];
}

/**
 * The brand whose logo represents a provider: the service it connects to, else
 * (gateways and proxies) the maker of its model, else the API it speaks.
 */
export function detectAiBrand(
  provider: Pick<AiProviderSummary, "provider_type" | "base_url" | "model_name">
): AiBrand {
  const service = brandFromUrl(provider.base_url);
  if (service) return service;
  if (provider.provider_type === "ollama") return "ollama";
  const model = provider.model_name.toLowerCase();
  const maker = MODELS.find(([pattern]) => pattern.test(model))?.[1];
  return maker ?? (provider.provider_type === "anthropic" ? "claude" : "openai");
}
