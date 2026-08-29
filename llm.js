// Shared LLM client + provider config. Used by agent.js (the task loop) and memory.js (the
// per-answer memory update) so the DeepSeek-vs-Grok choice lives in exactly one place.
// Separate from agent.js's `LOGIN_PROVIDERS` (wallet sign-in methods).
import OpenAI from "openai";

const PROVIDERS = {
  grok: {
    apiKey: process.env.XAI_API_KEY,
    baseURL: "https://api.x.ai/v1",
    model: "grok-4.5",
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-v4-flash",
  },
};

const providerName = process.env.MODEL_PROVIDER || "deepseek";
export const provider = PROVIDERS[providerName];
if (!provider) {
  throw new Error(`Unknown MODEL_PROVIDER "${providerName}" — expected one of: ${Object.keys(PROVIDERS).join(", ")}`);
}
if (!provider.apiKey) {
  throw new Error(`MODEL_PROVIDER=${providerName} but its API key is missing from .env`);
}

export const llm = new OpenAI({
  apiKey: provider.apiKey,
  baseURL: provider.baseURL,
});
