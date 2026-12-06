import { Link } from "react-router-dom";

export function Home() {
  return (
    <div className="hero">
      <h1>Omnichannel retail agent demo</h1>
      <p>Chat with a rules-backed agent API wired to mock catalog, IMS, OMS, search, recs, and policy RAG.</p>
      <div className="cards">
        <Link className="card" to="/shop">
          <h2>Shopper</h2>
          <p>Product discovery, orders, returns policy — demo customers CUST-001 / CUST-003.</p>
        </Link>
        <Link className="card" to="/associate">
          <h2>Associate</h2>
          <p>Store stock, alternates, BOPIS pickup, HITL holds and returns.</p>
        </Link>
      </div>
      <p className="hint">
        API health:{" "}
        <a href="/v1/healthz" target="_blank" rel="noreferrer">
          /v1/healthz
        </a>{" "}
        (proxied to agent-api)
      </p>
    </div>
  );
}