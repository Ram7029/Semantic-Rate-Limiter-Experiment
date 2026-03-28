"""
Semantic Rate Limiter — Research Dashboard
==========================================
Post-mortem analysis of baseline vs semantic rate limiter experiments.
Reads JSONL logs from logs/baseline.jsonl and logs/semantic.jsonl.

Required graphs:
  1. Throughput (requests/sec vs query count)
  2. Success Rate (% accepted vs rejected)
  3. CPU Usage (with >80% danger zone)
  4. Latency (average + p95)
  5. Cache Efficiency (hit ratio over time)
  6. Middleware Overhead (limiter_overhead_ms comparison)
  + Insights Panel with computed deltas
"""

import streamlit as st
import pandas as pd
import numpy as np
import plotly.graph_objects as go
from plotly.subplots import make_subplots
import json
import os
from pathlib import Path

# ──────────────────────────────────────────────
# Page Config
# ──────────────────────────────────────────────
st.set_page_config(
    page_title="Semantic Rate Limiter — Research Dashboard",
    page_icon="📊",
    layout="wide",
    initial_sidebar_state="expanded",
)

# ──────────────────────────────────────────────
# Styling
# ──────────────────────────────────────────────
st.markdown("""
<style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap');

    .stApp {
        font-family: 'Inter', sans-serif;
    }

    .metric-card {
        background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
        border: 1px solid rgba(255,255,255,0.08);
        border-radius: 12px;
        padding: 20px;
        text-align: center;
        box-shadow: 0 4px 20px rgba(0,0,0,0.3);
    }

    .metric-value {
        font-size: 2.2rem;
        font-weight: 700;
        background: linear-gradient(135deg, #00d2ff 0%, #7b2ff7 100%);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
        margin: 4px 0;
    }

    .metric-label {
        font-size: 0.85rem;
        color: #8892b0;
        text-transform: uppercase;
        letter-spacing: 1px;
    }

    .metric-delta-positive {
        color: #00e676;
        font-size: 0.9rem;
        font-weight: 600;
    }

    .metric-delta-negative {
        color: #ff5252;
        font-size: 0.9rem;
        font-weight: 600;
    }

    .insight-box {
        background: linear-gradient(135deg, #0f2027 0%, #203a43 50%, #2c5364 100%);
        border-left: 4px solid #00d2ff;
        border-radius: 8px;
        padding: 16px 20px;
        margin: 8px 0;
        font-size: 0.95rem;
    }

    .header-title {
        background: linear-gradient(135deg, #00d2ff 0%, #7b2ff7 100%);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
        font-size: 2.5rem;
        font-weight: 700;
        margin-bottom: 0;
    }

    div[data-testid="stMetric"] {
        background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
        border: 1px solid rgba(255,255,255,0.08);
        border-radius: 12px;
        padding: 16px;
        box-shadow: 0 4px 20px rgba(0,0,0,0.3);
    }
</style>
""", unsafe_allow_html=True)


# ──────────────────────────────────────────────
# Data Loading
# ──────────────────────────────────────────────
LOGS_DIR = Path(__file__).parent.parent / "logs"

@st.cache_data
def load_logs(filepath):
    """Load JSONL log file into a DataFrame."""
    if not filepath.exists():
        return pd.DataFrame()

    records = []
    with open(filepath, 'r') as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    records.append(json.loads(line))
                except json.JSONDecodeError:
                    continue

    if not records:
        return pd.DataFrame()

    df = pd.DataFrame(records)
    df['timestamp'] = pd.to_datetime(df['timestamp'])
    df = df.sort_values('request_number').reset_index(drop=True)
    return df


def compute_rolling(df, column, window=20):
    """Compute rolling average for smoother visualization."""
    return df[column].rolling(window=window, min_periods=1).mean()


# ──────────────────────────────────────────────
# Sidebar Controls
# ──────────────────────────────────────────────
st.sidebar.markdown("## 🎛️ Controls")

# Toggle display
show_baseline = st.sidebar.checkbox("Show Baseline", value=True)
show_semantic = st.sidebar.checkbox("Show Semantic", value=True)

# Load data
baseline_df = load_logs(LOGS_DIR / "baseline.jsonl")
semantic_df = load_logs(LOGS_DIR / "semantic.jsonl")

