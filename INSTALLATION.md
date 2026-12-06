# Installation Guide for MCP SSH Manager

The desktop app includes the engine and is available from
[GitHub Releases](https://github.com/chenqinru/mcp-ssh-manager/releases). Follow
the steps below to install the CLI and engine from this fork's source.

## 📋 Prerequisites

- **Node.js 24** for building the interface from source. [Download](https://nodejs.org/)
- **Claude Code CLI** - [Installation Guide](https://claude.ai/code)
- **Bash** (4.0+) - Pre-installed on macOS/Linux
- **Git** - For cloning the repository

Verify installations:
```bash
node --version   # Use v24.x
claude --version # Should show Claude Code version
bash --version   # Should show version 4.0 or higher
```

## 🚀 Quick Installation

```bash
# 1. Clone the repository
git clone https://github.com/chenqinru/mcp-ssh-manager.git
cd mcp-ssh-manager

# 2. Install dependencies
npm ci
npm run build:ui

# 3. Link the CLI and engine commands
npm link

# 4. Install to Claude Code
claude mcp add ssh-manager mcp-ssh-manager
```

## 🔧 Server Configuration

### Interactive Mode (Recommended)

```bash
# Launch interactive menu
ssh-manager

# Choose "Server Management" → "Add New Server"
# Follow the guided wizard
```

### Direct Commands

```bash
ssh-manager server add    # Add new server
ssh-manager server list   # List all servers
ssh-manager server test   # Test connection
ssh-manager server remove # Remove server
```

### Manual Configuration

Edit `~/.ssh-manager/.env` directly:

```env
# Pattern: SSH_SERVER_[NAME]_[PROPERTY]

# Password authentication
SSH_SERVER_PROD1_HOST=example.com
SSH_SERVER_PROD1_USER=admin
SSH_SERVER_PROD1_PASSWORD=secure_password
SSH_SERVER_PROD1_PORT=22
SSH_SERVER_PROD1_DESCRIPTION="Production Server"

# SSH key authentication (recommended)
SSH_SERVER_DEV1_HOST=dev.example.com
SSH_SERVER_DEV1_USER=developer
SSH_SERVER_DEV1_KEYPATH=~/.ssh/id_rsa
SSH_SERVER_DEV1_PORT=22
SSH_SERVER_DEV1_DEFAULT_DIR=/var/www
```

## ✅ Verification

### 1. Check CLI Installation

```bash
ssh-manager --version
```

### 2. Check MCP Installation

```bash
claude mcp list
# Should show: ssh-manager
```

### 3. Test in Claude Code

Open Claude Code and try:
```
"List all SSH servers"
"Connect to production server"
"Upload file to staging"
```

## 🛠️ Troubleshooting

### CLI not found

```bash
# Add to your PATH
echo 'export PATH="$PATH:/usr/local/bin"' >> ~/.bashrc
source ~/.bashrc
```

### Servers not showing

```bash
# Check .env file location
export SSH_MANAGER_ENV="$HOME/.ssh-manager/.env"
export SSH_ENV_PATH="$SSH_MANAGER_ENV"
ssh-manager server list
```

### Permission denied

```bash
# Fix SSH key permissions
chmod 600 ~/.ssh/your_key
```

### MCP tools not available

```bash
# Restart Claude Code and re-add
claude mcp remove ssh-manager
claude mcp add ssh-manager mcp-ssh-manager
```

## 🌍 Environment Variables

Set these in your shell profile (`~/.bashrc` or `~/.zshrc`):

```bash
# Point to your .env file
export SSH_MANAGER_ENV="/path/to/your/.env"
export SSH_ENV_PATH="$SSH_MANAGER_ENV"

# Optional: Set default log level
export SSH_LOG_LEVEL="INFO"

# Optional: keep the engine silent on stderr, for a client that draws a terminal
# interface on it. The log file (SSH_LOG_FILE) still receives the log lines.
export SSH_LOG_STDERR=false
```

## 📦 Project Scope Installation

To share with your team:

```bash
# Create project configuration
claude mcp add ssh-manager --scope project mcp-ssh-manager
```

This creates `.mcp.json` that can be committed to Git.

## 🗑️ Uninstallation

```bash
# Remove from Claude Code
claude mcp remove ssh-manager

# Remove the global link created by npm link
npm unlink -g mcp-ssh-manager
```

## 📚 Next Steps

After installation:
1. Add your servers using the interactive wizard
2. Test connections: `ssh-manager server test`
3. Try quick SSH: `ssh-manager ssh servername`
4. Explore features: `ssh-manager --help`

For more information, see the [README](README.md).
