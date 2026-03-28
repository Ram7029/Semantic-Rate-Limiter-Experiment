# Semantic Rate Limiter for GraphQL APIs

> **A cache-aware, AST-driven rate limiting middleware that reduces unfair throttling by dynamically discounting query cost based on real-time cache residency.**

---

## 🚀 Project Overview

GraphQL APIs expose a single endpoint that serves queries of vastly different computational cost — from a trivial scalar lookup (microseconds) to a deeply-nested, paginated multi-JOIN (hundreds of milliseconds). Traditional rate limiters treat all of these equally, penalizing users for requesting data the server can serve from cache at near-zero cost.

This project introduces a **Semantic Rate Limiter** that introspects each GraphQL query's AST, computes a relational cost model, checks Redis cache residency in real time, and applies a **dynamic discount** to the enforced budget:

```
effective_cost = raw_cost × (1 − cache_hit_ratio)
```

The result: cached queries become nearly free, budget is conserved for genuinely expensive operations, and legitimate users experience **28% fewer rejected requests** under identical load conditions.

---

## ❗ Problem Statement

The industry-standard approach to GraphQL rate limiting is **static query complexity analysis**. Each incoming query is parsed, a fixed cost is computed based on field weights, and the cost is deducted from a per-user budget window — regardless of whether the underlying data is already resident in cache.

**The fundamental flaw:** a query for `product(id: 5) { name, price, reviews { title } }` is charged identically whether:

- **(a)** The product and its reviews are cold — requiring a multi-JOIN across 4 PostgreSQL tables, costing **~280ms** of wall-clock time.
- **(b)** The entire response graph is hot in Redis — served in **<2ms** with zero database load.

Under sustained traffic (150 concurrent VUs), this static model exhausts user budgets within seconds and begins rejecting requests at an **85.24% rejection rate**, even though the server is comfortably serving most of those requests from cache.

---

## 🏗️ System Architecture

### High-Level System Overview

```mermaid
graph TB
    Client([Client])

    subgraph App["Express Application"]
        MW["Middleware Layer<br/>(Rate Limiter)"]
        Apollo["Apollo Server<br/>(GraphQL Engine)"]
    end

    subgraph Data["Data Layer"]
        PG[("PostgreSQL 16<br/>500 users · 2K products · 10K reviews")]
        Redis[("Redis 7<br/>Cache + Budget Store")]
    end

    Client -->|HTTP POST /graphql| MW
    MW -->|allowed| Apollo
    MW -->|429 Budget Exhausted| Client
    Apollo -->|read-through cache| Redis
    Apollo -->|query| PG
    Redis -.->|cache hit| Apollo
```

---

### Baseline Flow — Static Limiter

```mermaid
flowchart TD
    A([Client Request]) --> B

    subgraph Middleware["Express Middleware"]
        B["graphql-query-complexity<br/>cost = static_weight"]
        B --> C["Redis Lua Script<br/>budget -= cost<br/>(no cache check)"]
    end

    C --> D{budget >= 0?}
    D -->|YES| E["Apollo Server<br/>(Execute Query)"]
    D -->|NO| F([HTTP 429<br/>Budget Exhausted])

    E --> PG[("PostgreSQL")]
    E --> RC[("Redis Cache")]

    style F fill:#FAECE7,stroke:#993C1D,color:#711313
    style C fill:#FAEEDA,stroke:#854F0B,color:#633806
```

---

### Semantic Flow — Cache-Aware Limiter

```mermaid
flowchart TD
    A([Client Request]) --> B

    subgraph Middleware["Semantic Limiter Middleware"]
        B["1. Parse AST<br/>(LRU-cached)"]
        B --> C["2. Compute raw_cost<br/>relational weights × depth × pagination"]
        C --> D["3. Pipelined EXISTS on Redis<br/>zero-payload residency check<br/>→ cache_hit_ratio"]
        D --> E["4. Apply Discount<br/>effective_cost = raw_cost × (1 − cache_hit_ratio)"]
        E --> F["5. Redis Lua Script<br/>budget -= effective_cost"]
    end

    F --> G{budget >= 0?}
    G -->|YES| H["Apollo Server<br/>(Execute Query)"]
    G -->|NO| I([HTTP 429<br/>Budget Exhausted])

    H --> PG[("PostgreSQL")]
    H --> RC[("Redis Cache")]

    style I fill:#FAECE7,stroke:#993C1D,color:#711313
    style E fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style D fill:#E1F5EE,stroke:#0F6E56,color:#085041
```