has_baseline = not baseline_df.empty
has_semantic = not semantic_df.empty

if not has_baseline and not has_semantic:
    st.markdown('<p class="header-title">Semantic Rate Limiter</p>', unsafe_allow_html=True)
    st.markdown("### Research Dashboard")
    st.warning("⚠️ No log data found. Run the load tests first to generate `logs/baseline.jsonl` and `logs/semantic.jsonl`.")
    st.markdown("""
    **Quick Start:**
    ```bash
    # 1. Start backend in baseline mode
    cd backend && set LIMITER_MODE=baseline && node server.js

    # 2. Run baseline load test
    k6 run load-testing/baseline_test.js

    # 3. Restart backend in semantic mode
    cd backend && set LIMITER_MODE=semantic && node server.js

    # 4. Run semantic load test
    k6 run load-testing/semantic_test.js

    # 5. Launch dashboard
    cd dashboard && streamlit run app.py
    ```
    """)
    st.stop()

# Query range slider
max_requests = max(
    len(baseline_df) if has_baseline else 0,
    len(semantic_df) if has_semantic else 0,
)

query_range = st.sidebar.slider(
    "Query Range",
    min_value=0,
    max_value=max_requests,
    value=(0, max_requests),
    step=10,
)

# Smoothing window
smoothing = st.sidebar.slider("Smoothing Window", min_value=1, max_value=50, value=15)

# Metric selector
metric_focus = st.sidebar.selectbox(
    "Focus Metric",
    ["All Metrics", "Throughput", "Success Rate", "CPU Usage", "Latency", "Cache Efficiency", "Middleware Overhead"],
)

# Apply range filter
if has_baseline:
    baseline_df = baseline_df.iloc[query_range[0]:query_range[1]]
if has_semantic:
    semantic_df = semantic_df.iloc[query_range[0]:query_range[1]]


# ──────────────────────────────────────────────
# Color Palette
# ──────────────────────────────────────────────
COLORS = {
    'baseline': '#ff6b6b',       # Coral red
    'semantic': '#4ecdc4',       # Teal
    'baseline_fill': 'rgba(255,107,107,0.15)',
    'semantic_fill': 'rgba(78,205,196,0.15)',
    'danger': '#ff5252',
    'warning': '#ffc107',
    'success': '#00e676',
    'neutral': '#8892b0',
    'bg': '#0a192f',
    'grid': 'rgba(255,255,255,0.06)',
}

LAYOUT_DEFAULTS = dict(
    template='plotly_dark',
    paper_bgcolor='rgba(0,0,0,0)',
    plot_bgcolor='rgba(10,25,47,0.6)',
    font=dict(family='Inter, sans-serif', color='#ccd6f6'),
    xaxis=dict(gridcolor=COLORS['grid'], zeroline=False),
    yaxis=dict(gridcolor=COLORS['grid'], zeroline=False),
    legend=dict(
        bgcolor='rgba(0,0,0,0.3)',
        bordercolor='rgba(255,255,255,0.1)',
        borderwidth=1,
        font=dict(size=12),
    ),
    margin=dict(l=60, r=30, t=50, b=50),
    hoverlabel=dict(
        bgcolor='rgba(10,25,47,0.95)',
        bordercolor='rgba(255,255,255,0.2)',
        font=dict(size=13, family='Inter'),
    ),
)


# ──────────────────────────────────────────────
# Header
# ──────────────────────────────────────────────
st.markdown('<p class="header-title">Semantic Rate Limiter</p>', unsafe_allow_html=True)
st.markdown("### Research-Grade Performance Analysis")
st.markdown("---")


