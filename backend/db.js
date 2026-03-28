const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: parseInt(process.env.PG_PORT || '5432'),
  user: process.env.PG_USER || 'srl_user',
  password: process.env.PG_PASSWORD || 'srl_pass',
  database: process.env.PG_DB || 'srl_ecommerce',
  // CRITICAL: Cap at 50 to force queuing under load
  max: 50,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  console.error('Unexpected PG pool error:', err.message);
});

// ──────────────────────────────────────────────
// Schema Creation
// ──────────────────────────────────────────────
async function createSchema() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Drop existing tables
    await client.query('DROP TABLE IF EXISTS reviews CASCADE');
    await client.query('DROP TABLE IF EXISTS products CASCADE');
    await client.query('DROP TABLE IF EXISTS sellers CASCADE');
    await client.query('DROP TABLE IF EXISTS users CASCADE');

    // Users table (reviewers)
    await client.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) NOT NULL,
        email VARCHAR(200) NOT NULL,
        bio TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Sellers table
    await client.query(`
      CREATE TABLE sellers (
        id SERIAL PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        description TEXT,
        rating DECIMAL(3,2) DEFAULT 0,
        location VARCHAR(200),
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Products table — NOTE: category is intentionally NOT indexed
    await client.query(`
      CREATE TABLE products (
        id SERIAL PRIMARY KEY,
        name VARCHAR(300) NOT NULL,
        description TEXT,
        price DECIMAL(10,2) NOT NULL,
        category VARCHAR(100) NOT NULL,
        tags TEXT,
        seller_id INTEGER REFERENCES sellers(id),
        stock INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Reviews table — NOTE: no index on product_id or user_id intentionally
    await client.query(`
      CREATE TABLE reviews (
        id SERIAL PRIMARY KEY,
        product_id INTEGER REFERENCES products(id),
        user_id INTEGER REFERENCES users(id),
        rating INTEGER CHECK (rating >= 1 AND rating <= 5),
        title VARCHAR(300),
        body TEXT,
        helpful_votes INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // DO NOT create indexes on foreign keys — this is intentional for stress
    // Only the PRIMARY KEY indexes exist

    await client.query('COMMIT');
    console.log('✅ Schema created (intentionally unindexed for stress)');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ──────────────────────────────────────────────
// Seed Data (10,000 rows scaled for i3)
// ──────────────────────────────────────────────
async function seedData() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const categories = [
      'electronics', 'clothing', 'books', 'home-garden',
      'sports', 'toys', 'automotive', 'health', 'food', 'music'
    ];

    // Insert 500 users
    console.log('Seeding 500 users...');
    for (let batch = 0; batch < 5; batch++) {
      const values = [];
      const params = [];
      for (let i = 0; i < 100; i++) {
        const idx = batch * 100 + i;
        const offset = params.length;
        values.push(`($${offset + 1}, $${offset + 2}, $${offset + 3})`);
        params.push(
          `user_${idx}`,
          `user_${idx}@example.com`,
          `Bio for user ${idx}. `.repeat(20) // ~400 chars of text
        );
      }
      await client.query(
        `INSERT INTO users (username, email, bio) VALUES ${values.join(',')}`,
        params
      );
    }

    // Insert 200 sellers
    console.log('Seeding 200 sellers...');
    {
      const values = [];
      const params = [];
      for (let i = 0; i < 200; i++) {
        const offset = params.length;
        values.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4})`);
        params.push(
          `Seller_${i} Corp`,
          `Premium seller specializing in quality products. `.repeat(10),
          (Math.random() * 4 + 1).toFixed(2),
          ['New York', 'London', 'Tokyo', 'Berlin', 'Sydney'][i % 5]
        );
      }
      await client.query(
        `INSERT INTO sellers (name, description, rating, location) VALUES ${values.join(',')}`,
        params
      );
    }

    // Insert 2,000 products
    console.log('Seeding 2,000 products...');
    for (let batch = 0; batch < 20; batch++) {
      const values = [];
      const params = [];
      for (let i = 0; i < 100; i++) {
        const idx = batch * 100 + i;
        const offset = params.length;
        values.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7})`);
        params.push(
          `Product ${idx} - ${categories[idx % categories.length]}`,
          `Detailed description for product ${idx}. `.repeat(30), // ~1KB text
          (Math.random() * 999 + 1).toFixed(2),
          categories[idx % categories.length],
          `tag_${idx % 50},tag_${(idx + 7) % 50},tag_${(idx + 13) % 50}`,
          (idx % 200) + 1, // seller_id
          Math.floor(Math.random() * 1000)
        );
      }
      await client.query(
        `INSERT INTO products (name, description, price, category, tags, seller_id, stock) VALUES ${values.join(',')}`,
        params
      );
    }

    // Insert 10,000 reviews (5 per product on average)
    console.log('Seeding 10,000 reviews...');
    for (let batch = 0; batch < 100; batch++) {
      const values = [];
      const params = [];
      for (let i = 0; i < 100; i++) {
        const idx = batch * 100 + i;
        const offset = params.length;
        values.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6})`);
        params.push(
          (idx % 2000) + 1, // product_id
          (idx % 500) + 1,  // user_id
          Math.floor(Math.random() * 5) + 1,
          `Review title ${idx} - ${'detailed '.repeat(10)}`,
          `This is a comprehensive review body for item ${idx}. `.repeat(20), // ~1KB
          Math.floor(Math.random() * 100)
        );
      }
      await client.query(
        `INSERT INTO reviews (product_id, user_id, rating, title, body, helpful_votes) VALUES ${values.join(',')}`,
        params
      );
    }

    await client.query('COMMIT');
    console.log('✅ Seeded: 500 users, 200 sellers, 2,000 products, 10,000 reviews');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ──────────────────────────────────────────────