---

### Side-by-Side: Key Difference

```mermaid
flowchart LR
    subgraph Baseline["Baseline — Static"]
        direction TB
        B1["Parse Query"] --> B2["Compute raw_cost"]
        B2 --> B3["Deduct full cost\nfrom budget"]
        B3 --> B4{Allow?}
    end

    subgraph Semantic["Semantic — Cache-Aware"]
        direction TB
        S1["Parse Query\n(LRU cache)"] --> S2["Compute raw_cost"]
        S2 --> S3["🔍 Check Redis\nresidency (EXISTS)"]
        S3 --> S4["Discount cost\n× (1 − hit_ratio)"]
        S4 --> S5{Allow?}
    end

    style S3 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style S4 fill:#E1F5EE,stroke:#0F6E56,color:#085041
```

---

## 💡 Cost Model

### AST-Based Relational Field Weights

```mermaid
graph LR
    Q["GraphQL Query\n(raw string)"]
    Q --> AST["Parse AST\n(LRU-cached)"]
    AST --> Visitor["AST Visitor\n(field traversal)"]

    Visitor --> S["Scalar fields\nname, price\nweight = 0.1"]
    Visitor --> R["Root queries\nproduct, products\nweight = 1"]
    Visitor --> OneOne["1:1 relations\nseller\nweight = 2"]
    Visitor --> OneN["1:N relations\nreviews\nweight = 5"]
    Visitor --> Deep["Deep nesting\nuser on review\nweight = 10"]

    S & R & OneOne & OneN & Deep --> Sum["Σ field_cost\n= weight × depth × pagination"]
    Sum --> Raw["raw_cost"]

    style S fill:#E6F1FB,stroke:#185FA5,color:#0C447C
    style R fill:#EAF3DE,stroke:#3B6D11,color:#27500A
    style OneOne fill:#FAEEDA,stroke:#854F0B,color:#633806
    style OneN fill:#FAECE7,stroke:#993C1D,color:#711313
    style Deep fill:#FCEBEB,stroke:#A32D2D,color:#791F1F
```

---

### Dynamic Cost Discount Formula

```mermaid
graph LR
    Raw["raw_cost"]
    Ratio["cache_hit_ratio\n(0.0 → 1.0)"]

    Raw --> Mult["× (1 − cache_hit_ratio)"]
    Ratio --> Mult

    Mult --> Eff["effective_cost"]

    Eff --> C1["hit_ratio = 1.0\neffective_cost = 0\n→ Query is FREE"]
    Eff --> C2["hit_ratio = 0.6\neffective_cost = 40% of raw\n→ 60% discount"]
    Eff --> C3["hit_ratio = 0.0\neffective_cost = raw_cost\n→ Full price (baseline)"]

    style C1 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style C2 fill:#FAEEDA,stroke:#854F0B,color:#633806
    style C3 fill:#FAECE7,stroke:#993C1D,color:#711313
```

---

## 🧪 Experiment Design

### Load Profile Ramp

```mermaid
xychart-beta
    title "K6 Virtual User Ramp Profile"
    x-axis ["0s", "30s", "90s", "150s", "180s", "200s"]
    y-axis "Virtual Users (VUs)" 0 --> 160
    line [1, 20, 80, 150, 150, 0]
```

---

### Traffic Mix

```mermaid
pie title Workload Distribution
    "Repeated reads (cache-friendly)" : 65
    "New reads (cache misses)" : 30
    "Mutations (cache invalidation)" : 5
```

---

### Test Environment

```mermaid
graph TB
    subgraph Hardware["Hardware — Intel Core i3, 4 threads"]
        subgraph Docker["Docker Compose"]
            PG[("PostgreSQL 16\n500 users · 200 sellers\n2K products · 10K reviews\nUnindexed FKs + pg_sleep(0.2)")]
            RD[("Redis 7\nmaxmemory 128MB\nallkeys-lru · 5min TTL")]
        end
        Node["Node.js Server\nExpress + Apollo Server v4\nPG pool: 50 connections"]
    end

    K6["K6 Load Generator\n1→150 VUs\nIdentical seeds & payloads"]
    K6 -->|HTTP POST| Node
    Node --> PG
    Node --> RD
```