# ──────────────────────────────────────────────
# Insights Panel
# ──────────────────────────────────────────────
if has_baseline and has_semantic:
    st.markdown("## 📊 Key Insights")

    bl_allowed = baseline_df['allowed'].sum()
    bl_total = len(baseline_df)
    sm_allowed = semantic_df['allowed'].sum()
    sm_total = len(semantic_df)

    bl_success_rate = (bl_allowed / bl_total * 100) if bl_total > 0 else 0
    sm_success_rate = (sm_allowed / sm_total * 100) if sm_total > 0 else 0

    bl_avg_latency = baseline_df[baseline_df['allowed']]['latency_ms'].mean() if bl_allowed > 0 else 0
    sm_avg_latency = semantic_df[semantic_df['allowed']]['latency_ms'].mean() if sm_allowed > 0 else 0

    bl_avg_cpu = baseline_df['cpu_usage'].mean()
    sm_avg_cpu = semantic_df['cpu_usage'].mean()

    bl_avg_overhead = baseline_df['limiter_overhead_ms'].mean()
    sm_avg_overhead = semantic_df['limiter_overhead_ms'].mean()

    bl_rejected = bl_total - bl_allowed
    sm_rejected = sm_total - sm_allowed

    throughput_improvement = ((sm_allowed - bl_allowed) / bl_allowed * 100) if bl_allowed > 0 else 0
    rejection_reduction = ((bl_rejected - sm_rejected) / bl_rejected * 100) if bl_rejected > 0 else 0
    cpu_delta = bl_avg_cpu - sm_avg_cpu
    overhead_delta = sm_avg_overhead - bl_avg_overhead

    col1, col2, col3, col4 = st.columns(4)

    with col1:
        delta_color = "normal" if throughput_improvement > 0 else "inverse"
        st.metric(
            label="Throughput Improvement",
            value=f"{throughput_improvement:+.1f}%",
            delta=f"{sm_allowed} vs {bl_allowed} allowed",
            delta_color=delta_color,
        )

    with col2:
        delta_color = "normal" if rejection_reduction > 0 else "inverse"
        st.metric(
            label="Rejection Reduction",
            value=f"{rejection_reduction:+.1f}%",
            delta=f"{sm_rejected} vs {bl_rejected} rejected",
            delta_color=delta_color,
        )

    with col3:
        delta_color = "normal" if cpu_delta > 0 else "inverse"
        st.metric(
            label="CPU Stabilization",
            value=f"{cpu_delta:+.1f}%",
            delta=f"Semantic avg: {sm_avg_cpu:.1f}%",
            delta_color=delta_color,
        )

    with col4:
        overhead_justified = overhead_delta < (bl_avg_latency - sm_avg_latency)
        st.metric(
            label="Overhead Cost",
            value=f"{overhead_delta:+.2f}ms",
            delta="✅ Justified" if overhead_justified else "⚠️ Review needed",
            delta_color="normal" if overhead_justified else "inverse",
        )

    # Detailed insight box
    st.markdown(f"""
    <div class="insight-box">
        <strong>📋 Experiment Summary:</strong><br>
        • Baseline processed <strong>{bl_total}</strong> requests ({bl_success_rate:.1f}% success) | Semantic processed <strong>{sm_total}</strong> requests ({sm_success_rate:.1f}% success)<br>
        • Average latency: Baseline <strong>{bl_avg_latency:.1f}ms</strong> → Semantic <strong>{sm_avg_latency:.1f}ms</strong><br>
        • Average limiter overhead: Baseline <strong>{bl_avg_overhead:.2f}ms</strong> → Semantic <strong>{sm_avg_overhead:.2f}ms</strong><br>
        • The semantic limiter {"<strong>reduces unfair rejections</strong>" if rejection_reduction > 0 else "has comparable rejection rates"} by recognizing cached data costs less to serve.
    </div>
    """, unsafe_allow_html=True)

    st.markdown("---")


# ──────────────────────────────────────────────
# Helper: Create comparative figure
# ──────────────────────────────────────────────
def create_figure(title, xaxis_title, yaxis_title, height=450):
    fig = go.Figure()
    fig.update_layout(
        title=dict(text=title, font=dict(size=18, color='#ccd6f6')),
        xaxis_title=xaxis_title,
        yaxis_title=yaxis_title,
        height=height,
        **LAYOUT_DEFAULTS,
    )
    return fig


def add_trace(fig, df, column, name, color, fill_color, smoothing_window, show):
    if not show or df.empty:
        return
    smoothed = df[column].rolling(window=smoothing_window, min_periods=1).mean()
    fig.add_trace(go.Scatter(
        x=df['request_number'],
        y=smoothed,
        mode='lines',
        name=name,
        line=dict(color=color, width=2.5),
        fill='tozeroy',
        fillcolor=fill_color,
        hovertemplate=f'{name}<br>Request: %{{x}}<br>Value: %{{y:.2f}}<extra></extra>',
    ))


