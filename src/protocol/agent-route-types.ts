/** A command route with explicit argv semantics (agent-command.ts). */
export interface AgentCommand {
  agent: string;
  args: string[];
}

/** Legacy bare agent name or a parameterized command. */
export type AgentRoute = string | AgentCommand;
