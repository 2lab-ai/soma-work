#!/bin/bash
#
# ============================== DEPRECATED ==============================
# UNREACHABLE. Nothing invokes this file.
#
# The only caller was scripts/setup-wizard-macos.sh, which is now a shim that
# `exec somawork setup`. Onboarding is `somawork setup`: it authorizes Slack
# through the Slack CLI and captures the runtime tokens over a profile-scoped
# Unix socket into a 0600 secrets.env — no terminal token prompt, no
# repo-relative .env, no /opt materialization.
#
# This directory is excluded from the runtime bundle
# (scripts/deploy/stage-bundle.sh; enforced by scripts/smoke/setup-package.js)
# and is scheduled for DELETION once the clean-machine receipt for
# `somawork setup` is green. Do not extend it, and do not wire a new caller.
# ========================================================================

# Mechanical enforcement of the banner above. The comment asserted
# unreachability; this makes it true for both entry paths -- direct execution
# and `source`. The credential-collecting bodies below are still live code, and
# these files survive until the clean-machine receipt, so the invariant is
# enforced rather than described.
printf '%s\n' "$(basename "${BASH_SOURCE[0]:-$0}") is deprecated and unreachable; run \`somawork setup\`." >&2
return 1 2>/dev/null || exit 1
# Step 00: Welcome & Fork Check
# Verifies this is a forked repo and cleans up legacy services.

run_step() {
    step_header "00" "Welcome & Fork Check"

    if ! should_run_step "00" "Welcome & Fork Check"; then
        return 0
    fi

    # --- Fork check ---
    local remote_url
    # The address as the clone states it, without a login that may stand in it: it is printed and stored below.
    # `git remote get-url` would also apply the host's address rewrites, which can put a token into it.
    remote_url=$(git -C "$REPO_DIR" config --local --get remote.origin.url 2>/dev/null | sed -E 's#^([Hh][Tt][Tt][Pp][Ss]?://)[^/]*@#\1#')

    if [[ -z "$remote_url" ]]; then
        error "No git remote 'origin' found."
        echo "  This script should be run from a cloned/forked repository."
        return 1
    fi

    echo -e "Repository: ${CYAN}$remote_url${NC}"

    # Check if this is the original repo
    if [[ "$remote_url" == *"2lab-ai/soma-work"* ]]; then
        warn "This appears to be the original 2lab-ai/soma-work repository."
        echo ""
        echo -e "  To deploy your own instance, you should:"
        echo -e "  1. Fork this repo to your own GitHub account/org"
        echo -e "  2. Clone your fork"
        echo -e "  3. Run this wizard from your fork"
        echo ""
        echo -e "  ${DIM}This is needed so you can configure your own:"
        echo -e "  - GitHub Actions self-hosted runner"
        echo -e "  - GitHub Environment secrets"
        echo -e "  - Deploy workflows${NC}"
        echo ""
        if ! ask_confirm "Continue anyway (for local dev only)?" "N"; then
            echo "Fork the repo first, then re-run."
            return 1
        fi
    else
        success "Fork detected: $remote_url"
    fi

    # Save repo info
    local owner_repo
    owner_repo=$(echo "$remote_url" | sed -E 's|.*github\.com[:/]||' | sed 's/\.git$//')
    set_state "repo_url" "$remote_url"
    set_state "owner_repo" "$owner_repo"

    # --- Legacy service cleanup ---
    echo ""
    info "Checking for legacy services..."

    local found_legacy=false

    # Check LaunchDaemons (old sudo-based)
    for old_plist in /Library/LaunchDaemons/com.dd.claude-slack-bot.plist \
                     /Library/LaunchDaemons/com.dd.soma-work.plist; do
        if [[ -f "$old_plist" ]]; then
            found_legacy=true
            warn "Found legacy LaunchDaemon: $old_plist"
            if ask_confirm "  Stop and remove?" "Y"; then
                sudo launchctl unload "$old_plist" 2>/dev/null || true
                sudo rm "$old_plist"
                success "  Removed: $old_plist"
            fi
        fi
    done

    # Check LaunchAgents (old naming)
    for old_plist in "$HOME/Library/LaunchAgents/com.dd.claude-slack-bot.plist" \
                     "$HOME/Library/LaunchAgents/com.dd.soma-work.plist"; do
        if [[ -f "$old_plist" ]]; then
            found_legacy=true
            warn "Found legacy LaunchAgent: $old_plist"
            if ask_confirm "  Stop and remove?" "Y"; then
                launchctl unload "$old_plist" 2>/dev/null || true
                rm "$old_plist"
                success "  Removed: $old_plist"
            fi
        fi
    done

    if ! $found_legacy; then
        success "No legacy services found"
    fi

    mark_step_done "00"
    return 0
}
