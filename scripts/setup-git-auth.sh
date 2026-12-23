#!/bin/bash

# Function to generate GitHub App JWT token
generate_github_app_jwt() {
    local app_id="$1"
    local private_key="$2"
    
    # Generate JWT payload
    local now=$(date +%s)
    local iat=$((now - 60))
    local exp=$((now + 600))  # 10 minutes
    
    # Create JWT header (base64url encoded)
    local header='{"alg":"RS256","typ":"JWT"}'
    local header_b64=$(echo -n "$header" | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
    
    # Create JWT payload (base64url encoded)
    local payload="{\"iat\":$iat,\"exp\":$exp,\"iss\":\"$app_id\"}"
    local payload_b64=$(echo -n "$payload" | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
    
    # Create signature
    local signing_input="${header_b64}.${payload_b64}"
    
    # Write private key to temp file for openssl
    local temp_key=$(mktemp)
    echo "$private_key" > "$temp_key"
    
    # Generate signature using openssl
    local signature=$(echo -n "$signing_input" | openssl dgst -sha256 -sign "$temp_key" | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
    
    # Clean up temp file
    rm "$temp_key"
    
    # Return JWT
    echo "${signing_input}.${signature}"
}

# Function to get GitHub App installation token
get_github_app_token() {
    local app_id="$1"
    local private_key="$2" 
    local installation_id="$3"
    
    echo "Generating GitHub App installation token..." >&2
    
    # Generate JWT
    local jwt=$(generate_github_app_jwt "$app_id" "$private_key")
    if [ $? -ne 0 ] || [ -z "$jwt" ]; then
        echo "Error: Failed to generate GitHub App JWT"
        return 1
    fi
    
    # Get installation token from GitHub API
    local response=$(curl -s -X POST \
        -H "Authorization: Bearer $jwt" \
        -H "Accept: application/vnd.github.v3+json" \
        -H "User-Agent: Claude-Code-Slack-Bot/1.0.0" \
        "https://api.github.com/app/installations/$installation_id/access_tokens")
    
    if [ $? -ne 0 ]; then
        echo "Error: Failed to call GitHub API"
        return 1
    fi
    
    # Extract token from JSON response
    local token=$(echo "$response" | grep -o '"token":"[^"]*' | cut -d'"' -f4)
    
    if [ -z "$token" ]; then
        echo "Error: Failed to extract token from GitHub API response"
        echo "API Response: $response"
        return 1
    fi
    
    echo "$token"
}

# The file git reads the token from, and the helper git runs to read it. The bot writes the same file on every token
# refresh and sets the same helper: GIT_TOKEN_FILE and GIT_CREDENTIAL_HELPER in src/github/git-credentials-manager.ts,
# which says why it is this file and not git's own `store` helper.
GIT_TOKEN_FILE="$HOME/.soma-work-git-credential"
GIT_CREDENTIAL_HELPER='!f() { test "$1" = get || return 0; cat ~/.soma-work-git-credential 2>/dev/null || awk '\''/user: x-access-token/{u=1} /oauth_token: /{t=$2} END{if(u&&t) print "username=x-access-token\npassword=" t}'\'' "$GH_CONFIG_DIR/hosts.yml" 2>/dev/null; }; f'

# Give git the token: the file, then the helper, and only then remove what an earlier version of this script or of the
# bot wrote (the token in a url.<address>.insteadOf rewrite and as the username), so that a step that fails leaves the
# login git had. No address and no configuration value holds the token: `git remote -v` prints addresses.
configure_git_credential() {
    local token="$1"
    local github="credential.https://github.com"
    local tmp helpers pending key status

    # mktemp makes the file readable by this user only; the rename replaces the old one in a single step.
    tmp=$(mktemp "$GIT_TOKEN_FILE.XXXXXX") || return 1
    if ! printf 'username=x-access-token\npassword=%s\n' "$token" > "$tmp" || ! mv -f "$tmp" "$GIT_TOKEN_FILE"; then
        rm -f "$tmp"
        return 1
    fi

    # The empty value drops every helper before it, so that no other login answers for github.com. The two values take
    # effect together: they are written under a name no address has, then renamed.
    helpers=$(git config --global --get-regexp '^credential(\.https://github\.com/?)?\.helper$' | tail -n 2)
    if [ "$helpers" != "$github.helper "$'\n'"$github.helper $GIT_CREDENTIAL_HELPER" ]; then
        pending="credential.https://soma-work-$$-$RANDOM.invalid"
        if ! git config --global --add "$pending.helper" "" ||
            ! git config --global --add "$pending.helper" "$GIT_CREDENTIAL_HELPER" ||
            ! git config --global --rename-section "$pending" "$github"; then
            git config --global --remove-section "$pending" 2>/dev/null
            return 1
        fi
    fi

    # 5 = there was none.
    git config --global --unset-all "$github.username" '^(gh[a-z]_|github_pat_|v1\.[0-9a-f]|[0-9a-f]{40}$)'
    status=$?
    [ "$status" -eq 0 ] || [ "$status" -eq 5 ] || return 1
    git config --global --name-only --get-regexp '^url\.https://.*@github\.com/\.insteadof$' '^https://github\.com/$' |
        while IFS= read -r key; do
            case "$key" in
                "url.https://x-access-token:"* | *":x-oauth-basic@github.com/.insteadof")
                    git config --global --unset-all "$key" '^https://github\.com/$' || exit 1
                    ;;
            esac
        done || return 1

    # The line an earlier version wrote into the login file; the lines of other hosts stay.
    local old_line='^https://(x-access-token:[^@/]*|[^:@/]+:x-oauth-basic)@github\.com/?$'
    if [ -f ~/.git-credentials ] && grep -qE "$old_line" ~/.git-credentials; then
        tmp=$(mktemp "$HOME/.git-credentials.XXXXXX") || return 1
        grep -vE "$old_line" ~/.git-credentials > "$tmp"
        case $? in
            0) mv -f "$tmp" ~/.git-credentials ;;
            1) rm -f "$tmp" ~/.git-credentials ;; # no other line in it
            *) rm -f "$tmp" ; return 1 ;;
        esac
    fi
}

