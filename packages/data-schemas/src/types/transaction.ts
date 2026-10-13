export interface TransactionData {
  user: string;
  conversationId: string;
  tokenType: string;
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  readTokens?: number;
  messageId?: string;
  inputTokenCount?: number;
  rateDetail?: Record<string, number>;
  litellmRequestId?: string;
  /** Ids de TODAS as chamadas da mensagem; o custo real é a soma deles. */
  litellmRequestIds?: string[];
  /** A estimativa desta linha foi descontada do saldo (orçamento ligado). */
  balanceDebited?: boolean;
  /** Custo real já conhecido na escrita (ex.: header da LiteLLM na imagem). */
  realCostUsd?: number;
  litellmCostUsd?: number;
  costReconcileStatus?: 'ok' | 'zero_cost' | 'price_mismatch' | 'unverified' | 'shared_id';
  costReconciledAt?: Date;
}
