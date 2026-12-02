/**
 * Grok client — minimal port of World Hub's src/lib/grokClient.js.
 * OpenAI-compatible wrapper pointed at x.ai's API. Single env var: XAI_API_KEY.
 *
 * Usage: const grok = getGrokClient(); await grok.chat.completions.create({...});
 */
import OpenAI from 'openai';
import { inspectEnvValueHygiene } from './envHygiene.js';

let cached: OpenAI | null = null;

export function getGrokApiKey(env: Record<string, string | undefined> = process.env): string {
  const apiKey = env.XAI_API_KEY;
  if (!apiKey) throw new Error('[grok] XAI_API_KEY not set');
  const issues = inspectEnvValueHygiene(apiKey);
  if (issues.length > 0) {
    throw new Error(`[grok] XAI_API_KEY is malformed (${issues.join(',')})`);
  }
  return apiKey;
}

export function getOptionalGrokApiKey(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!env.XAI_API_KEY) return undefined;
  return getGrokApiKey(env);
}

export function getGrokClient(): OpenAI {
  if (cached) return cached;
  const apiKey = getGrokApiKey();
  cached = new OpenAI({
    apiKey,
    baseURL: 'https://api.x.ai/v1',
  });
  return cached;
}

export function resetGrokClientForTest(): void {
  cached = null;
}
