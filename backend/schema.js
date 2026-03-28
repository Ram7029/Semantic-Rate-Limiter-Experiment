const { makeExecutableSchema } = require('@graphql-tools/schema');
const Redis = require('ioredis');
const { getProductsHeavy, getProductWithReviews, searchCatalog, addReview } = require('./db');

// ──────────────────────────────────────────────
// Redis Client (Read-Through Cache)
// ──────────────────────────────────────────────
const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379'),
  maxRetriesPerRequest: 3,
  retryDelayOnFailover: 100,
});

redis.on('error', (err) => console.error('Redis error:', err.message));

const CACHE_TTL = 300; // 5 minutes

// ──────────────────────────────────────────────
// Cache Helpers
// ──────────────────────────────────────────────

async function cacheGet(key) {
  try {
    const data = await redis.get(key);
    return data ? JSON.parse(data) : null;
  } catch {
    return null;
  }
}

async function cacheSet(key, data) {
  try {
    await redis.set(key, JSON.stringify(data), 'EX', CACHE_TTL);
  } catch (err) {
    console.error('Cache set error:', err.message);
  }
}

async function cacheInvalidate(pattern) {
  try {
    const keys = await redis.keys(pattern);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } catch (err) {
    console.error('Cache invalidation error:', err.message);
  }
}

// ──────────────────────────────────────────────
// Per-Request Cache Tracking
// ──────────────────────────────────────────────
// These are set per-request and read by the server for logging
let _lastCacheStats = { hits: 0, misses: 0 };
let _lastDbTime = 0;

function getLastCacheStats() { return _lastCacheStats; }
function getLastDbTime() { return _lastDbTime; }
function resetCacheStats() { _lastCacheStats = { hits: 0, misses: 0 }; _lastDbTime = 0; }

// ──────────────────────────────────────────────
// Type Definitions
// ──────────────────────────────────────────────
const typeDefs = `
  type User {
    id: Int!
    username: String!
    email: String!
    bio: String
  }

  type Seller {
    id: Int!
    name: String!
    description: String
    rating: Float
    location: String
  }

  type Review {
    id: Int!
    rating: Int!
    title: String
    body: String
    helpful_votes: Int
    user: User
  }

  type Product {
    id: Int!
    name: String!
    description: String
    price: Float!
    category: String!
    tags: String
    stock: Int
    seller: Seller
    reviews(limit: Int): [Review!]!
    review_count: Int
    avg_rating: Float
  }

  type SearchResult {
    products: [Product!]!
    total: Int!
  }

  type MutationResult {
    success: Boolean!
    review: Review
  }

  type Query {
    product(id: Int!): Product
    products(category: String!, limit: Int): [Product!]!
    searchCatalog(term: String!): SearchResult!
  }

  type Mutation {
    addReview(productId: Int!, userId: Int!, rating: Int!, title: String!, body: String!): MutationResult!
  }
`;

// ──────────────────────────────────────────────
// Resolvers
// ──────────────────────────────────────────────
const resolvers = {
  Query: {
    // Single product with deep nesting (Product -> Seller + Reviews -> User)
    product: async (_, { id }) => {
      const cacheKey = `product:${id}`;
      const cached = await cacheGet(cacheKey);
      if (cached) {
        _lastCacheStats.hits++;
        return cached;
      }
      _lastCacheStats.misses++;

      const { rows, dbTime } = await getProductWithReviews(id);
      _lastDbTime += dbTime;

      if (rows.length === 0) return null;

      // Transform flat JOIN result into nested structure
      const first = rows[0];
      const product = {
        id: first.product_id,
        name: first.product_name,
        description: first.product_desc,
        price: parseFloat(first.price),
        category: first.category,
        tags: first.tags,
        stock: first.stock,
        seller: {
          id: first.seller_id,
          name: first.seller_name,
          description: first.seller_desc,
          rating: parseFloat(first.seller_rating),
          location: first.seller_location,
        },
        reviews: [],
        review_count: 0,
        avg_rating: 0,
      };

      const reviewMap = new Map();
      let totalRating = 0;
      for (const row of rows) {
        if (row.review_id && !reviewMap.has(row.review_id)) {
          const review = {
            id: row.review_id,
            rating: row.review_rating,
            title: row.review_title,
            body: row.review_body,
            helpful_votes: row.helpful_votes,
            user: {
              id: row.user_id,
              username: row.username,
              email: row.email,
              bio: row.user_bio,
            },
          };
          reviewMap.set(row.review_id, review);
          product.reviews.push(review);
          totalRating += row.review_rating;
        }
      }
      product.review_count = product.reviews.length;
      product.avg_rating = product.reviews.length > 0
        ? Math.round((totalRating / product.reviews.length) * 100) / 100
        : 0;

      await cacheSet(cacheKey, product);
      return product;
    },

    // Products list by category (heavy multi-JOIN)
    products: async (_, { category, limit = 50 }) => {
      const cacheKey = `products:${category}:${limit}`;
      const cached = await cacheGet(cacheKey);
      if (cached) {
        _lastCacheStats.hits++;
        return cached;
      }
      _lastCacheStats.misses++;

      const { rows, dbTime } = await getProductsHeavy(category, limit);
      _lastDbTime += dbTime;

      const products = rows.map(r => ({
        id: r.id,
        name: r.name,
        description: r.description,
        price: parseFloat(r.price),
        category: r.category,
        tags: r.tags,
        stock: r.stock,
        review_count: parseInt(r.review_count) || 0,
        avg_rating: parseFloat(r.avg_rating) || 0,
        seller: {
          id: 0,
          name: r.seller_name,
          rating: parseFloat(r.seller_rating),
          location: r.location,
        },
        reviews: [],
      }));

      await cacheSet(cacheKey, products);
      return products;
    },

    // Full-text catalog search (worst case query)
    searchCatalog: async (_, { term }) => {
      const cacheKey = `search:${term}`;
      const cached = await cacheGet(cacheKey);
      if (cached) {
        _lastCacheStats.hits++;
        return cached;
      }
      _lastCacheStats.misses++;

      const { rows, dbTime } = await searchCatalog(term);
      _lastDbTime += dbTime;

      const result = {
        products: rows.map(r => ({
          id: r.id,
          name: r.name,
          description: r.description,
          price: parseFloat(r.price),
          category: r.category,
          tags: r.tags,
          stock: r.stock,
          review_count: parseInt(r.review_count) || 0,
          avg_rating: parseFloat(r.avg_rating) || 0,
          seller: { id: 0, name: r.seller_name },
          reviews: [],
        })),
        total: rows.length,
      };

      await cacheSet(cacheKey, result);
      return result;
    },
  },

  Mutation: {
    addReview: async (_, { productId, userId, rating, title, body }) => {
      const { row, dbTime } = await addReview(productId, userId, rating, title, body);
      _lastDbTime += dbTime;

      // ❗ CRITICAL: Invalidate cache for this product AND related list caches
      await cacheInvalidate(`product:${productId}`);
      await cacheInvalidate('products:*');
      await cacheInvalidate('search:*');

      _lastCacheStats.misses++; // Mutations always count as a miss

      return {
        success: true,
        review: {
          id: row.id,
          rating: row.rating,
          title: row.title,
          body: row.body,
          helpful_votes: row.helpful_votes,
        },
      };
    },
  },

  // Nested resolvers not needed — we resolve eagerly in the query resolvers
  // This avoids N+1 and makes cache behavior predictable
};

module.exports = {
  typeDefs,
  resolvers,
  redis,
  getLastCacheStats,
  getLastDbTime,
  resetCacheStats,
};
