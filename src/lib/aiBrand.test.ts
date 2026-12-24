import { test, expect } from "bun:test";
import { detectAiBrand } from "./aiBrand";

const brand = (
  base_url: string,
  model_name: string,
  provider_type: "openai_compatible" | "anthropic" | "ollama" = "openai_compatible"
) => detectAiBrand({ base_url, model_name, provider_type });

test("a known service wins over the model it hosts", () => {
  expect(brand("https://api.deepseek.com/v1", "deepseek-chat")).toBe("deepseek");
  expect(brand("https://openrouter.ai/api/v1", "anthropic/claude-sonnet")).toBe("openrouter");
  expect(brand("https://api-ap-southeast-1.modelarts-maas.com/openai/v1", "deepseek-v4")).toBe("huawei");
  expect(brand("http://localhost:11434/v1", "qwen2.5-coder:7b", "ollama")).toBe("ollama");
});

test("unknown gateways use the model's maker", () => {
  expect(brand("http://localhost:20128/v1", "as/deepseek-v4.1-flash-1017")).toBe("deepseek");
  expect(brand("https://gw.example.com/v1", "anthropic/claude-sonnet")).toBe("claude");
  expect(brand("https://gw.example.com/v1", "openai/gpt-4o-mini")).toBe("openai");
  expect(brand("https://gw.example.com/v1", "meta-llama/Llama-3.3-70b")).toBe("meta");
  expect(brand("https://gw.example.com/v1", "deepseek-r1-distill-llama-70b")).toBe("deepseek");
});

test("domains match whole labels only", () => {
  expect(brand("https://netflix.ai/v1", "claude-haiku")).toBe("claude");
  expect(brand("https://notopenai.com/v1", "qwen3")).toBe("qwen");
});

test("falls back to the API type", () => {
  expect(brand("https://gw.example.com/v1", "my-model")).toBe("openai");
  expect(brand("https://gw.example.com", "my-model", "anthropic")).toBe("claude");
  expect(brand("http://192.168.1.5:8080/v1", "deepseek-r1", "ollama")).toBe("ollama");
  expect(brand("https:/", "", "openai_compatible")).toBe("openai");
});
