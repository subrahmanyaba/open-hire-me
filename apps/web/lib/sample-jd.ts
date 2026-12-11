export const SAMPLE_JOBS = [
  {
    title: 'Senior Backend Engineer (Node.js / TypeScript)',
    client: 'Northwind Payments',
    location: 'Berlin, Germany',
    remote: 'HYBRID' as const,
    minYears: 5,
    rawDescription: `Northwind Payments is hiring a Senior Backend Engineer to scale our real-time payments platform.

What you'll do
- Design and own high-throughput services in Node.js and TypeScript (Fastify).
- Model data in PostgreSQL, tune queries and indexes, and run zero-downtime migrations.
- Build event-driven workflows with Redis / BullMQ and Kafka.
- Lead design reviews, mentor engineers, and raise the bar on observability (OpenTelemetry, Grafana).

Must have
- 5+ years of professional backend experience.
- Strong TypeScript and Node.js; production PostgreSQL experience.
- Distributed systems fundamentals: idempotency, retries, queues, consistency.
- Experience operating services on AWS or GCP with Docker and Kubernetes.

Nice to have
- Payments / fintech domain experience (PCI DSS, ledgers, reconciliation).
- Go or Rust.
- Experience with pgvector or search infrastructure.

Location: Berlin (hybrid, 2 days/week in office). Visa sponsorship available.`,
  },
  {
    title: 'Machine Learning Engineer, Ranking',
    client: 'Lumen Retail',
    location: 'Remote (EU time zones)',
    remote: 'REMOTE' as const,
    minYears: 3,
    rawDescription: `Lumen Retail is looking for an ML Engineer to own our search and recommendation ranking stack.

Responsibilities
- Train, evaluate and ship learning-to-rank models (LightGBM, PyTorch) to production.
- Build feature pipelines with Python, Spark and Airflow; maintain our feature store.
- Run online A/B experiments and define offline evaluation metrics (NDCG, recall@k).
- Work with embeddings and vector search for semantic retrieval.

Requirements
- 3+ years building production ML systems in Python.
- Solid grounding in ranking / recommender systems and experimentation.
- Experience with SQL and a cloud data warehouse (BigQuery or Snowflake).

Bonus
- LLM-based retrieval (RAG), pgvector / FAISS.
- Kubernetes, MLflow, model monitoring.

Fully remote within EU time zones.`,
  },
];