def should_show(metric_name):
    return metric_focus == "All Metrics" or metric_focus == metric_name


# ──────────────────────────────────────────────
# Graph 1: Throughput (Requests/sec)
# ──────────────────────────────────────────────
if should_show("Throughput"):
    st.markdown("## 1️⃣ Throughput")

    fig = create_figure(
        "Requests Processed Over Time",
        "Request Number",
        "Cumulative Throughput (reqs/sec)"
    )

    # Compute throughput: cumulative allowed requests / elapsed time
    for df, name, color, fill, show_flag in [
        (baseline_df, "Baseline", COLORS['baseline'], COLORS['baseline_fill'], show_baseline and has_baseline),
        (semantic_df, "Semantic", COLORS['semantic'], COLORS['semantic_fill'], show_semantic and has_semantic),
    ]:
        if not show_flag or df.empty:
            continue
        allowed_df = df.copy()
        elapsed = (allowed_df['timestamp'] - allowed_df['timestamp'].iloc[0]).dt.total_seconds()
        elapsed = elapsed.replace(0, 0.001)
        cumulative_allowed = allowed_df['allowed'].cumsum()
        throughput = cumulative_allowed / elapsed
        throughput_smooth = throughput.rolling(window=smoothing, min_periods=1).mean()

        fig.add_trace(go.Scatter(
            x=allowed_df['request_number'],
            y=throughput_smooth,
            mode='lines',
            name=name,
            line=dict(color=color, width=2.5),
            fill='tozeroy',
            fillcolor=fill,
        ))

    st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# Graph 2: Success Rate
# ──────────────────────────────────────────────
if should_show("Success Rate"):
    st.markdown("## 2️⃣ Success Rate")

    fig = create_figure(
        "Cumulative Success Rate (% Accepted)",
        "Request Number",
        "Success Rate (%)"
    )

    for df, name, color, fill, show_flag in [
        (baseline_df, "Baseline", COLORS['baseline'], COLORS['baseline_fill'], show_baseline and has_baseline),
        (semantic_df, "Semantic", COLORS['semantic'], COLORS['semantic_fill'], show_semantic and has_semantic),
    ]:
        if not show_flag or df.empty:
            continue
        cumulative_success = df['allowed'].cumsum() / (df.index + 1) * 100
        smoothed = cumulative_success.rolling(window=smoothing, min_periods=1).mean()

        fig.add_trace(go.Scatter(
            x=df['request_number'],
            y=smoothed,
            mode='lines',
            name=name,
            line=dict(color=color, width=2.5),
            fill='tozeroy',
            fillcolor=fill,
        ))

    # Add 100% reference line
    fig.add_hline(y=100, line_dash="dot", line_color=COLORS['neutral'],
                  annotation_text="100% (ideal)", annotation_position="top right")

    st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# Graph 3: CPU Usage
# ──────────────────────────────────────────────
if should_show("CPU Usage"):
    st.markdown("## 3️⃣ CPU Usage")

    fig = create_figure(
        "CPU Usage Over Time",
        "Request Number",
        "CPU Usage (%)"
    )

    # Add danger zone (>80%)
    fig.add_hrect(
        y0=80, y1=100,
        fillcolor="rgba(255,82,82,0.12)",
        line_width=0,
        annotation_text="⚠️ Unsafe Zone (>80%)",
        annotation_position="top left",
        annotation_font=dict(color=COLORS['danger'], size=12),
    )
    fig.add_hline(y=80, line_dash="dash", line_color=COLORS['danger'], line_width=1.5)

    add_trace(fig, baseline_df, 'cpu_usage', 'Baseline', COLORS['baseline'],
              COLORS['baseline_fill'], smoothing, show_baseline and has_baseline)
    add_trace(fig, semantic_df, 'cpu_usage', 'Semantic', COLORS['semantic'],
              COLORS['semantic_fill'], smoothing, show_semantic and has_semantic)

    st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# Graph 4: Latency (Average + P95)
