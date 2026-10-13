import type { NavLink } from '~/common';
import { useActivePanel, resolveActivePanel } from '~/Providers';
import { useLocalize } from '~/hooks';

/** Panel title + one-line description so non-technical users know what each tab is for. */
function PanelHeader({ link }: { link: NavLink }) {
  const localize = useLocalize();
  if (link.description == null) {
    return null;
  }
  return (
    <div className="border-b border-border-light px-3 pb-2 pt-3">
      <h2 className="text-sm font-semibold text-text-primary">{localize(link.title)}</h2>
      <p className="mt-0.5 text-xs leading-snug text-text-secondary">
        {localize(link.description)}
      </p>
    </div>
  );
}

export default function Nav({ links }: { links: NavLink[] }) {
  const { active } = useActivePanel();
  const effectiveActive = resolveActivePanel(active, links);
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto overflow-x-hidden text-text-primary">
      {links.map((link) =>
        link.id === effectiveActive && link.Component ? (
          <div key={link.id} className="flex min-h-0 flex-1 flex-col">
            <PanelHeader link={link} />
            <div className="min-h-0 flex-1 overflow-y-auto">
              <link.Component />
            </div>
          </div>
        ) : null,
      )}
    </div>
  );
}
