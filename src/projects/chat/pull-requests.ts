/** Pull requests by their addresses: people, tasks and models write the same one in several ways. */

/** One pull request, however its address is written. */
export function prKey(url: string): string | undefined {
  const [, repo, number] = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?![\w-])/i.exec(url) ?? [];
  return repo && `${repo.toLowerCase()}#${number}`;
}

/** The bare address of a pull request. What a model writes after one goes no further. */
export const prUrl = (url: string): string | undefined =>
  /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?:[/?#]\S*)?$/i.exec(url.trim())?.[1];
