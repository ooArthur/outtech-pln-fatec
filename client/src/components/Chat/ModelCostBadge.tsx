import { useState } from 'react';
import { useRecoilValue } from 'recoil';
import { OGDialog, OGDialogTemplate } from '@librechat/client';
import type { ModelCostInfo, ModelCostTier } from '~/hooks/useModelCostInfo';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import store from '~/store';

/**
 * Semáforo de custo do modelo ativo, com detalhe sob demanda.
 *
 * A tela inicial mostra só a faixa e uma frase curta — o número por 1M de tokens não ajuda
 * quem só quer saber "isto vai queimar meus créditos rápido?". O valor exato e a orientação
 * de uso ficam no modal, para quem quer conferir.
 */

const TIER_DOT: Record<ModelCostTier, string> = {
  low: 'bg-green-500',
  medium: 'bg-yellow-500',
  high: 'bg-red-500',
};

const TIER_MESSAGE: Record<ModelCostTier, TranslationKeys> = {
  low: 'com_ui_model_cost_tier_low',
  medium: 'com_ui_model_cost_tier_medium',
  high: 'com_ui_model_cost_tier_high',
};

const TIER_LABEL: Record<ModelCostTier, TranslationKeys> = {
  low: 'com_ui_model_cost_tier_low_label',
  medium: 'com_ui_model_cost_tier_medium_label',
  high: 'com_ui_model_cost_tier_high_label',
};

/**
 * Preço por 1M vai de centavos de centavo a dezenas de dólares: duas casas fixas zerariam
 * os modelos baratos e quatro poluiriam os caros — mínimo 2, máximo 4.
 */
function formatUsd(value: number, language: string): string {
  return new Intl.NumberFormat(language, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(value);
}

export default function ModelCostBadge({ info }: { info: ModelCostInfo }) {
  const localize = useLocalize();
  const language = useRecoilValue(store.lang);
  const [open, setOpen] = useState(false);

  const hasPrice =
    typeof info.inputCostPer1MUsd === 'number' || typeof info.outputCostPer1MUsd === 'number';

  /** Sem faixa e sem preço não há o que dizer — o componente não se renderiza vazio. */
  if (!info.tier && !hasPrice) {
    return null;
  }

  return (
    <>
      {/**
       * Coluna, não linha que quebra: com `flex-wrap`, a mensagem mais longa (custo alto)
       * empurrava o botão para uma segunda linha imprevisível, que terminava atrás do input
       * do chat. Em coluna a altura é determinística e o botão nunca é a vítima da quebra.
       */}
      <div className="animate-fadeIn mt-4 flex max-w-md flex-col items-center gap-1 text-center text-sm text-text-secondary">
        {info.tier && (
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`inline-block size-2 shrink-0 rounded-full ${TIER_DOT[info.tier]}`}
            />
            <span>{localize(TIER_MESSAGE[info.tier])}</span>
          </span>
        )}
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded px-1 underline underline-offset-2 hover:text-text-primary focus:outline-none focus:ring-2 focus:ring-ring-primary"
        >
          {localize('com_ui_model_cost_details')}
        </button>
      </div>

      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogTemplate
          title={info.modelId}
          className="max-w-md"
          showCloseButton
          main={
            <div className="flex flex-col gap-4 text-sm text-text-primary">
              {info.tier && (
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={`inline-block size-2 shrink-0 rounded-full ${TIER_DOT[info.tier]}`}
                  />
                  <span className="font-medium">{localize(TIER_LABEL[info.tier])}</span>
                </div>
              )}

              {hasPrice && (
                <dl className="flex flex-col gap-1">
                  {typeof info.inputCostPer1MUsd === 'number' && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-text-secondary">
                        {localize('com_ui_model_cost_input_label')}
                      </dt>
                      <dd>{formatUsd(info.inputCostPer1MUsd, language)}</dd>
                    </div>
                  )}
                  {typeof info.outputCostPer1MUsd === 'number' && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-text-secondary">
                        {localize('com_ui_model_cost_output_label')}
                      </dt>
                      <dd>{formatUsd(info.outputCostPer1MUsd, language)}</dd>
                    </div>
                  )}
                </dl>
              )}

              {info.usageGuidance && (
                <p className="whitespace-pre-line text-text-secondary">{info.usageGuidance}</p>
              )}

              {(info.provider || info.maxInputTokens || info.supportsVision != null) && (
                <dl className="flex flex-col gap-1 border-t border-border-light pt-3">
                  {info.provider && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-text-secondary">
                        {localize('com_ui_model_cost_provider')}
                      </dt>
                      <dd>{info.provider}</dd>
                    </div>
                  )}
                  {typeof info.maxInputTokens === 'number' && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-text-secondary">
                        {localize('com_ui_model_cost_context')}
                      </dt>
                      <dd>{new Intl.NumberFormat(language).format(info.maxInputTokens)}</dd>
                    </div>
                  )}
                  {info.supportsVision != null && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-text-secondary">
                        {localize('com_ui_model_cost_vision')}
                      </dt>
                      <dd>{localize(info.supportsVision ? 'com_ui_yes' : 'com_ui_no')}</dd>
                    </div>
                  )}
                  {info.supportsFunctionCalling != null && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-text-secondary">{localize('com_ui_model_cost_tools')}</dt>
                      <dd>{localize(info.supportsFunctionCalling ? 'com_ui_yes' : 'com_ui_no')}</dd>
                    </div>
                  )}
                </dl>
              )}

              <p className="text-xs text-text-tertiary">
                {localize(
                  info.priceSource === 'manual'
                    ? 'com_ui_model_cost_note_manual'
                    : 'com_ui_model_cost_note_litellm',
                )}
              </p>
            </div>
          }
          buttons={null}
        />
      </OGDialog>
    </>
  );
}
