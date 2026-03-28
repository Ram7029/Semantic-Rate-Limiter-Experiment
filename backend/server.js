/**
 * GraphQL Server with Mode-Switchable Rate Limiting
 *
 * Usage:
 *   LIMITER_MODE=baseline node server.js   # Static limiter
 *   LIMITER_MODE=semantic node server.js   # Semantic limiter
 */
const express = require('express');
const cors = require('cors');
const { ApolloServer } = require('@apollo/server');
const { expressMiddleware } = require('@apollo/server/express4');
const { makeExecutableSchema } = require('@graphql-tools/schema');
const { v4: uuidv4 } = require('uuid');

const { typeDefs, resolvers, redis, getLastCacheStats, getLastDbTime, resetCacheStats } = require('./schema');
const { initLogger, getCpuUsage, logRequest, closeLogger } = require('./utils/logger');
const { createStaticLimiter } = require('./middleware/staticLimiter');
const { createSemanticLimiter } = require('./middleware/semanticLimiter');

const LIMITER_MODE = process.env.LIMITER_MODE || 'baseline';
const PORT = parseInt(process.env.PORT || '4000');

async function startServer() {
  const app = express();

  // Build executable schema
  const schema = makeExecutableSchema({ typeDefs, resolvers });

  // Apollo plugin for logging AFTER query execution
  const loggingPlugin = {
    async requestDidStart() {
      return {
        async willSendResponse(requestContext) {
          const { contextValue } = requestContext;
          if (!contextValue || !contextValue._srl_requestStart) return;

          const latency = performance.now() - contextValue._srl_requestStart;
          const cpuUsage = await getCpuUsage();
          const cacheStats = getLastCacheStats();
          const dbTime = getLastDbTime();

          const totalKeys = cacheStats.hits + cacheStats.misses;
          const cacheHitRatio = totalKeys > 0 ? cacheStats.hits / totalKeys : 0;

          const lr = contextValue._srl_limiterResult || {};

          logRequest({
            request_id: contextValue._srl_requestId,
            query_type: lr.query_type || 'light',
            raw_cost: lr.raw_cost || 0,
            effective_cost: lr.effective_cost || 0,
            allowed: true,
            latency_ms: latency,
            db_time_ms: dbTime,
            limiter_overhead_ms: lr.overhead_ms || 0,
            cpu_usage: cpuUsage,
            cache_hits: cacheStats.hits,
            cache_misses: cacheStats.misses,
            cache_hit_ratio: cacheHitRatio,
            rejection_reason: '',
          });
        },
      };
    },
  };

  // Initialize Apollo Server with logging plugin
  const apolloServer = new ApolloServer({
    schema,
    introspection: true,
    plugins: [loggingPlugin],
    formatError: (err) => ({
      message: err.message,
      locations: err.locations,
      path: err.path,
    }),
  });

  await apolloServer.start();

  // Initialize logger
  initLogger(LIMITER_MODE);
  console.log(`🔧 Limiter mode: ${LIMITER_MODE.toUpperCase()}`);

  // ──── Middleware Stack ────
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok', mode: LIMITER_MODE });
  });

  // ──── Rate Limiter Selection ────
  let limiterMiddleware;
  if (LIMITER_MODE === 'semantic') {
    limiterMiddleware = createSemanticLimiter(redis);
  } else {
    limiterMiddleware = createStaticLimiter(schema);
  }

  // ──── GraphQL Endpoint ────
  app.use(
    '/graphql',
    // Step 1: Apply rate limiter
    limiterMiddleware,
    // Step 2: Handle rejection or forward to Apollo
    async (req, res, next) => {
      const requestStart = performance.now();
      const requestId = uuidv4();

      // Check limiter result
      const lr = req.limiterResult || {
        allowed: true,
        raw_cost: 0,
        effective_cost: 0,
        overhead_ms: 0,
        rejection_reason: '',
      };

      if (!lr.allowed) {
        // Reject the request — unblock the client immediately
        res.status(429).json({
          errors: [{
            message: lr.rejection_reason,
            extensions: {
              code: 'RATE_LIMITED',
              raw_cost: lr.raw_cost,
              effective_cost: lr.effective_cost,
            },
          }],
        });
        
        // Task 2: Deferred Telemetry Logging
        // Log telemetry after sending response to prevent I/O from blocking Event Loop
        res.on('finish', async () => {
          const cpuUsage = await getCpuUsage();
          const latency = performance.now() - requestStart;
          
          logRequest({
            request_id: requestId,
            query_type: lr.query_type || 'rejected',
            raw_cost: lr.raw_cost,
            effective_cost: lr.effective_cost,
            allowed: false,
            latency_ms: latency,
            db_time_ms: 0,
            limiter_overhead_ms: lr.overhead_ms,
            cpu_usage: cpuUsage,
            cache_hits: lr.cache_hits || 0,
            cache_misses: lr.cache_misses || 0,
            cache_hit_ratio: lr.cache_hit_ratio || 0,
            rejection_reason: lr.rejection_reason,
          });
        });

        return;
      }

      // Reset per-request cache tracking
      resetCacheStats();

      // Pass metadata to Apollo context for the logging plugin
      req._srl_requestId = requestId;
      req._srl_requestStart = requestStart;
      req._srl_limiterResult = lr;

      next();
    },
    // Step 3: Apollo handles the GraphQL execution
    expressMiddleware(apolloServer, {
      context: async ({ req }) => ({
        _srl_requestId: req._srl_requestId,
        _srl_requestStart: req._srl_requestStart,
        _srl_limiterResult: req._srl_limiterResult,
      }),
    })
  );

  // ──── Start Listening ────
  const server = app.listen(PORT, () => {
    console.log(`🚀 GraphQL server ready at http://localhost:${PORT}/graphql`);
    console.log(`📊 Mode: ${LIMITER_MODE}`);
    console.log(`📝 Logs: logs/${LIMITER_MODE}.jsonl`);
  });

  // Graceful shutdown
  process.on('SIGINT', async () => {
    console.log('\n🛑 Shutting down...');
    closeLogger();
    await redis.quit();
    server.close();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    closeLogger();
    await redis.quit();
    server.close();
    process.exit(0);
  });
}

startServer().catch((err) => {
  console.error('❌ Failed to start server:', err);
  process.exit(1);
});
