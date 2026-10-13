import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/extend-expect';
import { render, fireEvent, screen } from '@testing-library/react';
import type { MutableSnapshot } from 'recoil';

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      sidebarExpanded: atom({ key: 'mock-sidebarExpanded', default: true }),
    },
  };
});

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
}));

jest.mock('~/hooks', () => ({
  useChatHelpers: () => ({}),
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/hooks/Nav/useUnifiedSidebarLinks', () => ({
  __esModule: true,
  default: () => [],
}));

jest.mock('~/Providers', () => ({
  ChatContext: { Provider: ({ children }: { children: React.ReactNode }) => <>{children}</> },
  ChatFormProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ActivePanelProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock('~/components/SidePanel/Nav', () => ({
  __esModule: true,
  default: () => <div data-testid="side-panel-nav" />,
}));

jest.mock('../ExpandedPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="expanded-panel" />,
}));

/* A gaveta móvel não entra aqui (`useMediaQuery` é falso): só o carregamento dela pesaria. */
jest.mock('../mobile', () => ({
  MobileHeader: () => null,
  MobileBottomBar: () => null,
  MobileShortcutTargets: () => null,
}));

jest.mock('~/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
}));

import UnifiedSidebar from '../UnifiedSidebar';
import store from '~/store';

const COLLAPSED_WIDTH = 52;
const EXPANDED_MIN = 220;

function renderSidebar(initializeState?: (snapshot: MutableSnapshot) => void) {
  return render(
    <RecoilRoot initializeState={initializeState}>
      <MemoryRouter>
        <UnifiedSidebar />
      </MemoryRouter>
    </RecoilRoot>,
  );
}

function drag(separator: HTMLElement, clientX: number, release = true) {
  fireEvent.mouseDown(separator);
  fireEvent.mouseMove(document, { clientX });
  if (release) {
    fireEvent.mouseUp(document);
  }
}

describe('UnifiedSidebar resize', () => {
  let rafSpy: jest.SpyInstance;

  beforeEach(() => {
    localStorage.clear();
    rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    rafSpy.mockRestore();
  });

  const getAside = () => screen.getByRole('complementary');
  const getSeparator = () => screen.getByRole('separator');

  it('widens on drag, clamped to 40% of the window', () => {
    renderSidebar();
    drag(getSeparator(), 5000);
    const max = window.innerWidth * 0.4;
    expect(getAside()).toHaveStyle({ width: `${max}px` });
    expect(Number(localStorage.getItem('side:width'))).toBe(Math.round(max));
  });

  it('shrinks on drag down to the minimum width', () => {
    renderSidebar();
    drag(getSeparator(), 150);
    expect(getAside()).toHaveStyle({ width: `${EXPANDED_MIN}px` });
  });

  it('snaps closed when dragged past the collapse threshold', () => {
    renderSidebar();
    drag(getSeparator(), 100, false);
    expect(getAside()).toHaveStyle({ width: `${COLLAPSED_WIDTH}px` });
  });

  it('expands again when the handle is dragged out from the collapsed rail', () => {
    renderSidebar((snapshot) => snapshot.set(store.sidebarExpanded, false));
    expect(getAside()).toHaveStyle({ width: `${COLLAPSED_WIDTH}px` });
    drag(getSeparator(), 300);
    expect(getAside()).toHaveStyle({ width: '300px' });
  });

  it('keyboard: shrinking at the minimum collapses the sidebar', () => {
    localStorage.setItem('side:width', String(EXPANDED_MIN));
    renderSidebar();
    fireEvent.keyDown(getSeparator(), { key: 'ArrowLeft' });
    expect(getAside()).toHaveStyle({ width: `${COLLAPSED_WIDTH}px` });
  });

  it('keyboard: growing from collapsed re-expands', () => {
    renderSidebar((snapshot) => snapshot.set(store.sidebarExpanded, false));
    fireEvent.keyDown(getSeparator(), { key: 'ArrowRight' });
    expect(getAside()).not.toHaveStyle({ width: `${COLLAPSED_WIDTH}px` });
  });

  it('restores the persisted width, clamped to the new minimum', () => {
    localStorage.setItem('side:width', '80');
    renderSidebar();
    expect(getAside()).toHaveStyle({ width: `${EXPANDED_MIN}px` });
  });
});
