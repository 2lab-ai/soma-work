/**
 * This agent's version — the `hello` frame's `agentVersion`. Kept equal to package.json by a test. 0.3.0 (RN-8, #1539):
 * it mirrors a turn's conversation when the spawn asks (`spawn.mirror`); the main side asks only from this version on
 * (`agentAtLeast(…, NODE_MIRROR_AGENT_VERSION)`). 0.2.0 (RN-7, #1538): it answers the control connection's `read`
 * (`agentAtLeast(…, NODE_READS_AGENT_VERSION)`).
 */
export const AGENT_VERSION = '0.3.0';
