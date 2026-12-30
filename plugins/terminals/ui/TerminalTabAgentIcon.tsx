import { SquareTerminal } from 'lucide-react';
import { memo } from 'react';
import { agentOf } from '@host/machine';
import { useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';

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
