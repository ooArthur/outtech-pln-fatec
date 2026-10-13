import React, { memo } from 'react';
import { ProviderIcon } from '@librechat/client';
import type { TModelSpec, TEndpointsConfig } from 'librechat-data-provider';
import { EntityEndpointMark, isEntityEndpoint } from '~/components/Endpoints/EntityEndpointMark';
import { detectModelIcon, ModelProviderIcon } from '~/hooks/Endpoint/modelIcons';
import { URLIcon } from '~/components/Endpoints/URLIcon';
import { useProviderIcon } from '~/hooks/Endpoint';
import { getModelSpecIconURL } from '~/utils';

interface SpecIconProps {
  currentSpec: TModelSpec;
  endpointsConfig: TEndpointsConfig;
  /** Avatar of the agent this spec targets, used when the spec defines no icon of its own. */
  agentAvatarURL?: string;
}

const SpecIcon: React.FC<SpecIconProps> = ({ currentSpec, endpointsConfig, agentAvatarURL }) => {
  const iconURL = getModelSpecIconURL(currentSpec, agentAvatarURL);
  const endpoint = currentSpec.preset?.endpoint;
  const { provider, imageURL } = useProviderIcon({ endpoint, endpointsConfig, iconURL });
  const { provider: fallbackProvider } = useProviderIcon({ endpoint, endpointsConfig });

  if (imageURL) {
    return (
      <URLIcon
        iconURL={imageURL}
        altName={currentSpec.name}
        containerStyle={{ width: 20, height: 20 }}
        className="icon-md shrink-0 overflow-hidden rounded-full"
        provider={fallbackProvider}
      />
    );
  }

  if (isEntityEndpoint(iconURL || endpoint)) {
    return <EntityEndpointMark endpoint={iconURL || endpoint} />;
  }

  /**
   * AI Hub (decisão 4): endpoints custom (Bedrock, LiteLLM e outros proxies) não têm provedor
   * no registro, então sem isto toda spec deles caía no ícone genérico. O provedor real só
   * aparece no nome da spec/do modelo. Ícone explícito (imagem ou provedor nomeado) e o
   * provedor do endpoint continuam valendo antes.
   */
  const match =
    provider == null
      ? detectModelIcon(currentSpec.label, currentSpec.name, currentSpec.preset?.model, endpoint)
      : null;
  if (match) {
    return <ModelProviderIcon match={match} className="icon-md shrink-0" size={20} />;
  }

  return (
    <ProviderIcon
      provider={provider}
      model={currentSpec.preset?.model}
      size={20}
      className="icon-md shrink-0"
    />
  );
};

export default memo(SpecIcon);
