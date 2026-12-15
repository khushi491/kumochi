import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { EveLanguageModel } from "eve";

/**
 * Pluggable model selection. Nothing here calls a paid API unless the operator
 * explicitly chooses a paid provider AND sets KUMOCHI_ALLOW_PAID_MODELS=true.
 *
 * KUMOCHI_MODEL_PROVIDER:
 *   ollama (default) - local Ollama via its OpenAI-compatible endpoint (free)
 *   local            - any local OpenAI-compatible server (LM Studio, llama.cpp, vLLM)
 *   gateway          - a Vercel AI Gateway model id (may cost money; needs opt-in)
 *   unconfigured     - returns a model that fails every call with a clear message
 */
export interface ModelSelection {
  model: EveLanguageModel | string;
  contextWindowTokens?: number;
}

class UnconfiguredModel {
  readonly specificationVersion = "v3" as const;
  readonly provider = "kumochi-unconfigured";
  readonly modelId: string;
  readonly supportedUrls = {};
  constructor(reason: string) {
    this.modelId = reason;
  }
  private fail(): never {
    throw new Error(
      "Kumochi model is not configured: " +
        this.modelId +
        ". Use a local model (KUMOCHI_MODEL_PROVIDER=ollama) or opt in to a paid provider explicitly.",
    );
  }
  async doGenerate(): Promise<never> {
    this.fail();
  }
  async doStream(): Promise<never> {
    this.fail();
  }
}

export function selectModel(env: NodeJS.ProcessEnv = process.env): ModelSelection {
  const provider = (env.KUMOCHI_MODEL_PROVIDER ?? "ollama").toLowerCase();
  const allowPaid = env.KUMOCHI_ALLOW_PAID_MODELS === "true";

  if (provider === "ollama" || provider === "local") {
    const baseURL =
      env.KUMOCHI_MODEL_BASE_URL ??
      (provider === "ollama" ? "http://127.0.0.1:11434/v1" : "http://127.0.0.1:1234/v1");
    const modelId = env.KUMOCHI_MODEL_ID ?? (provider === "ollama" ? "gpt-oss:20b" : "local-model");
    const local = createOpenAICompatible({ name: provider, baseURL, includeUsage: true });
    const ctx = Number(env.KUMOCHI_MODEL_CONTEXT_TOKENS ?? 64_000);
    return { model: local(modelId), contextWindowTokens: Number.isFinite(ctx) ? ctx : 64_000 };
  }

  if (provider === "gateway") {
    if (!allowPaid) {
      return { model: new UnconfiguredModel("gateway selected but KUMOCHI_ALLOW_PAID_MODELS is not true") as unknown as EveLanguageModel };
    }
    return { model: env.KUMOCHI_MODEL_ID ?? "openai/gpt-6-luna-fast" };
  }

  return { model: new UnconfiguredModel("unknown KUMOCHI_MODEL_PROVIDER '" + provider + "'") as unknown as EveLanguageModel };
}