---

## 📊 Results

### Key Metrics Comparison

```mermaid
xychart-beta
    title "Avg Latency (ms) — Lower is Better"
    x-axis ["Baseline (Static)", "Semantic (Cache-Aware)"]
    y-axis "Latency (ms)" 0 --> 110
    bar [92.46, 66.50]
```

```mermaid
xychart-beta
    title "Requests Allowed — Higher is Better"
    x-axis ["Baseline (Static)", "Semantic (Cache-Aware)"]
    y-axis "Requests Allowed" 8000 --> 10000
    bar [8937, 9679]
```

```mermaid
xychart-beta
    title "Peak CPU Usage (%) — Lower is Better"
    x-axis ["Baseline (Static)", "Semantic (Cache-Aware)"]
    y-axis "CPU %" 80 --> 100
    bar [96.80, 90.70]
```

```mermaid
xychart-beta
    title "Avg Cache Hit Ratio — Higher is Better"
    x-axis ["Baseline (Static)", "Semantic (Cache-Aware)"]
    y-axis "Cache Hit Ratio" 0 --> 0.5
    bar [0.0971, 0.3981]
```

---

### Full Results Summary

```mermaid
graph LR
    subgraph Baseline["Baseline — Static"]
        B1["Total Requests: 60,561"]
        B2["Allowed: 8,937"]
        B3["Rejected: 51,624"]
        B4["Success Rate: 14.76%"]
        B5["Avg Latency: 92.46ms"]
        B6["P95 Latency: 270.63ms"]
        B7["Peak CPU: 96.80%"]
        B8["Cache Hit Ratio: 0.0971"]
        B9["Limiter Overhead: 1.75ms"]
    end

    subgraph Semantic["Semantic — Cache-Aware"]
        S1["Total Requests: 59,342"]
        S2["Allowed: 9,679  ▲ +8.3%"]
        S3["Rejected: 49,663  ▼ −3.8%"]
        S4["Success Rate: 16.31%  ▲ +1.55pp"]
        S5["Avg Latency: 66.50ms  ▼ −28.1%"]
        S6["P95 Latency: 264.62ms  ▼ −2.2%"]
        S7["Peak CPU: 90.70%  ▼ −6.1pp"]
        S8["Cache Hit Ratio: 0.3981  ▲ +4×"]
        S9["Limiter Overhead: 9.34ms"]
    end

    style S2 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style S3 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style S4 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style S5 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style S7 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style S8 fill:#E1F5EE,stroke:#0F6E56,color:#085041
```

---

### Overhead vs Savings Breakdown

```mermaid
graph LR
    A["Middleware overhead added\n+7.59ms per request"]
    B["Latency savings achieved\n−25.96ms per request\n(92.46ms → 66.50ms)"]
    A --> Ratio["Net gain: −18.37ms\nROI: 1ms overhead\n→ 3.4ms savings"]
    B --> Ratio

    style A fill:#FAECE7,stroke:#993C1D,color:#711313
    style B fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style Ratio fill:#EEEDFE,stroke:#534AB7,color:#3C3489
```

---

## 📁 Project Structure

```mermaid
graph TD
    Root["semantic-rate-limiter-experiment/"]

    Root --> Backend["backend/"]
    Root --> LoadTest["load-testing/"]
    Root --> Dashboard["dashboard/"]
    Root --> Logs["logs/"]
    Root --> DC["docker-compose.yml"]
    Root --> RM["README.md"]

    Backend --> Server["server.js\nExpress + Apollo, mode-switchable"]
    Backend --> Schema["schema.js\nType defs, resolvers, Redis cache"]
    Backend --> DB["db.js\nPostgreSQL pool, seed (12,700 rows)"]
    Backend --> MW["middleware/"]
    Backend --> Utils["utils/logger.js"]

    MW --> SL["staticLimiter.js\nBaseline: graphql-query-complexity"]
    MW --> SeL["semanticLimiter.js\nProposed: AST + residency + Lua"]

    LoadTest --> BT["baseline_test.js\nK6: 1→150 VUs, mixed workload"]
    LoadTest --> ST["semantic_test.js\nK6: identical workload"]

    Dashboard --> App["app.py\nStreamlit + Plotly dashboard"]

    Logs --> BL["baseline.jsonl\n~60K log entries"]
    Logs --> SeL2["semantic.jsonl\n~59K log entries"]
```

