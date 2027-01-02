/**
 * Feature switches.
 *
 * agents — Agent Hub and the slash-command agents (`/cleanup`, `/today`, `/unsubscribe`, `/money`, `/orders`…) in
 * AgentChat: the Agents view, the `/` picker's agent list and the agents' prompts and analytics tools. With it off,
 * AgentChat answers with the primary agent only.
 */
export const FEATURES = {
  agents: true,
} as const;
