import { useEffect } from 'react';
import { useRecoilState } from 'recoil';
import TagManager from 'react-gtm-module';
import { installCloudFrontImageRetry } from '@librechat/client';
import {
  getTokenHeader,
  LocalStorageKeys,
  PermissionTypes,
  Permissions,
  resolveModelSpecEndpoint,
} from 'librechat-data-provider';
import type { TStartupConfig, TUser } from 'librechat-data-provider';
import { cleanupTimestampedStorage } from '~/utils/timestamps';
import { applyBrandingTheme, readCachedBranding } from '~/utils/branding';
import useSpeechSettingsInit from './useSpeechSettingsInit';
import { useHasAccess, useCatalogReady } from '~/hooks';
import { useMCPServersQuery } from '~/data-provider';
import store from '~/store';

export default function useAppStartup({
  startupConfig,
  user,
}: {
  startupConfig?: TStartupConfig;
  user?: TUser;
}) {
  const [defaultPreset, setDefaultPreset] = useRecoilState(store.defaultPreset);
  const canUseMcp = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });

  useSpeechSettingsInit(!!user);
  /** Server metadata may warm after first paint because it powers lightweight
   * navigation affordances. Tool discovery stays owned by visible MCP consumers. */
  const mcpServersReady = useCatalogReady('mcpServers');
  useMCPServersQuery({ enabled: canUseMcp && mcpServersReady });

  /** Clean up old localStorage entries on startup */
  useEffect(() => {
    cleanupTimestampedStorage();
  }, []);

  /** Set the app title */
  useEffect(() => {
    const appTitle = startupConfig?.appTitle ?? '';
    if (!appTitle) {
      return;
    }
    document.title = appTitle;
    localStorage.setItem(LocalStorageKeys.APP_TITLE, appTitle);
  }, [startupConfig]);

  /**
   * Aponta o ícone da aba para o logo do cliente.
   *
   * O <link rel="icon"> do index.html é estático e aponta para o favicon
   * embutido na imagem. Num deploy white-label a aba continuava exibindo a marca
   * de quem construiu a imagem, mesmo com todo o resto trocado — e isso aparece
   * em cada aba aberta, favorito e atalho.
   *
   * `rel~="icon"` casa apenas o token exato `icon`, então não afeta o
   * apple-touch-icon.
   */
  useEffect(() => {
    const iconUrl = startupConfig?.branding?.logoUrl;
    if (!iconUrl) {
      return;
    }

    const links = document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]');
    if (links.length === 0) {
      const link = document.createElement('link');
      link.rel = 'icon';
      link.href = iconUrl;
      document.head.appendChild(link);
      return;
    }

    links.forEach((link) => {
      link.href = iconUrl;
      /** O tipo declarado pode não bater com o asset servido (SVG vs PNG). */
      link.removeAttribute('type');
      link.removeAttribute('sizes');
    });
  }, [startupConfig]);

  /** Cache login branding to avoid FOUC on the login screen */
  useEffect(() => {
    if (startupConfig == null) {
      return;
    }
    const branding = startupConfig.branding;
    if (branding != null && Object.keys(branding).length > 0) {
      localStorage.setItem(LocalStorageKeys.LOGIN_BRANDING, JSON.stringify(branding));
    } else {
      localStorage.removeItem(LocalStorageKeys.LOGIN_BRANDING);
    }
  }, [startupConfig]);

  /** Apply client branding theme (accent color): cache on boot, then server value */
  useEffect(() => {
    applyBrandingTheme(startupConfig?.branding ?? readCachedBranding());
  }, [startupConfig]);

  /** Set the default spec's preset as default */
  useEffect(() => {
    if (defaultPreset && defaultPreset.spec != null) {
      return;
    }

    const modelSpecs = startupConfig?.modelSpecs?.list;

    if (!modelSpecs || !modelSpecs.length) {
      return;
    }

    const defaultSpec = modelSpecs.find((spec) => spec.default);

    if (!defaultSpec) {
      return;
    }

    setDefaultPreset({
      ...defaultSpec.preset,
      endpoint: resolveModelSpecEndpoint(defaultSpec) ?? null,
      iconURL: defaultSpec.iconURL,
      spec: defaultSpec.name,
    });
  }, [defaultPreset, setDefaultPreset, startupConfig?.modelSpecs?.list]);

  useEffect(() => {
    return installCloudFrontImageRetry(startupConfig, { getAuthorizationHeader: getTokenHeader });
  }, [startupConfig]);

  useEffect(() => {
    if (startupConfig?.analyticsGtmId != null && typeof window.google_tag_manager === 'undefined') {
      const tagManagerArgs = {
        gtmId: startupConfig.analyticsGtmId,
      };
      TagManager.initialize(tagManagerArgs);
    }
  }, [startupConfig?.analyticsGtmId]);
}