# Function to setup Git authentication with a token
setup_git_auth_with_token() {
    local token="$1"
    local source="$2"
    
    echo "Setting up Git authentication with $source..."
    
    # Clean the token by removing any newlines or whitespace
    local clean_token=$(echo "$token" | tr -d '[:space:]')
    
    # Export the token for use by child processes (like Claude's git commands)
    export GITHUB_TOKEN="$clean_token"
    
    # An App installation token and a personal access token log in the same way: as the password of x-access-token
    if configure_git_credential "$clean_token"; then
        echo "Git authentication configured successfully with $source"
    else
        echo "Warning: Git could not be configured with $source; it keeps the login it had, if any."
    fi
    
    # Set Git user for commits (optional but recommended)
    BOT_NAME="${BOT_NAME:-claudebot}"
    git config --global user.name "$BOT_NAME"
    git config --global user.email "$BOT_NAME@anthropic.com"
    
    echo "GITHUB_TOKEN exported for child processes"
}

# Main authentication logic
setup_git_authentication() {
    # First priority: Check if GITHUB_TOKEN is already set
    if [ -n "$GITHUB_TOKEN" ]; then
        setup_git_auth_with_token "$GITHUB_TOKEN" "GitHub token from environment"
        return
    fi
    
    # Second priority: Try to get GitHub App installation token
    if [ -n "$GITHUB_APP_ID" ] && [ -n "$GITHUB_PRIVATE_KEY" ] && [ -n "$GITHUB_INSTALLATION_ID" ]; then
        echo "GitHub App credentials found, attempting to generate installation token..."
        
        local app_token
        app_token=$(get_github_app_token "$GITHUB_APP_ID" "$GITHUB_PRIVATE_KEY" "$GITHUB_INSTALLATION_ID")
        
        if [ $? -eq 0 ] && [ -n "$app_token" ]; then
            # Export the token as GITHUB_TOKEN for the Node.js application
            export GITHUB_TOKEN="$app_token"
            setup_git_auth_with_token "$app_token" "GitHub App installation token"
            return
        else
            echo "Warning: Failed to generate GitHub App installation token, falling back to no authentication"
        fi
    fi
    
    # No authentication available
    echo "Warning: No GitHub authentication configured."
    echo "Set GITHUB_TOKEN or configure GitHub App (GITHUB_APP_ID, GITHUB_PRIVATE_KEY, GITHUB_INSTALLATION_ID)"
    echo "Git authentication for private repositories will not work."
}

# Run the authentication setup
setup_git_authentication