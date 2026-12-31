/**
 * This agent's version — the `hello` frame's `agentVersion`. Kept equal to package.json by a test. 0.7.1: after an
 * accepted connection was lost it looks for the main side every half second for ten minutes, and a turn waits for its
 * session's earlier one to end (`NODE_WAITS_AGENT_VERSION`: the main side gives it the time). 0.7.0: of a plugin
 * bundle it lacks, it fetches only the files no other bundle here holds (`profile-read` of a `plugin-index`; from a
 * main side that has none, the whole bundle as before). 0.6.0 (RN-10b, #1676): a turn whose `open-channel` carries
 * `resume` runs on a resumable turn link and survives a short connection drop (`resume-turn` · `resume-channel` ·
 * `resume-refused`); the main side sends `resume` only from this version on
 * (`agentAtLeast(…, NODE_RESUME_AGENT_VERSION)`). 0.5.0 (RN-10a, #1675):
 * it updates itself when the main side offers a newer bundle (control `update`; `NODE_UPDATE_AGENT_VERSION`) — the main
 * side offers an update whenever the bundle it serves names a later version than this, so a change on the node's side
 * ships by bumping this (and package.json). 0.4.0 (RN-9, #1540):
 * it works in a card's chosen checkout (a spawn frame's `checkout`) and answers the control connection's `path-facts`;
 * the main side sends either only from this version on (`agentAtLeast(…, NODE_CHECKOUT_AGENT_VERSION)`). 0.3.0 (RN-8,
 * #1539): it mirrors a turn's conversation when the spawn asks (`spawn.mirror`; `NODE_MIRROR_AGENT_VERSION`). 0.2.0
 * (RN-7, #1538): it answers the control connection's `read` (`NODE_READS_AGENT_VERSION`).
 */
export const AGENT_VERSION = '0.7.1';