# ──────────────────────────────────────────────
if should_show("Latency"):
    st.markdown("## 4️⃣ Latency")

    col1, col2 = st.columns(2)

    # Average latency
    with col1:
        fig = create_figure("Average Latency", "Request Number", "Latency (ms)", height=380)
        add_trace(fig, baseline_df[baseline_df['allowed']], 'latency_ms', 'Baseline',
                  COLORS['baseline'], COLORS['baseline_fill'], smoothing, show_baseline and has_baseline)
        add_trace(fig, semantic_df[semantic_df['allowed']], 'latency_ms', 'Semantic',
                  COLORS['semantic'], COLORS['semantic_fill'], smoothing, show_semantic and has_semantic)
        st.plotly_chart(fig, use_container_width=True)

    # P95 latency (rolling window)
    with col2:
        fig = create_figure("P95 Latency", "Request Number", "P95 Latency (ms)", height=380)

        for df, name, color, show_flag in [
            (baseline_df[baseline_df['allowed']], "Baseline P95", COLORS['baseline'], show_baseline and has_baseline),
            (semantic_df[semantic_df['allowed']], "Semantic P95", COLORS['semantic'], show_semantic and has_semantic),
        ]:
            if not show_flag or df.empty:
                continue
            p95 = df['latency_ms'].rolling(window=max(smoothing * 3, 30), min_periods=1).quantile(0.95)

            fig.add_trace(go.Scatter(
                x=df['request_number'],
                y=p95,
                mode='lines',
                name=name,
                line=dict(color=color, width=2.5, dash='dot'),
            ))

        st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# Graph 5: Cache Efficiency
# ──────────────────────────────────────────────
if should_show("Cache Efficiency"):
    st.markdown("## 5️⃣ Cache Efficiency")

    fig = create_figure(
        "Cache Hit Ratio Over Time",
        "Request Number",
        "Cache Hit Ratio (0-1)"
    )

    add_trace(fig, baseline_df, 'cache_hit_ratio', 'Baseline',
              COLORS['baseline'], COLORS['baseline_fill'], smoothing, show_baseline and has_baseline)
    add_trace(fig, semantic_df, 'cache_hit_ratio', 'Semantic',
              COLORS['semantic'], COLORS['semantic_fill'], smoothing, show_semantic and has_semantic)

    fig.update_yaxes(range=[0, 1.05])
    st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# Graph 6: Middleware Overhead (CRITICAL)
# ──────────────────────────────────────────────
if should_show("Middleware Overhead"):
    st.markdown("## 6️⃣ Middleware Overhead Comparison")
    st.markdown("> *Does the semantic limiter's additional computation justify its performance gains?*")

    fig = create_figure(
        "Limiter Overhead per Request",
        "Request Number",
        "Overhead (ms)"
    )

    add_trace(fig, baseline_df, 'limiter_overhead_ms', 'Baseline (Static)',
              COLORS['baseline'], COLORS['baseline_fill'], smoothing, show_baseline and has_baseline)
    add_trace(fig, semantic_df, 'limiter_overhead_ms', 'Semantic (Cache-Aware)',
              COLORS['semantic'], COLORS['semantic_fill'], smoothing, show_semantic and has_semantic)

    # Add annotation with average values
    annotations = []
    if has_baseline and show_baseline:
        avg_bl = baseline_df['limiter_overhead_ms'].mean()
        annotations.append(f"Baseline avg: {avg_bl:.2f}ms")
    if has_semantic and show_semantic:
        avg_sm = semantic_df['limiter_overhead_ms'].mean()
        annotations.append(f"Semantic avg: {avg_sm:.2f}ms")

    if annotations:
        fig.add_annotation(
            text=" | ".join(annotations),
            xref="paper", yref="paper",
            x=0.5, y=1.08,
            showarrow=False,
            font=dict(size=13, color='#ccd6f6'),
        )

    st.plotly_chart(fig, use_container_width=True)

    # Verdict box
    if has_baseline and has_semantic:
        avg_bl_overhead = baseline_df['limiter_overhead_ms'].mean()
        avg_sm_overhead = semantic_df['limiter_overhead_ms'].mean()
        overhead_diff = avg_sm_overhead - avg_bl_overhead

        bl_avg_lat = baseline_df[baseline_df['allowed']]['latency_ms'].mean() if baseline_df['allowed'].any() else 0
        sm_avg_lat = semantic_df[semantic_df['allowed']]['latency_ms'].mean() if semantic_df['allowed'].any() else 0
        latency_savings = bl_avg_lat - sm_avg_lat

        if overhead_diff > 0 and latency_savings > overhead_diff:
            ratio = latency_savings / overhead_diff if overhead_diff > 0 else float('inf')
            st.success(f"""
            ✅ **Overhead is justified.** The semantic limiter adds **{overhead_diff:.2f}ms** of overhead,
            but saves **{latency_savings:.1f}ms** in average latency — a **{ratio:.1f}x** return on investment.
            """)
        elif overhead_diff <= 0:
            st.success(f"""
            ✅ **No additional overhead.** The semantic limiter is actually **{abs(overhead_diff):.2f}ms faster**
            than the static limiter.
            """)
        else:
            st.warning(f"""
            ⚠️ **Overhead exceeds savings.** The semantic limiter adds **{overhead_diff:.2f}ms** but only saves
            **{latency_savings:.1f}ms** in latency. Consider optimizing the cache residency check.
            """)


