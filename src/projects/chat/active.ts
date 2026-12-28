/** The process's project chats, for what is wired apart from them: the pages, the tasks' turns, archiving and deleting. */

import type { ProjectChats } from './service';

let active: ProjectChats | undefined;

export function setProjectChats(next: ProjectChats | undefined): void {
  active = next;
}

/** Absent until `index.ts` wires them, and in tests that do not. */
export const getProjectChats = (): ProjectChats | undefined => active;

/** `growing`: only the reply that is being written grew. */
export type ChatHeard = (projectId: string, growing: boolean) => void;
const listeners = new Set<ChatHeard>();

export function onProjectChat(heard: ChatHeard): () => void {
  listeners.add(heard);
  return () => listeners.delete(heard);
}

export function projectChatChanged(projectId: string, growing: boolean): void {
  for (const heard of listeners) heard(projectId, growing);
}
