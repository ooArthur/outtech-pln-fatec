import { useCallback, useMemo } from 'react';
import type { EToolResources, EndpointFileConfig, FileConfig } from 'librechat-data-provider';
import { resolveModelDocumentRoute } from '~/utils/modelDocumentRoute';
import { useGetModelPricingQuery } from '~/data-provider';
import { findEntry } from '~/hooks/useModelCostInfo';

export interface UseModelDocumentRouteParams {
  endpoint?: string | null;
  endpointType?: string | null;
  /** Provider do agente salvo, quando houver. */
  provider?: string | null;
  model?: string | null;
  useResponsesApi?: boolean;
}

/** Destino de um arquivo pelo modelo: `context` quando ele não lê o documento cru. */
export type ModelDocumentRouter = (
  file: File,
  fileConfig: FileConfig | null,
  endpointFileConfig: EndpointFileConfig,
) => EToolResources.context | undefined;

/**
 * Lê no catálogo de modelos (`supportsDocumentInput`, vindo do `supports_pdf_input` da LiteLLM)
 * se o modelo da conversa aceita documento cru, e devolve a decisão por arquivo de
 * `resolveModelDocumentRoute`. O catálogo é procurado sob o provider do agente salvo, que é o
 * endpoint que de fato atende o modelo.
 */
export default function useModelDocumentRoute({
  endpoint,
  endpointType,
  provider,
  model,
  useResponsesApi,
}: UseModelDocumentRouteParams): ModelDocumentRouter {
  const { data: pricingConfig } = useGetModelPricingQuery();
  const declaredDocumentSupport = useMemo(
    () => findEntry(pricingConfig, provider ?? endpoint, model)?.pricing?.supportsDocumentInput,
    [pricingConfig, provider, endpoint, model],
  );

  return useCallback<ModelDocumentRouter>(
    (file, fileConfig, endpointFileConfig) =>
      resolveModelDocumentRoute(
        {
          endpoint,
          endpointType,
          provider,
          model,
          useResponsesApi,
          declaredDocumentSupport,
          fileConfig,
          endpointFileConfig,
        },
        file,
      ),
    [endpoint, endpointType, provider, model, useResponsesApi, declaredDocumentSupport],
  );
}
