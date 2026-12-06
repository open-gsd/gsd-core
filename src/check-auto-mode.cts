/**
 * `check auto-mode` state — whether the workflow's auto-advance / auto-chain flags are on
 * (#5139, epic #5056, design D5). Not a gate: it reports configuration.
 *
 * Reads `workflow.auto_advance` and `workflow._auto_chain_active` NESTED-ONLY, through the same
 * reader as the gates (`gate-config.cts`), so `check auto-mode` answers exactly what
 * `config-get workflow.auto_advance` / `config-get workflow._auto_chain_active` answer. A
 * top-level `auto_advance` / `_auto_chain_active` is never read. Returns plain data; the router
 * formats it.
 */

import { readWorkflowConfigValue } from './gate-config.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';

export interface AutoModeState {
  active: boolean;
  source: 'none' | 'auto_chain' | 'auto_advance' | 'both';
  auto_chain_active: boolean;
  auto_advance: boolean;
}

function flag(ctx: ProjectContext, dotKey: string): boolean {
  const resolved = readWorkflowConfigValue(ctx, dotKey);
  return Boolean(resolved.found ? resolved.value ?? false : false);
}

export function readAutoModeState(ctx: ProjectContext): AutoModeState {
  requireProjectContext(ctx, 'readAutoModeState');
  const autoAdvance = flag(ctx, 'workflow.auto_advance');
  const autoChainActive = flag(ctx, 'workflow._auto_chain_active');
  let source: AutoModeState['source'] = 'none';
  if (autoChainActive && autoAdvance) source = 'both';
  else if (autoChainActive) source = 'auto_chain';
  else if (autoAdvance) source = 'auto_advance';
  return {
    active: autoChainActive || autoAdvance,
    source,
    auto_chain_active: autoChainActive,
    auto_advance: autoAdvance,
  };
}
