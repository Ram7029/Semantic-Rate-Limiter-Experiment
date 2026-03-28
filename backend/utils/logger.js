const fs = require('fs');
const path = require('path');
const pidusage = require('pidusage');

const LOGS_DIR = path.join(__dirname, '..', '..', 'logs');

// Ensure logs directory exists
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

let logStream = null;
let requestCounter = 0;

/**
 * Initialize the log file stream for either baseline or semantic mode.
 * @param {'baseline'|'semantic'} mode
 */
function initLogger(mode) {
  const logFile = path.join(LOGS_DIR, `${mode}.jsonl`);
  // Truncate existing log file
  if (fs.existsSync(logFile)) {
    fs.unlinkSync(logFile);
  }
  logStream = fs.createWriteStream(logFile, { flags: 'a' });
  requestCounter = 0;
  console.log(`📝 Logger initialized: ${logFile}`);
}

let currentCpuUsage = 0;

// Task 1: Background CPU Polling
// 1000ms global tick unblocks the event loop from per-request pidusage calls.
setInterval(async () => {
  try {
    const stats = await pidusage(process.pid);
    currentCpuUsage = Math.round(stats.cpu * 100) / 100;
  } catch {
    currentCpuUsage = 0;
  }
}, 1000).unref();

/**
 * Get current process CPU usage (percentage).
 * Returns the cached CPU % updated once per second.
 */
async function getCpuUsage() {
  return currentCpuUsage;
}

/**
 * Log a structured request entry.
 * @param {Object} entry
 */
function logRequest(entry) {
  if (!logStream) {
    console.warn('Logger not initialized. Call initLogger() first.');
    return;
  }

  requestCounter++;

  const logEntry = {
    timestamp: new Date().toISOString(),
    request_id: entry.request_id || '',
    request_number: requestCounter,
    query_type: entry.query_type || 'unknown',
    raw_cost: entry.raw_cost || 0,
    effective_cost: entry.effective_cost || 0,
    allowed: entry.allowed !== undefined ? entry.allowed : true,
    latency_ms: Math.round((entry.latency_ms || 0) * 100) / 100,
    db_time_ms: Math.round((entry.db_time_ms || 0) * 100) / 100,
    limiter_overhead_ms: Math.round((entry.limiter_overhead_ms || 0) * 100) / 100,
    cpu_usage: entry.cpu_usage || 0,
    cache_hits: entry.cache_hits || 0,
    cache_misses: entry.cache_misses || 0,
    cache_hit_ratio: Math.round((entry.cache_hit_ratio || 0) * 10000) / 10000,
    rejection_reason: entry.rejection_reason || '',
  };

  logStream.write(JSON.stringify(logEntry) + '\n');
}

/**
 * Flush and close the log stream.
 */
function closeLogger() {
  if (logStream) {
    logStream.end();
    logStream = null;
  }
}

module.exports = {
  initLogger,
  getCpuUsage,
  logRequest,
  closeLogger,
};
