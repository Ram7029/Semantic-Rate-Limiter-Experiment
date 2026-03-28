/**
 * K6 Load Test — Baseline Mode
 *
 * Workload distribution:
 *   65% repeated reads (cache-friendly)
 *   30% new reads (cache misses)
 *   5% mutations (cache invalidation)
 *
 * Scaled for i3: 0 → 50 VUs
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// ──── Custom Metrics ────
const requestsAllowed = new Counter('requests_allowed');
const requestsRejected = new Counter('requests_rejected');
const successRate = new Rate('success_rate');
const latencyTrend = new Trend('graphql_latency', true);

// ──── Config ────
const BASE_URL = __ENV.TARGET_URL || 'http://localhost:4000/graphql';
const TOTAL_ITERATIONS = parseInt(__ENV.TOTAL_ITERATIONS || '1000');

export const options = {
  scenarios: {
    ramp_load: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: '30s', target: 20 },   // Warm-up
        { duration: '60s', target: 80 },   // Ramp up
        { duration: '60s', target: 150 },  // Peak load (3x original)
        { duration: '30s', target: 150 },  // Sustained peak
        { duration: '20s', target: 0 },    // Cool down
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<15000'],
  },
};

// ──── Query Templates ────

// Heavy: Product with deep nesting (reviews + users)
function queryProductDeep(id) {
  return JSON.stringify({
    query: `
      query GetProduct($id: Int!) {
        product(id: $id) {
          id
          name
          description
          price
          category
          tags
          stock
          seller {
            id
            name
            description
            rating
            location
          }
          reviews(limit: 10) {
            id
            rating
            title
            body
            helpful_votes
            user {
              id
              username
              email
              bio
            }
          }
          review_count
          avg_rating
        }
      }
    `,
    variables: { id },
  });
}

// Medium: Products by category
function queryProductsByCategory(category, limit = 20) {
  return JSON.stringify({
    query: `
      query GetProducts($category: String!, $limit: Int) {
        products(category: $category, limit: $limit) {
          id
          name
          description
          price
          category
          seller {
            id
            name
            rating
            location
          }
          review_count
          avg_rating
        }
      }
    `,
    variables: { category, limit },
  });
}

// Heavy: Catalog search
function querySearch(term) {
  return JSON.stringify({
    query: `
      query Search($term: String!) {
        searchCatalog(term: $term) {
          total
          products {
            id
            name
            description
            price
            category
            seller {
              name
              rating
            }
            review_count
            avg_rating
          }
        }
      }
    `,
    variables: { term },
  });
}

// Mutation: Add review (invalidates cache)
function mutationAddReview(productId) {
  return JSON.stringify({
    query: `
      mutation AddReview($productId: Int!, $userId: Int!, $rating: Int!, $title: String!, $body: String!) {
        addReview(productId: $productId, userId: $userId, rating: $rating, title: $title, body: $body) {
          success
          review {
            id
            rating
            title
          }
        }
      }
    `,
    variables: {
      productId,
      userId: Math.floor(Math.random() * 500) + 1,
      rating: Math.floor(Math.random() * 5) + 1,
      title: `Load test review ${Date.now()}`,
      body: `This is a load test review body with enough text to be realistic. `.repeat(5),
    },
  });
}

// ──── Deterministic "Popular" IDs (for cache hits) ────
const POPULAR_PRODUCT_IDS = [1, 5, 10, 15, 20, 25, 50, 100, 200, 500];
const CATEGORIES = ['electronics', 'clothing', 'books', 'sports', 'home-garden'];
const SEARCH_TERMS = ['product', 'quality', 'premium', 'detailed', 'review'];

// ──── Main Test Logic ────
export default function () {
  const rand = Math.random();
  const userId = `user-${__VU}`;

  const headers = {
    'Content-Type': 'application/json',
    'x-user-id': userId,
  };

  let payload;
  let queryLabel;

  if (rand < 0.65) {
    // 65% — Repeated reads (popular products, same categories)
    const popularId = POPULAR_PRODUCT_IDS[Math.floor(Math.random() * POPULAR_PRODUCT_IDS.length)];

    if (Math.random() < 0.5) {
      payload = queryProductDeep(popularId);
      queryLabel = 'product_deep_cached';
    } else {
      const cat = CATEGORIES[Math.floor(Math.random() * 2)]; // Stick to 2 categories
      payload = queryProductsByCategory(cat, 20);
      queryLabel = 'products_list_cached';
    }
  } else if (rand < 0.95) {
    // 30% — New reads (random products, varied categories)
    const randomId = Math.floor(Math.random() * 2000) + 1;

    if (Math.random() < 0.4) {
      payload = queryProductDeep(randomId);
      queryLabel = 'product_deep_new';
    } else if (Math.random() < 0.7) {
      const cat = CATEGORIES[Math.floor(Math.random() * CATEGORIES.length)];
      payload = queryProductsByCategory(cat, 50);
      queryLabel = 'products_list_new';
    } else {
      const term = SEARCH_TERMS[Math.floor(Math.random() * SEARCH_TERMS.length)];
      payload = querySearch(term);
      queryLabel = 'search_catalog';
    }
  } else {
    // 5% — Mutations (cache invalidation)
    const productId = Math.floor(Math.random() * 2000) + 1;
    payload = mutationAddReview(productId);
    queryLabel = 'mutation_add_review';
  }

  const res = http.post(BASE_URL, payload, {
    headers,
    tags: { query: queryLabel },
  });

  const isSuccess = res.status === 200;

  check(res, {
    'status is 200 or 429': (r) => r.status === 200 || r.status === 429,
  });

  if (isSuccess) {
    requestsAllowed.add(1);
    successRate.add(1);
  } else {
    requestsRejected.add(1);
    successRate.add(0);
  }

  latencyTrend.add(res.timings.duration);

  // Small think time to simulate real users
  sleep(Math.random() * 0.5);
}

export function handleSummary(data) {
  return {
    stdout: JSON.stringify(data, null, 2),
  };
}
