import {
  inferMimeType,
  EToolResources,
  isModelDocumentCapable,
  resolveUploadLLMDeliveryPath,
} from 'librechat-data-provider';
import type { EndpointFileConfig, FileConfig } from 'librechat-data-provider';

/** O que decide se o modelo da conversa lê o arquivo cru. */
export interface ModelDocumentRouteContext {
  /** Endpoint da conversa (para `custom`, o nome dado pelo admin; `agents` com agente salvo). */
  endpoint?: string | null;
  endpointType?: string | null;
  /** Provider do agente salvo, quando houver: é sob ele que a política de arquivos vale. */
  provider?: string | null;
  /** O modelo que vai ler o anexo (pode ser alias de proxy). */
  model?: string | null;
  useResponsesApi?: boolean;
  /** `supportsDocumentInput` do catálogo de modelos; `undefined` = não declarado. */
  declaredDocumentSupport?: boolean;
  fileConfig: FileConfig | null;
  endpointFileConfig: EndpointFileConfig;
}

/**
 * Destino de um anexo de conversa no upload unificado, pelo eixo que o servidor não vê: o modelo.
 *
 * O servidor escolhe o caminho pelo endpoint e pelo tipo (`resolveUploadLLMDeliveryPath`): PDF
 * vai cru (`provider`) para todo endpoint que aceita documento, inclusive o `custom` da LiteLLM,
 * que serve modelos que leem documento e modelos que respondem 400 ao recebê-lo. Quem sabe é o
 * catálogo, por modelo (`isModelDocumentCapable`).
 *
 * Devolve `context` (extração de texto, que todo modelo lê) só quando o servidor entregaria o
 * documento cru e o modelo não o lê; `undefined` deixa o destino com o servidor. Mídia (imagem,
 * áudio, vídeo) fica sempre com o servidor: é outro eixo de capacidade.
 */
export function resolveModelDocumentRoute(
  ctx: ModelDocumentRouteContext,
  file: File,
): EToolResources.context | undefined {
  const mimeType = inferMimeType(file.name, file.type);
  if (
    !mimeType ||
    mimeType.startsWith('image/') ||
    mimeType.startsWith('audio/') ||
    mimeType.startsWith('video/')
  ) {
    return undefined;
  }

  /* O mesmo cálculo do servidor, com o endpoint em que ele aplica a política: o provider do
   * agente salvo, senão o endpoint da conversa. */
  const deliveryPath = resolveUploadLLMDeliveryPath({
    mimeType,
    endpointConfig: ctx.endpointFileConfig,
    fileConfig: ctx.fileConfig ?? undefined,
    endpoint: ctx.provider ?? ctx.endpoint ?? undefined,
    useResponsesApi: ctx.useResponsesApi,
  });
  if (deliveryPath !== 'provider') {
    return undefined;
  }

  const documentCapable = isModelDocumentCapable({
    endpoint: ctx.endpoint,
    endpointType: ctx.endpointType,
    provider: ctx.provider,
    model: ctx.model,
    useResponsesApi: ctx.useResponsesApi,
    declaredSupport: ctx.declaredDocumentSupport,
  });
  return documentCapable ? undefined : EToolResources.context;
}