# ──────────────────────────────────────────────
# Raw Cost vs Effective Cost Distribution
# ──────────────────────────────────────────────
if should_show("All Metrics") and has_semantic:
    st.markdown("## 📉 Cost Reduction Analysis (Semantic Only)")

    fig = make_subplots(rows=1, cols=2,
                        subplot_titles=("Raw vs Effective Cost", "Cost Distribution"))

    if not semantic_df.empty:
        # Scatter: raw vs effective
        fig.add_trace(go.Scatter(
            x=semantic_df['request_number'],
            y=semantic_df['raw_cost'],
            mode='markers',
            name='Raw Cost',
            marker=dict(color=COLORS['baseline'], size=4, opacity=0.5),
        ), row=1, col=1)

        fig.add_trace(go.Scatter(
            x=semantic_df['request_number'],
            y=semantic_df['effective_cost'],
            mode='markers',
            name='Effective Cost',
            marker=dict(color=COLORS['semantic'], size=4, opacity=0.5),
        ), row=1, col=1)

        # Histogram
        fig.add_trace(go.Histogram(
            x=semantic_df['raw_cost'],
            name='Raw Cost Dist',
            marker_color=COLORS['baseline'],
            opacity=0.6,
            nbinsx=30,
        ), row=1, col=2)

        fig.add_trace(go.Histogram(
            x=semantic_df['effective_cost'],
            name='Effective Cost Dist',
            marker_color=COLORS['semantic'],
            opacity=0.6,
            nbinsx=30,
        ), row=1, col=2)

    fig.update_layout(
        height=400,
        **{k: v for k, v in LAYOUT_DEFAULTS.items() if k not in ['xaxis', 'yaxis']},
    )
    st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# DB Time Analysis
# ──────────────────────────────────────────────
if should_show("All Metrics"):
    st.markdown("## ⏱️ Database Execution Time")

    fig = create_figure(
        "Database Query Time per Request",
        "Request Number",
        "DB Time (ms)"
    )

    for df, name, color, fill, show_flag in [
        (baseline_df[baseline_df['allowed']], "Baseline", COLORS['baseline'], COLORS['baseline_fill'], show_baseline and has_baseline),
        (semantic_df[semantic_df['allowed']], "Semantic", COLORS['semantic'], COLORS['semantic_fill'], show_semantic and has_semantic),
    ]:
        if not show_flag or df.empty:
            continue
        smoothed = df['db_time_ms'].rolling(window=smoothing, min_periods=1).mean()
        fig.add_trace(go.Scatter(
            x=df['request_number'],
            y=smoothed,
            mode='lines',
            name=name,
            line=dict(color=color, width=2.5),
            fill='tozeroy',
            fillcolor=fill,
        ))

    st.plotly_chart(fig, use_container_width=True)


# ──────────────────────────────────────────────
# Footer
# ──────────────────────────────────────────────
st.markdown("---")
st.markdown("""
<div style="text-align: center; color: #8892b0; font-size: 0.85rem;">
    <strong>Semantic Rate Limiter Experiment</strong> | Research Dashboard v1.0<br>
    Data source: <code>logs/baseline.jsonl</code> & <code>logs/semantic.jsonl</code>
</div>
""", unsafe_allow_html=True)
