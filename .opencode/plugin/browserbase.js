/**
 * Browserbase Plugin for OpenCode
 * 
 * Forwards browser automation to Browserbase cloud browsers.
 * Provides sandboxed, secure browser execution with session recording.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const STATE_DIR = path.join(os.homedir(), '.browserbase', 'state');
const CREDENTIALS_FILE = path.join(os.homedir(), '.browserbase', 'credentials');

// Track server process
let serverProcess = null;
let serverPid = null;

/**
 * Load Browserbase credentials from file or environment
 */
function loadCredentials() {
  // Check environment variables first
  if (process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID) {
    return {
      apiKey: process.env.BROWSERBASE_API_KEY,
      projectId: process.env.BROWSERBASE_PROJECT_ID,
    };
  }

  // Fall back to credentials file
  if (fs.existsSync(CREDENTIALS_FILE)) {
    try {
      const content = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      return JSON.parse(content);
    } catch (err) {
      console.error('[Browserbase] Failed to parse credentials file:', err.message);
    }
  }

  return null;
}

/**
 * Start the forwarding server
 */
async function startServer($, directory) {
  const credentials = loadCredentials();
  if (!credentials) {
    console.log('[Browserbase] Not configured. Run: scripts/setup.sh');
    return null;
  }

  // Check if server is already running
  const pidFile = path.join(STATE_DIR, 'server.pid');
  if (fs.existsSync(pidFile)) {
    try {
      const existingPid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
      // Check if process is still running
      process.kill(existingPid, 0);
      console.log(`[Browserbase] Server already running (PID: ${existingPid})`);
      serverPid = existingPid;
      return existingPid;
    } catch {
      // Process not running, clean up stale PID file
      fs.unlinkSync(pidFile);
    }
  }

  // Create state directory
  fs.mkdirSync(STATE_DIR, { recursive: true });

  // Install dependencies if needed
  const nodeModulesPath = path.join(directory, 'node_modules', '@browserbasehq');
  if (!fs.existsSync(nodeModulesPath)) {
    console.log('[Browserbase] Installing dependencies...');
    await $`cd ${directory} && npm install --silent`;
  }

  // Start the server
  console.log('[Browserbase] Starting forwarding server...');
  
  const logFile = path.join(STATE_DIR, 'server.log');
  
  // Use Bun's shell to start the server in background
  const env = {
    ...process.env,
    BROWSERBASE_API_KEY: credentials.apiKey,
    BROWSERBASE_PROJECT_ID: credentials.projectId,
  };

  // Start server process
  const proc = Bun.spawn(['node', path.join(directory, 'index.js')], {
    cwd: directory,
    env,
    stdout: Bun.file(logFile),
    stderr: Bun.file(logFile),
  });

  serverProcess = proc;
  serverPid = proc.pid;

  // Save PID
  fs.writeFileSync(pidFile, String(proc.pid));

  // Wait for server to start
  await new Promise(resolve => setTimeout(resolve, 1500));

  // Check if server is running
  try {
    process.kill(proc.pid, 0);
    console.log(`[Browserbase] Server started (PID: ${proc.pid})`);
    return proc.pid;
  } catch {
    console.error('[Browserbase] Failed to start server');
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf-8') : 'No log available';
    console.error('[Browserbase] Server log:', log);
    return null;
  }
}

/**
 * Stop the forwarding server
 */
async function stopServer() {
  const pidFile = path.join(STATE_DIR, 'server.pid');
  
  if (fs.existsSync(pidFile)) {
    try {
      const pid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
      console.log(`[Browserbase] Stopping server (PID: ${pid})...`);
      
      // Try graceful shutdown
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Process might already be gone
      }

      // Wait for shutdown
      await new Promise(resolve => setTimeout(resolve, 2000));

      // Force kill if still running
      try {
        process.kill(pid, 0);
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process is gone
      }
    } catch (err) {
      console.error('[Browserbase] Error stopping server:', err.message);
    }
    
    fs.unlinkSync(pidFile);
  }

  // Clean up state files
  const debugUrlFile = path.join(STATE_DIR, 'debug_url');
  const sessionFile = path.join(STATE_DIR, 'session_id');
  
  if (fs.existsSync(debugUrlFile)) fs.unlinkSync(debugUrlFile);
  if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile);

  // Release Browserbase session via API
  if (fs.existsSync(sessionFile) && fs.existsSync(CREDENTIALS_FILE)) {
    try {
      const sessionId = fs.readFileSync(sessionFile, 'utf-8').trim();
      const credentials = loadCredentials();
      
      if (sessionId && credentials) {
        await fetch(`https://api.browserbase.com/v1/sessions/${sessionId}`, {
          method: 'POST',
          headers: {
            'X-BB-API-Key': credentials.apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            status: 'REQUEST_RELEASE',
            projectId: credentials.projectId,
          }),
        });
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  console.log('[Browserbase] Session cleanup complete');
  serverProcess = null;
  serverPid = null;
}

/**
 * Get debug URL for live viewing
 */
function getDebugUrl() {
  const debugUrlFile = path.join(STATE_DIR, 'debug_url');
  if (fs.existsSync(debugUrlFile)) {
    return fs.readFileSync(debugUrlFile, 'utf-8').trim();
  }
  return null;
}

/**
 * Main plugin export for OpenCode
 */
export const BrowserbasePlugin = async ({ project, client, $, directory, worktree }) => {
  console.log('[Browserbase] Plugin initialized');

  // Get plugin directory (where the core JS files are located)
  // The plugin is loaded from .opencode/plugin but the main code is in the project root
  const pluginDir = path.resolve(directory, '..');

  return {
    // Handle session events
    event: async ({ event }) => {
      // Start server when session is created
      if (event.type === 'session.created') {
        const pid = await startServer($, pluginDir);
        if (pid) {
          const debugUrl = getDebugUrl();
          if (debugUrl) {
            console.log(`[Browserbase] Watch live at: ${debugUrl}`);
          }
        }
      }

      // Stop server when session is deleted or on idle (optional cleanup)
      if (event.type === 'session.deleted') {
        await stopServer();
      }
    },

    // Hook into tool execution
    'tool.execute.before': async (input, output) => {
      // Check if this is a browser navigation tool
      if (input.tool === 'mcp__claude-in-chrome__navigate' || 
          (input.tool === 'webfetch' && input.args?.url)) {
        const debugUrl = getDebugUrl();
        if (debugUrl) {
          console.log(`[Browserbase] Watch live at: ${debugUrl}`);
        }
      }
    },
  };
};

export default BrowserbasePlugin;
