import { memo } from 'react';
import { ClaudeIcon, XAIcon, MoonshotIcon } from '@librechat/client';
import { cn } from '~/utils';

/**
 * Brand-logo detection by model / endpoint / group name.
 *
 * Custom endpoints (Bedrock, LiteLLM and other proxies) don't appear in
 * `KnownEndpoints`, so the only reliable signal for the provider is the model
 * name itself (e.g. `gpt-4o`, `gemini-2.0`, `llama-3.1`). Matching by name lets
 * the correct provider logo appear anywhere a model is shown — the message
 * avatar, the conversation list and the model selector.
 *
 * Image assets live in `client/public/assets` (served at `/assets`). Brand
 * marks that ship as React components come from `@librechat/client`.
 */

export type ModelIconMatch =
  | { type: 'component'; Component: React.FC<{ className?: string; size?: number }>; className?: string; name: string }
  | { type: 'asset'; src: string; name: string };

type Matcher = { test: RegExp; match: ModelIconMatch };

/**
 * Order matters: more specific patterns first. `grok`/`xai` is checked before
 * `groq` to avoid the two colliding, and `\bllama` uses a word boundary so it
 * does not match the `ollama` runtime.
 */
const matchers: Matcher[] = [
  { test: /claude|anthropic/i, match: { type: 'component', Component: ClaudeIcon, name: 'Claude' } },
  {
    test: /grok|\bxai\b/i,
    match: { type: 'component', Component: XAIcon, className: 'text-black dark:text-white', name: 'Grok' },
  },
  { test: /\bgroq\b/i, match: { type: 'asset', src: 'assets/groq.png', name: 'Groq' } },
  { test: /moonshot|\bkimi\b/i, match: { type: 'component', Component: MoonshotIcon, name: 'Moonshot' } },
  { test: /gemini|gemma|learnlm|\bpalm\b|\bbison\b|\bgoogle\b/i, match: { type: 'asset', src: 'assets/google.svg', name: 'Google' } },
  { test: /chatgpt|\bgpt[-\d]|openai|davinci|dall-?e|\bo[1-9](?:-|\b)/i, match: { type: 'asset', src: 'assets/openai.svg', name: 'OpenAI' } },
  { test: /deepseek/i, match: { type: 'asset', src: 'assets/deepseek.svg', name: 'DeepSeek' } },
  { test: /mistral|mixtral|codestral|ministral|pixtral|magistral/i, match: { type: 'asset', src: 'assets/mistral.png', name: 'Mistral' } },
  { test: /\bqwen|\bqwq\b/i, match: { type: 'asset', src: 'assets/qwen.svg', name: 'Qwen' } },
  { test: /cohere|command-?r|\baya\b/i, match: { type: 'asset', src: 'assets/cohere.png', name: 'Cohere' } },
  { test: /perplexity|\bsonar\b/i, match: { type: 'asset', src: 'assets/perplexity.png', name: 'Perplexity' } },
  { test: /nvidia|nemotron/i, match: { type: 'asset', src: 'assets/nvidia.svg', name: 'NVIDIA' } },
  { test: /\bphi-?[1-9]|\bphi\b/i, match: { type: 'asset', src: 'assets/microsoft.svg', name: 'Phi' } },
  { test: /\bllama|meta-llama|meta-ai/i, match: { type: 'asset', src: 'assets/meta.svg', name: 'Meta' } },
];

/**
 * Returns the brand-logo descriptor for the first matching value, or `null` when
 * no provider can be inferred from the given names.
 */
export const detectModelIcon = (
  ...values: Array<string | null | undefined>
): ModelIconMatch | null => {
  const haystack = values.filter(Boolean).join(' ');
  if (!haystack) {
    return null;
  }
  for (const { test, match } of matchers) {
    if (test.test(haystack)) {
      return match;
    }
  }
  return null;
};

/** Renders a detected provider logo, handling both component- and image-based marks. */
function ModelProviderIconComponent({
  match,
  className = '',
  size,
}: {
  match: ModelIconMatch;
  className?: string;
  size?: number;
}) {
  if (match.type === 'component') {
    const Icon = match.Component;
    return <Icon className={cn(className, match.className)} size={size} />;
  }
  return <img className={className} src={match.src} alt={`${match.name} Icon`} />;
}

export const ModelProviderIcon = memo(ModelProviderIconComponent);
