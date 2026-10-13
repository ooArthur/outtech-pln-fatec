import { useMemo } from 'react';
import StackedMCPIcons from '~/components/MCP/StackedMCPIcons';
import { useBadgeRowContext } from '~/Providers';
import { cn } from '~/utils';

/**
 * Lightweight indicator shown in the chat input footer with the number of
 * currently active MCP servers. Renders nothing when none are active.
 * MCP selection itself lives in the tools dropdown (MCPSubMenu).
 */
export default function MCPActiveCount() {
  const context = useBadgeRowContext();
  const manager = context?.mcpServerManager;

  const selectedServers = useMemo(() => {
    if (!manager?.mcpValues || manager.mcpValues.length === 0) {
      return [];
    }
    const selectedSet = new Set(manager.mcpValues);
    return manager.selectableServers?.filter((s) => selectedSet.has(s.serverName)) ?? [];
  }, [manager?.selectableServers, manager?.mcpValues]);

  const count = manager?.mcpValues?.length ?? 0;

  if (count === 0) {
    return null;
  }

  const title = selectedServers.map((s) => s.config?.title || s.serverName).join(', ');

  return (
    <div
      className={cn(
        'inline-flex h-9 items-center justify-center gap-1.5 rounded-full px-2.5',
        'border border-border-medium bg-transparent text-sm font-medium text-text-primary shadow-sm',
      )}
      title={title}
      aria-label={`${count} MCP`}
    >
      <StackedMCPIcons selectedServers={selectedServers} maxIcons={3} iconSize="sm" />
      <span>{count}</span>
    </div>
  );
}
