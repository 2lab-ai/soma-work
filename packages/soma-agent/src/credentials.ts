/**
 * The node's credentials (#1528, .prd/42 §6): its id at the main host, the main origin, its key pair and its work root,
 * in `<agent home>/credentials.json` — mode 0600 in a 0700 folder, written atomically. The private key never leaves
 * this file except to sign a challenge. A file that is there but cannot be read is an error, never "not registered".
 */
import * as fs from 'node:fs';
import { makeDir, readJsonFile, writeFileAtomic } from './fs-util';
import { createFileExclusive } from './ownership';
import type { AgentPaths } from './paths';

export interface NodeCredentials {
  readonly version: 1;
  readonly nodeId: string;
  /** The main host's origin (`https://…`, or `http://` on this machine). */
  readonly url: string;
  readonly name: string;
  readonly workRoot: string;
  /** Base64 DER SPKI — the half the main host has. */
  readonly publicKey: string;
  /** Base64 DER PKCS#8. */
  readonly privateKey: string;
  readonly registeredAt: string;
}

export class CredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialsError';
  }
}

const FIELDS = ['version', 'nodeId', 'url', 'name', 'workRoot', 'publicKey', 'privateKey', 'registeredAt'] as const;

export function readCredentials(paths: AgentPaths): NodeCredentials | undefined {
  let value: unknown;
  try {
    value = readJsonFile(paths.credentials);
  } catch (error) {
    throw new CredentialsError(`cannot read ${paths.credentials}: ${(error as Error).message}`);
  }
  if (value === undefined) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof value !== 'object' || value === null || record.version !== 1) {
    throw new CredentialsError(`${paths.credentials} is not a version 1 credentials file`);
  }
  for (const field of FIELDS) {
    if (field !== 'version' && (typeof record[field] !== 'string' || record[field] === '')) {
      throw new CredentialsError(`${paths.credentials} has no ${field}`);
    }
  }
  const out: Record<string, unknown> = {};
  for (const field of FIELDS) out[field] = record[field];
  return out as unknown as NodeCredentials;
}

export function writeCredentials(paths: AgentPaths, credentials: NodeCredentials): void {
  makeDir(paths.home, 0o700);
  writeFileAtomic(paths.credentials, `${JSON.stringify(credentials, null, 2)}\n`, 0o600);
}

/** Write the credentials only when there are none (never over a file that is there): whether it did. */
export function createCredentials(paths: AgentPaths, credentials: NodeCredentials): boolean {
  makeDir(paths.home, 0o700);
  return createFileExclusive(paths.credentials, `${JSON.stringify(credentials, null, 2)}\n`, 0o600);
}

/** Delete the credentials; true when there were some. */
export function deleteCredentials(paths: AgentPaths): boolean {
  if (!fs.existsSync(paths.credentials)) return false;
  fs.rmSync(paths.credentials, { force: true });
  return true;
}
