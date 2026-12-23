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
GIT_CREDENTIAL_HELPER='!f() { test "$1" = get || return 0; cat ~/.soma-work-git-credential 2>/dev/null || awk '\''/^[^ ]/{h=($0=="github.com:");d=0;next} h{i=match($0,/[^ ]/);if(!d)d=i;if(i==d&&$1=="user:")u=$2;if(i==d&&$1=="oauth_token:")t=$2} END{if(u=="x-access-token"&&t~/^[A-Za-z0-9_.-]+$/)print "username=x-access-token\npassword=" t}'\'' "$GH_CONFIG_DIR/hosts.yml" 2>/dev/null; }; f'

# Remove the global values of key $1 that match $2. 5 = there is none: never was, or something else on this host (the bot)
# removed it between our read and our write.
unset_git_value() {
    git config --global --unset-all "$1" "$2" || [ "$?" -eq 5 ]
}

# Give git the token: the file, then the helper, and only then remove what an earlier version of this script or of the
# bot wrote (the token in a url.<address>.insteadOf rewrite and as the username), so that a step that fails leaves the
# login git had. No address and no configuration value holds the token: `git remote -v` prints addresses.
configure_git_credential() {
    local token="$1"
    local github="credential.https://github.com"
    local tmp helpers pending key

    # `mv` would put the file into a folder of that name and call it done.
    [ ! -d "$GIT_TOKEN_FILE" ] || return 1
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

    # A token by its form. The length tells it from the login of a managed user, which can start the same way (ghs_acme).
    unset_git_value "$github.username" \
        '^(gh[oprsu]_[A-Za-z0-9._-]{20,}|github_pat_[A-Za-z0-9_]{20,}|v1\.[0-9a-f]{40}|[0-9a-f]{40})$' || return 1
    git config --global --name-only --get-regexp '^url\.https://.*@github\.com/\.insteadof$' '^https://github\.com/$' |
        while IFS= read -r key; do
            case "$key" in
                "url.https://x-access-token:"*"@github.com/.insteadof" | *":x-oauth-basic@github.com/.insteadof")
                    unset_git_value "$key" '^https://github\.com/$' || exit 1
                    ;;
            esac
        done || return 1
}

# Take the line an earlier version wrote out of the login file; the lines of other hosts stay. When the file is a link (a
# dotfiles folder), the token is in the file it points to: that one is cleaned, and the link stays.
remove_old_credentials_line() {
    local old_line='^https://(x-access-token:[^@/]*|[^:@/]+:x-oauth-basic)@github\.com/?$'
    local file="$HOME/.git-credentials"
    local target tmp
    [ -f "$file" ] && grep -qE "$old_line" "$file" || return 0
    target=$(readlink -f "$file") || return 1
    tmp=$(mktemp "$target.XXXXXX") || return 1
    grep -vE "$old_line" "$file" > "$tmp"
    case $? in
        0) mv -f "$tmp" "$target" ;;
        1) # no other line in it
            if [ -L "$file" ]; then mv -f "$tmp" "$target"; else rm -f "$tmp" "$file"; fi
            ;;
        *)
            rm -f "$tmp"
            return 1
            ;;
    esac
}

# Function to setup Git authentication with a token
setup_git_auth_with_token() {
    local token="$1"
    local source="$2"
    
    echo "Setting up Git authentication with $source..."
    
    # Clean the token by removing any newlines or whitespace, and the quotes an env file may leave around it
    local clean_token=$(echo "$token" | tr -d "[:space:]\"'")
    
    # Export the token for use by child processes (like Claude's git commands)
    export GITHUB_TOKEN="$clean_token"
    
    # An App installation token and a personal access token log in the same way: as the password of x-access-token
    if configure_git_credential "$clean_token"; then
        echo "Git authentication configured successfully with $source"
        remove_old_credentials_line || echo "Warning: the old token could not be removed from ~/.git-credentials"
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