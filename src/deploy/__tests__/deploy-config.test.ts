import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

describe('deploy config expectations', () => {
  it('deploy workflow routes main to dev targets and deploy/prod to the production target', () => {
    const workflow = read('.github/workflows/deploy.yml');

    expect(workflow).toContain('branches: [deploy/dev, deploy/prod]');
    // Topology moved out of the repo into Actions variables ({runner}:{target-dir}
    // line lists) — the workflow must route deploy/prod to the production list and
    // everything else to the preview list, and build the matrix from the lines.
    expect(workflow).toContain(
      "RAW: ${{ github.ref_name == 'deploy/prod' && vars.PRODUCTION_DEPLOY_TARGETS || vars.PREVIEW_DEPLOY_TARGETS }}",
    );
    expect(workflow).toContain("DEPLOY_ENV_NAME: ${{ github.ref_name == 'deploy/prod' && 'main' || 'dev' }}");
    expect(workflow).toContain('runner_label: $p[0]');
    expect(workflow).toContain('target_dir: ($p[1:] | join(":"))');
    expect(workflow).toContain('node dist/deploy/main-env-bootstrap.js');
    expect(workflow).toContain('/Users/dd/app.claude-code-slack-bot');
  });

  it('supporting setup scripts and docs use main as the default PR target and deploy/prod for production deploys', () => {
    const promptSetup = read('scripts/setup/05-system-prompt.sh');
    const deployDirs = read('scripts/setup/07-deploy-dirs.sh');
    const environments = read('scripts/setup/09-github-environments.sh');
    const deployDoc = read('docs/runbook/add-new-deploy.md');
    const prFixWorkflow = read('src/prompt/workflows/pr-fix-and-update.prompt');
    const versionBump = read('scripts/version-bump.sh');

    expect(promptSetup).toContain('Default PR target branch" "pr_target" "main"');
    expect(deployDirs).toContain('(branch: deploy/prod)');
    expect(deployDirs).toContain('(branch: main)');
    expect(environments).toContain('--field name="deploy/prod"');
    expect(environments).toContain('--field name="main"');
    // `scripts/new-deploy-setup.sh` no longer carries deploy topology: it is a
    // deprecation shim into `somawork setup`, whose contract lives in
    // `scripts/__tests__/legacy-setup-shims.test.ts`.
    expect(deployDoc).toContain('main 브랜치가 devbox-a와 devbox-b의 `/opt/soma-work/dev`로 배포');
    expect(deployDoc).toContain('deploy/prod 브랜치는 devbox-a의 `/opt/soma-work/main`으로 배포');
    // The PR's own target branch, whatever its name: a fix never pulls `main` into a PR that targets another branch.
    expect(prFixWorkflow).toContain("git merge --no-edit 'origin/<base>'");
    expect(prFixWorkflow).toContain('origin/<base>...HEAD');
    expect(prFixWorkflow).not.toContain('origin/main');
    expect(versionBump).toContain('deploy/prod');
    expect(versionBump).not.toMatch(/\borigin\/develop\b/);
  });

  it('deploy step merges the per-runner env plugins into config.json after the sync and before the restart', () => {
    const workflow = read('.github/workflows/deploy.yml');

    // Secrets, not variables: a step's env header prints `vars.*` values into the
    // public run log, a secret prints as ***. And each channel reads only its own
    // list — an `a && X || Y` expression would hand a production deploy the
    // preview list whenever the production one is unset (empty is falsy).
    expect(workflow).toContain('ENV_PLUGINS_PREVIEW: ${{ secrets.PREVIEW_ENV_PLUGINS }}');
    expect(workflow).toContain('ENV_PLUGINS_PRODUCTION: ${{ secrets.PRODUCTION_ENV_PLUGINS }}');
    expect(workflow).not.toMatch(/vars\.(PREVIEW|PRODUCTION)_ENV_PLUGINS/);
    expect(workflow).not.toMatch(/PRODUCTION_ENV_PLUGINS\s*\|\|/);
    expect(workflow).not.toMatch(/\|\|\s*secrets\.PREVIEW_ENV_PLUGINS/);
    expect(workflow).toContain(
      [
        'if [[ "$ENV" == "main" ]]; then',
        '            export ENV_PLUGINS="$ENV_PLUGINS_PRODUCTION"',
        '          else',
        '            export ENV_PLUGINS="$ENV_PLUGINS_PREVIEW"',
        '          fi',
      ].join('\n'),
    );
    expect(workflow).toContain('RUNNER_LABEL: ${{ matrix.runner_label }}');

    // The channel's whole runner-label set, taken BEFORE the manual `targets`
    // narrowing, so a line naming a label outside it is a typo the check catches.
    expect(workflow).toContain('runner_labels: ${{ steps.targets.outputs.runner_labels }}');
    expect(workflow).toContain('CHANNEL_RUNNER_LABELS: ${{ needs.prepare.outputs.runner_labels }}');
    const labels = workflow.indexOf('runner_labels=$(jq -r \'[.include[].runner_label] | unique | join(",")\'');
    const narrow = workflow.indexOf('SELECT_NORM="$(tr -d');
    expect(labels).toBeGreaterThan(-1);
    expect(narrow).toBeGreaterThan(labels);
    expect(workflow).toContain('echo "runner_labels=$runner_labels" >> "$GITHUB_OUTPUT"');

    // Validate while the old service still runs; apply between the sync and the
    // restart; and the restarted daemon inherits none of it.
    const select = workflow.indexOf('export ENV_PLUGINS="$ENV_PLUGINS_PRODUCTION"');
    const check = workflow.indexOf('node dist/deploy/apply-env-plugins.js --check "$TARGET"');
    const stop = workflow.indexOf('bash scripts/service.sh "$ENV" stop');
    const sync = workflow.indexOf('bash scripts/deploy/sync-bundle.sh "$TARGET" "."');
    const apply = workflow.indexOf('node dist/deploy/apply-env-plugins.js "$TARGET"');
    const unset = workflow.indexOf(
      'unset ENV_PLUGINS ENV_PLUGINS_PREVIEW ENV_PLUGINS_PRODUCTION RUNNER_LABEL CHANNEL_RUNNER_LABELS',
    );
    const install = workflow.indexOf('bash scripts/deploy/install-target.sh "$TARGET"');
    expect(select).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(select);
    expect(stop).toBeGreaterThan(check);
    expect(sync).toBeGreaterThan(stop);
    expect(apply).toBeGreaterThan(sync);
    expect(unset).toBeGreaterThan(apply);
    expect(install).toBeGreaterThan(unset);
  });

  // Owner policy 2026-11-13: a dev deploy goes to one host at once, the others in a daily batch. The bot holds
  // contents:write but not actions:write, so it narrows a deploy by a repository dispatch (never by editing the
  // channel's target list, which the secret lines are checked against), and a push to deploy/dev is narrowed by a
  // variable.
  it('narrows a dev deploy by a repository dispatch or a push variable, selecting from the channel list only', () => {
    const workflow = read('.github/workflows/deploy.yml');

    expect(workflow).toMatch(/repository_dispatch:\n\s+types: \[deploy-dev\]/);
    expect(workflow).toContain(
      "SELECT: ${{ (github.event_name == 'workflow_dispatch' && inputs.targets) || (github.event_name == 'repository_dispatch' && github.event.client_payload.targets) || (github.event_name == 'push' && github.ref_name == 'deploy/dev' && vars.PREVIEW_PUSH_TARGETS) || '' }}",
    );
    // A dispatch must name its targets: an empty one would deploy every dev host.
    const guard = workflow.indexOf("if: github.event_name == 'repository_dispatch'");
    expect(guard).toBeGreaterThan(-1);
    expect(workflow).toContain('DISPATCH_TARGETS: ${{ github.event.client_payload.targets }}');
    expect(workflow.slice(guard, guard + 600)).toContain('exit 1');
    expect(guard).toBeLessThan(workflow.indexOf('- name: Resolve deploy targets'));
    // The payload is untrusted text: an expression reading it sits only in an env assignment, never spliced
    // into a `run:` script where it would be shell code.
    const reads = workflow.split('\n').filter((l) => /\$\{\{[^}]*client_payload/.test(l));
    expect(reads.length).toBeGreaterThan(0);
    for (const line of reads) expect(line).toMatch(/^\s+[A-Z_]+: \$\{\{/);
    // The channel's whole label set is still taken before any narrowing (the secret lines are checked against it).
    const labels = workflow.indexOf('runner_labels=$(jq -r');
    expect(labels).toBeGreaterThan(-1);
    expect(labels).toBeLessThan(workflow.indexOf('SELECT_NORM="$(tr -d'));
  });

  it('deploy step sets or revokes the per-runner deploy sandbox grant under the same channel rules', () => {
    const workflow = read('.github/workflows/deploy.yml');

    // Same secret handling as the env plugins: secrets, never variables, and no
    // `a || b` that would hand production the preview list.
    expect(workflow).toContain('DEPLOY_SANDBOX_PREVIEW: ${{ secrets.PREVIEW_DEPLOY_SANDBOX }}');
    expect(workflow).toContain('DEPLOY_SANDBOX_PRODUCTION: ${{ secrets.PRODUCTION_DEPLOY_SANDBOX }}');
    expect(workflow).not.toMatch(/vars\.(PREVIEW|PRODUCTION)_DEPLOY_SANDBOX/);
    expect(workflow).not.toMatch(/PRODUCTION_DEPLOY_SANDBOX\s*\|\|/);
    expect(workflow).not.toMatch(/\|\|\s*secrets\.PREVIEW_DEPLOY_SANDBOX/);
    expect(workflow).toContain(
      [
        'if [[ "$ENV" == "main" ]]; then',
        '            export DEPLOY_SANDBOX="$DEPLOY_SANDBOX_PRODUCTION"',
        '          else',
        '            export DEPLOY_SANDBOX="$DEPLOY_SANDBOX_PREVIEW"',
        '          fi',
      ].join('\n'),
    );

    // Check while the old service still runs; write between the sync and the
    // restart, while RUNNER_LABEL / CHANNEL_RUNNER_LABELS are still set; and the
    // restarted daemon inherits none of it.
    const select = workflow.indexOf('export DEPLOY_SANDBOX="$DEPLOY_SANDBOX_PRODUCTION"');
    const check = workflow.indexOf('node dist/deploy/apply-deploy-sandbox.js --check "$TARGET"');
    const stop = workflow.indexOf('bash scripts/service.sh "$ENV" stop');
    const sync = workflow.indexOf('bash scripts/deploy/sync-bundle.sh "$TARGET" "."');
    const apply = workflow.indexOf('node dist/deploy/apply-deploy-sandbox.js "$TARGET"');
    const unsetGrant = workflow.indexOf('unset DEPLOY_SANDBOX DEPLOY_SANDBOX_PREVIEW DEPLOY_SANDBOX_PRODUCTION');
    const unsetLabels = workflow.indexOf(
      'unset ENV_PLUGINS ENV_PLUGINS_PREVIEW ENV_PLUGINS_PRODUCTION RUNNER_LABEL CHANNEL_RUNNER_LABELS',
    );
    const install = workflow.indexOf('bash scripts/deploy/install-target.sh "$TARGET"');
    expect(select).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(select);
    expect(stop).toBeGreaterThan(check);
    expect(sync).toBeGreaterThan(stop);
    expect(apply).toBeGreaterThan(sync);
    expect(unsetGrant).toBeGreaterThan(apply);
    expect(unsetLabels).toBeGreaterThan(apply);
    expect(install).toBeGreaterThan(Math.max(unsetGrant, unsetLabels));

    // A bundle without the writer or the rules it loads fails the smoke check.
    const smoke = read('scripts/smoke/deploy-bundle.js');
    expect(smoke).toContain("'dist/deploy/apply-deploy-sandbox.js'");
    expect(smoke).toContain("'dist/sandbox/deploy-sandbox-rules.js'");
  });
});
