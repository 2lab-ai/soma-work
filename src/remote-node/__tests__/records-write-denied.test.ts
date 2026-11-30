/**
 * The node registry, the registration tokens and the audit ledger (#1529) are records only the main host's routes and
 * the `agent install` command write. No model writes them — not even an admin's — the same way the secret audit
 * ledger and the grant stores are kept (`approvalRecordPaths`, `secretStoreDenyRules`).
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { approvalRecordPaths, secretStoreDenyRules } from '../../agent-runtime/policy/devops-secret-guard';
import { REMOTE_NODE_AUDIT_FILE } from '../audit';
import { REGISTRATION_TOKENS_FILE } from '../registration-tokens';
import { REMOTE_NODES_FILE } from '../registry';

const DATA = '/srv/soma/data';

describe('remote-node records are write-denied to every model', () => {
  it('names the three files the stores use', () => {
    expect([REMOTE_NODES_FILE, REGISTRATION_TOKENS_FILE, REMOTE_NODE_AUDIT_FILE]).toEqual([
      'remote-nodes.json',
      'remote-node-tokens.json',
      'remote-node-audit.jsonl',
    ]);
  });

  it('the sandbox denies writing each, and its .bak', () => {
    const denied = approvalRecordPaths(DATA);
    for (const file of [REMOTE_NODES_FILE, REGISTRATION_TOKENS_FILE, REMOTE_NODE_AUDIT_FILE]) {
      expect(denied).toContain(path.join(DATA, file));
      expect(denied).toContain(path.join(DATA, `${file}.bak`));
    }
  });

  it('the CLI deny rules cover reading and editing each, and the files beside it', () => {
    const rules = secretStoreDenyRules('/srv/soma/secrets', DATA);
    for (const file of [REMOTE_NODES_FILE, REGISTRATION_TOKENS_FILE, REMOTE_NODE_AUDIT_FILE]) {
      expect(rules).toContain(`Edit(/${path.join(DATA, file)})`);
      expect(rules).toContain(`Read(/${path.join(DATA, file)})`);
      expect(rules).toContain(`Edit(/${path.join(DATA, file)}.*)`);
    }
  });
});