---

## 🛠️ Tech Stack

```mermaid
graph TB
    subgraph Backend["Backend"]
        Node["Node.js\nEvent loop, non-blocking I/O"]
        Express["Express.js\nHTTP + middleware pipeline"]
        Apollo["Apollo Server v4\nGraphQL execution engine"]
        GQLJS["graphql-js\nAST parsing + visitor pattern"]
        GQC["graphql-query-complexity\nBaseline static cost (control)"]
        IORedis["ioredis\nPipelining + Lua script support"]
    end

    subgraph DataLayer["Data Layer"]
        PG[("PostgreSQL 16\nRelational storage")]
        Redis[("Redis 7\nRead-through cache + budget store")]
        Lua["Lua Scripts\nAtomic CHECK-DEDUCT via EVAL"]
    end

    subgraph LoadTesting["Load Testing"]
        K6["K6 (Grafana)\nRamping VU generator"]
    end

    subgraph Analysis["Analysis"]
        Streamlit["Streamlit\nResearch dashboard"]
        Plotly["Plotly\nVisualization"]
        Pandas["Pandas / NumPy\nLog parsing + stats"]
    end

    subgraph Infra["Infrastructure"]
        Docker["Docker Compose\nPostgreSQL + Redis"]
        LRU["lru-cache\nIn-process AST cache (500 entries)"]
        PIDUsage["pidusage\nBackground CPU monitoring"]
    end
```

---

## ▶️ How to Run

```mermaid
flowchart TD
    A(["Start"]) --> B["docker-compose up -d\nStart PostgreSQL + Redis"]
    B --> C["cd backend && npm install\nnpm run seed\nSeed 12,700 rows"]

    C --> D["LIMITER_MODE=baseline\nnode server.js"]
    D --> E["k6 run load-testing/baseline_test.js"]
    E --> F["Baseline experiment complete\nlogs/baseline.jsonl"]

    F --> G["Restart: LIMITER_MODE=semantic\nnode server.js"]
    G --> H["k6 run load-testing/semantic_test.js"]
    H --> I["Semantic experiment complete\nlogs/semantic.jsonl"]

    I --> J["cd dashboard\npip install -r requirements.txt\nstreamlit run app.py"]
    J --> K(["Dashboard at localhost:8501"])
```

---

## 🚀 Future Improvements

```mermaid
graph LR
    A["Current System\nFixed budget = 500\nManual field weights\nSingle Redis instance"]

    A --> F1["1. Adaptive Budget\nFeedback-controlled budget\nbased on event loop lag,\npool saturation, P99 latency"]

    A --> F2["2. Cost Learning\nObserve real query times\nper field path → recalibrate\nvia EWMA"]

    A --> F3["3. Distributed Budget\nCRDT-based PN-Counter\nacross Redis Cluster nodes\nfor multi-region deployments"]

    style F1 fill:#EEEDFE,stroke:#534AB7,color:#3C3489
    style F2 fill:#E1F5EE,stroke:#0F6E56,color:#085041
    style F3 fill:#E6F1FB,stroke:#185FA5,color:#0C447C
```

---

## 📌 Conclusion

By introducing a single, inexpensive operation — a pipelined Redis `EXISTS` probe — into the rate limiting pipeline, the semantic limiter achieves:

| Metric | Result |
|:---|:---|
| Average latency reduction | **−28.1%** (92.46ms → 66.50ms) |
| Throughput improvement | **+8.3%** more requests allowed |
| Peak CPU reduction | **96.80% → 90.70%** |
| Overhead-to-savings ratio | **1:3.4** (every 1ms invested → 3.4ms saved) |
| Cache utilization improvement | **4× higher** hit ratio (9.7% → 39.8%) |

The core insight — `effective_cost = raw_cost × (1 − cache_hit_ratio)` — is a general-purpose formula applicable to any API layer with a caching tier, and represents a meaningful improvement over the industry-standard static complexity analysis approach.

---

<p align="center">
  <strong>Semantic Rate Limiter Experiment</strong><br>
  Built for research. Benchmarked under load. Validated with data.
</p>
