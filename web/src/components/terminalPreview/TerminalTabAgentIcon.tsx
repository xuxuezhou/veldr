// Colored vector agent icon for terminal tabs (used in Workspace.tsx with a
// minimal 2-line hook so edits to Workspace.tsx stay tiny and collision-free).
import { SquareTerminal } from 'lucide-react';
import { memo } from 'react';
import { agentOf } from '../../lib/machine';
import { useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { AgentIcon } from '../AgentIcon';

export const TerminalTabAgentIcon = memo(function TerminalTabAgentIcon({ m, tab }: { m: string; tab: L.Tab }) {
  const agent = useTerms((s) => {
    const terms = s.machines[m]?.terminals;
    if (!terms) return undefined;
    // Prefer the focused terminal of the tab, else the first terminal with a detected agent.
    const focused = terms[tab.focused];
    const focusedAgent = agentOf(focused);
    if (focusedAgent) return focusedAgent;
    for (const addr of L.terminalsOf(tab.root)) {
      const a = agentOf(terms[addr]);
      if (a) return a;
    }
    return undefined;
  });

  if (!agent) return <SquareTerminal className="tab-kind" />;
  return <AgentIcon kind={agent} className="tab-kind" />;
});
