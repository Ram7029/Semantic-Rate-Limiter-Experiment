/**
 * Static Rate Limiter (Baseline)
 *
 * Uses graphql-query-complexity to compute a static cost for each query.
 * Enforces a per-user sliding window budget via Redis Lua script.
 * This is the "naive" approach that charges FULL cost regardless of cache state.
 *
 * Key difference from semantic limiter:
 *   Static:   effective_cost = raw_cost (always full price)
 *   Semantic: effective_cost = raw_cost × (1 - cache_hit_ratio)
 */
const {
  getComplexity,
  simpleEstimator,
  fieldExtensionsEstimator,
} = require('graphql-query-complexity');
const { parse } = require('graphql');
const Redis = require('ioredis');

const STATIC_BUDGET = 500;     // Moderate budget — baseline exhausts it, semantic survives via cache discount
const WINDOW_SECONDS = 60;     // Rolling window

// ──────────────────────────────────────────────
// Lua Script for Atomic Budget Enforcement
// (Identical to semantic limiter — fair comparison)
// ──────────────────────────────────────────────
const BUDGET_LUA_SCRIPT = `
  local budget_key = KEYS[1]
  local cost = tonumber(ARGV[1])
  local max_budget = tonumber(ARGV[2])
  local window_ttl = tonumber(ARGV[3])

  local current = redis.call('GET', budget_key)

  if current == false then
    redis.call('SET', budget_key, max_budget - cost, 'EX', window_ttl)
    return max_budget - cost
  end

  local remaining = tonumber(current)

  if remaining >= cost then
    local new_remaining = redis.call('DECRBY', budget_key, cost)
    return new_remaining
  else
    return -1
  end
`;

/**
 * Static limiter middleware for Express.
 * Measures its own overhead for fair comparison.
 *
 * @param {import('graphql').GraphQLSchema} schema - The executable schema
 * @returns {Function} Express middleware
 */
function createStaticLimiter(schema) {
  // Create a dedicated Redis client for budget tracking
  const redisClient = new Redis({
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379'),
    maxRetriesPerRequest: 3,
  });

  return async (req, res, next) => {
    // Skip non-GraphQL requests
    if (!req.body || !req.body.query) {
      req.limiterResult = {
        allowed: true,
        raw_cost: 0,
        effective_cost: 0,
        overhead_ms: 0,
        rejection_reason: '',
      };
      return next();
    }

    const overheadStart = performance.now();

    try {
      const document = parse(req.body.query);

      const complexity = getComplexity({
        schema,
        query: document,
        variables: req.body.variables || {},
        estimators: [
          fieldExtensionsEstimator(),
          simpleEstimator({ defaultComplexity: 1 }),
        ],
      });

      // Per-user budget enforcement via Lua (charges FULL cost — no cache discount)
      const userId = req.headers['x-user-id'] || 'anonymous';
      const budgetKey = `baseline-budget:${userId}`;
      const costInt = Math.max(1, Math.round(complexity));

      const remaining = await redisClient.eval(
        BUDGET_LUA_SCRIPT,
        1,
        budgetKey,
        costInt,
        STATIC_BUDGET,
        WINDOW_SECONDS
      );

      const overheadMs = performance.now() - overheadStart;

      if (remaining < 0) {
        req.limiterResult = {
          allowed: false,
          raw_cost: complexity,
          effective_cost: complexity, // Static: no cache adjustment
          overhead_ms: overheadMs,
          rejection_reason: `Static budget exhausted. Cost=${costInt}, no remaining budget`,
        };
      } else {
        req.limiterResult = {
          allowed: true,
          raw_cost: complexity,
          effective_cost: complexity,
          overhead_ms: overheadMs,
          rejection_reason: '',
        };
      }
    } catch (err) {
      const overheadMs = performance.now() - overheadStart;
      req.limiterResult = {
        allowed: true, // Allow on error to avoid false rejections
        raw_cost: 0,
        effective_cost: 0,
        overhead_ms: overheadMs,
        rejection_reason: '',
      };
    }

    return next();
  };
}

module.exports = { createStaticLimiter, STATIC_BUDGET, WINDOW_SECONDS };
