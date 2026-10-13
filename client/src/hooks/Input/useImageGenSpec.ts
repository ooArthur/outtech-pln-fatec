import { useCallback, useMemo, useRef } from 'react';
import { useRecoilValue } from 'recoil';
import { LocalStorageKeys } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import { useGetConversation, useNewConvo } from '~/hooks';
import { useAssistantsMapContext } from '~/Providers';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import useLocalStorage from '~/hooks/useLocalStorageAlt';
import useSelectMention from './useSelectMention';
import store from '~/store';

type PreviousSelection =
  | { type: 'spec'; specName: string }
  | {
      type: 'endpoint';
      endpoint: string;
      model?: string;
      agent_id?: string;
      assistant_id?: string;
    };

/**
 * Drives the "Criar imagem" shortcut: toggles the conversation to the admin-designated
 * image-generation spec (modelSpec.imageGen === true) and back to whatever was selected
 * before, without persisting any state — a page reload always resets to inactive.
 */
export default function useImageGenSpec() {
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const assistantsMap = useAssistantsMapContext();
  const getConversation = useGetConversation(0);
  const { newConversation } = useNewConvo();

  const modelSpecs = useMemo(() => startupConfig?.modelSpecs?.list ?? [], [startupConfig]);
  const imageGenSpec = useMemo<TModelSpec | undefined>(
    () => modelSpecs.find((spec) => spec.imageGen === true),
    [modelSpecs],
  );

  const currentSpec = useRecoilValue(store.conversationSpecByIndex(0));
  const isActive = imageGenSpec != null && currentSpec === imageGenSpec.name;

  const [isPinned, setIsPinned] = useLocalStorage<boolean>(
    `${LocalStorageKeys.LAST_IMAGE_GEN_TOGGLE_}pinned`,
    false,
  );

  const previousRef = useRef<PreviousSelection | null>(null);

  const { onSelectSpec, onSelectEndpoint } = useSelectMention({
    modelSpecs,
    assistantsMap,
    endpointsConfig: endpointsConfig ?? {},
    getConversation,
    newConversation,
    returnHandlers: true,
  });

  const toggle = useCallback(() => {
    if (!imageGenSpec) {
      return;
    }

    if (isActive) {
      const previous = previousRef.current;
      previousRef.current = null;

      if (previous?.type === 'spec') {
        const spec = modelSpecs.find((s) => s.name === previous.specName);
        if (spec) {
          onSelectSpec?.(spec);
          return;
        }
      }
      if (previous?.type === 'endpoint') {
        onSelectEndpoint?.(previous.endpoint, {
          model: previous.model,
          agent_id: previous.agent_id,
          assistant_id: previous.assistant_id,
        });
        return;
      }
      const defaultSpec = modelSpecs.find((s) => s.default);
      if (defaultSpec) {
        onSelectSpec?.(defaultSpec);
      }
      return;
    }

    const conversation = getConversation();
    if (conversation?.spec) {
      previousRef.current = { type: 'spec', specName: conversation.spec };
    } else if (conversation?.endpoint) {
      previousRef.current = {
        type: 'endpoint',
        endpoint: conversation.endpoint,
        model: conversation.model ?? undefined,
        agent_id: conversation.agent_id ?? undefined,
        assistant_id: conversation.assistant_id ?? undefined,
      };
    } else {
      previousRef.current = null;
    }
    onSelectSpec?.(imageGenSpec);
  }, [imageGenSpec, isActive, modelSpecs, getConversation, onSelectSpec, onSelectEndpoint]);

  return { imageGenSpec, isActive, toggle, isPinned, setIsPinned };
}
