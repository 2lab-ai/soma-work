/**
 * This agent's version — the `hello` frame's `agentVersion`. Kept equal to package.json by a test. 0.2.0 (RN-7, #1538): it
 * answers the control connection's `read`; the main side sends one only from this version on (`agentAnswersReads`).
 */
export const AGENT_VERSION = '0.2.0';
