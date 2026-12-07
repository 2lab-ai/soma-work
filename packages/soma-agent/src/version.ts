/**
 * This agent's version — the `hello` frame's `agentVersion`. Kept equal to package.json by a test. 0.4.0 (RN-9, #1540):
 * it works in a card's chosen checkout (a spawn frame's `checkout`) and answers the control connection's `path-facts`;
 * the main side sends either only from this version on (`agentWorksInCheckouts`). RN-7 (#1538) takes 0.2.0 and RN-8a
 * (#1627) 0.3.0 — this one merges after them.
 */
export const AGENT_VERSION = '0.4.0';