// Heavy Query Functions (Real CPU Stress)
// ──────────────────────────────────────────────

/**
 * HEAVY: Multi-JOIN with unindexed category LIKE, 
 * ORDER BY unindexed text column (forces full-table sort)
 */
async function getProductsHeavy(category = 'electronics', limit = 50) {
  const start = performance.now();
  const result = await pool.query(`
    SELECT p.*, s.name AS seller_name, s.rating AS seller_rating, s.location,
           COUNT(r.id) AS review_count, AVG(r.rating) AS avg_rating,
           STRING_AGG(DISTINCT r.title, ' | ') AS review_titles
    FROM products p
    JOIN sellers s ON p.seller_id = s.id
    LEFT JOIN reviews r ON p.id = r.product_id
    CROSS JOIN pg_sleep(0.2)
    WHERE p.category LIKE $1
    GROUP BY p.id, s.name, s.rating, s.location
    ORDER BY p.description, p.tags
    LIMIT $2
  `, [`%${category}%`, limit]);
  const dbTime = performance.now() - start;
  return { rows: result.rows, dbTime };
}

/**
 * HEAVY: Product with all reviews and users (deep nesting)
 */
async function getProductWithReviews(productId) {
  const start = performance.now();
  const result = await pool.query(`
    SELECT p.id AS product_id, p.name AS product_name, p.description AS product_desc,
           p.price, p.category, p.tags, p.stock,
           s.id AS seller_id, s.name AS seller_name, s.description AS seller_desc,
           s.rating AS seller_rating, s.location AS seller_location,
           r.id AS review_id, r.rating AS review_rating, r.title AS review_title,
           r.body AS review_body, r.helpful_votes,
           u.id AS user_id, u.username, u.email, u.bio AS user_bio
    FROM products p
    JOIN sellers s ON p.seller_id = s.id
    LEFT JOIN reviews r ON p.id = r.product_id
    LEFT JOIN users u ON r.user_id = u.id
    CROSS JOIN pg_sleep(0.2)
    WHERE p.id = $1
    ORDER BY r.body, u.bio
  `, [productId]);
  const dbTime = performance.now() - start;
  return { rows: result.rows, dbTime };
}

/**
 * HEAVY: Full catalog search across all tables (worst case)
 */
async function searchCatalog(searchTerm = 'product') {
  const start = performance.now();
  const result = await pool.query(`
    SELECT p.*, s.name AS seller_name,
           COUNT(r.id) AS review_count,
           AVG(r.rating) AS avg_rating,
           STRING_AGG(u.username, ', ') AS reviewers
    FROM products p
    JOIN sellers s ON p.seller_id = s.id
    LEFT JOIN reviews r ON p.id = r.product_id
    LEFT JOIN users u ON r.user_id = u.id
    CROSS JOIN pg_sleep(0.2)
    WHERE p.name ILIKE $1
       OR p.description ILIKE $1
       OR p.tags ILIKE $1
       OR s.name ILIKE $1
    GROUP BY p.id, s.name
    ORDER BY p.description, s.description
    LIMIT 100
  `, [`%${searchTerm}%`]);
  const dbTime = performance.now() - start;
  return { rows: result.rows, dbTime };
}

/**
 * Mutation: Add a review (used for cache invalidation testing)
 */
async function addReview(productId, userId, rating, title, body) {
  const start = performance.now();
  const result = await pool.query(`
    INSERT INTO reviews (product_id, user_id, rating, title, body, helpful_votes)
    VALUES ($1, $2, $3, $4, $5, 0)
    RETURNING *
  `, [productId, userId, rating, title, body]);
  const dbTime = performance.now() - start;
  return { row: result.rows[0], dbTime };
}

// ──────────────────────────────────────────────
// CLI: Seed mode
// ──────────────────────────────────────────────
if (process.argv[2] === 'seed') {
  (async () => {
    try {
      await createSchema();
      await seedData();
      console.log('✅ Database seeding complete');
      process.exit(0);
    } catch (err) {
      console.error('❌ Seeding failed:', err);
      process.exit(1);
    }
  })();
}

module.exports = {
  pool,
  getProductsHeavy,
  getProductWithReviews,
  searchCatalog,
  addReview,
};
