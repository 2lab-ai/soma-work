/** How an order of a project's chat travels into a thread, on the message that carries it. */

export interface ProjectOrderSend {
  /** The order's number. It is the message's `dashboardClientRef`: the thread's turn is recorded under it. */
  id: string;
  title: string;
  /** Who let its person's words into the project, when they may not instruct it. */
  letInBy?: string;
  /** The chat gave it by itself: no person's words are in it. */
  own?: true;
  /** It answers the question the task asks: that closes as it goes in, and a second answer finds none open. */
  answers?: true;
}

/** The chat chose the task itself, so that the person has the same pull request open elsewhere is no reason to ask. */
export const projectOrderRoute = ({ letInBy, own }: ProjectOrderSend) => ({
  userTaskSameWorkOk: true as const,
  ...(own ? {} : { personsOrder: true as const }),
  ...(letInBy ? { projectLetInBy: letInBy } : {}),
});

/** Whether a message's ref is an order's number, and so its words the host's (`newChatId('o')`). */
export const isOrderRef = (ref: string | undefined): boolean => !!ref?.startsWith('o-');
