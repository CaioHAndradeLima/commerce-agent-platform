import { FormEvent, useMemo, useState } from "react";

type Msg = { role: "user" | "assistant"; text: string; citations?: string[] };
type Product = {
  sku: string;
  name: string;
  audience: "Women" | "Men";
  category: "Sweaters" | "Tailoring";
  price: number;
  color: string;
  image: string;
  badge?: string;
  prompt: string;
};

async function api(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return response.json();
}

const products: Product[] = [
  { sku: "SKU-HLANE-001", name: "Cashmere classic-fit crewneck sweater", audience: "Women", category: "Sweaters", price: 148, color: "Heather ash", image: "crew-womens-cashmere.jpg", badge: "TOP RATED", prompt: "Tell me about the women's cashmere crewneck sweater" },
  { sku: "SKU-HLANE-002", name: "Fair Isle Rollneck sweater in vintage wool", audience: "Women", category: "Sweaters", price: 168, color: "Ruby ivory", image: "crew-womens-fairisle.jpg", badge: "HERITAGE STYLE", prompt: "Show me the women's Fair Isle rollneck sweater" },
  { sku: "SKU-HLANE-003", name: "Margeaux blazer in four-season stretch", audience: "Women", category: "Tailoring", price: 248, color: "Navy", image: "crew-womens-blazer.jpg", badge: "BEST SELLER", prompt: "Tell me about the women's Margeaux blazer" },
  { sku: "SKU-HLANE-004", name: "Rollneck sweater in Irish Donegal wool", audience: "Men", category: "Sweaters", price: 228, color: "Blue sky Donegal", image: "crew-mens-rollneck.jpg", badge: "BEST SELLER", prompt: "Show me men's Rollneck sweaters" },
  { sku: "SKU-HLANE-005", name: "Rollneck sweater in heavyweight cashmere", audience: "Men", category: "Sweaters", price: 298, color: "Navy abyss", image: "crew-mens-cashmere.jpg", badge: "PREMIUM CASHMERE", prompt: "Tell me about men's cashmere sweaters" },
  { sku: "SKU-HLANE-006", name: "Cable-knit fisherman sweater in wool", audience: "Men", category: "Sweaters", price: 278, color: "Dark navy", image: "crew-mens-fisherman.jpg", badge: "COLD-WEATHER FAVORITE", prompt: "Show me men's cable-knit fisherman sweaters" },
];

const categories = ["All styles", "Women", "Men", "Sweaters", "Tailoring"] as const;

export function Shop({ persona, defaultStore }: { persona: "shopper" | "associate"; defaultStore?: string }) {
  const [customerId, setCustomerId] = useState("CUST-001");
  const [storeId, setStoreId] = useState(defaultStore ?? "STORE-001");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [category, setCategory] = useState<(typeof categories)[number]>("All styles");
  const [saved, setSaved] = useState<string[]>([]);
  const [meta, setMeta] = useState<{ workflow?: string; hitl?: boolean }>({});
  const [bagCount, setBagCount] = useState(0);
  const [checkout, setCheckout] = useState<{ checkout_id: string; fulfillment: string; bag: { subtotal: number } } | null>(null);

  const headers = useMemo(() => {
    const values: Record<string, string> = { "X-Role": persona };
    if (customerId) values["X-Customer-Id"] = customerId;
    if (storeId) values["X-Store-Id"] = storeId;
    return values;
  }, [persona, customerId, storeId]);

  const visibleProducts = products.filter((product) =>
    category === "All styles" || category === product.audience || category === product.category,
  );

  async function ensureSession() {
    if (sessionId) return sessionId;
    const session = await api("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ role: persona, customer_id: customerId || undefined, store_id: storeId || undefined }),
    });
    setSessionId(session.session_id);
    setMeta({ workflow: session.workflow_id });
    return session.session_id as string;
  }

  async function send(event?: FormEvent, suggested?: string) {
    event?.preventDefault();
    const text = (suggested ?? input).trim();
    if (!text || busy) return;
    setBusy(true);
    setInput("");
    setMessages((previous) => [...previous, { role: "user", text }]);
    try {
      const id = await ensureSession();
      const turn = await api(`/v1/sessions/${id}/messages`, { method: "POST", body: JSON.stringify({ text }) });
      setMessages((previous) => [
        ...previous,
        { role: "assistant", text: turn.message as string, citations: (turn.citations as string[]) ?? [] },
      ]);
      setMeta({ workflow: turn.workflow_id, hitl: turn.hitl_pending });
      if (turn.structured?.bag) setBagCount(turn.structured.bag.item_count as number);
      if (turn.structured?.checkout) setCheckout(turn.structured.checkout);
    } catch (error) {
      setMessages((previous) => [
        ...previous,
        { role: "assistant", text: error instanceof Error ? error.message : "I couldn't reach the style assistant. Please try again." },
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="hl-demo">
      <div className="demo-ribbon"><span>HARBOR LANE STYLE ASSISTANT</span><b>PRIVATE DEMO · SAMPLE PRODUCTS & INVENTORY</b><span>FREE STANDARD SHIPPING OVER $75</span></div>
      <header className="hl-header">
        <button className="mobile-menu" aria-label="Open menu">☰</button>
        <a className="hl-wordmark" href="/shop" aria-label="Harbor Lane demo home">HARBOR LANE</a>
        <nav className="hl-nav" aria-label="Main navigation">
          <a href="#new-arrivals">New Arrivals</a><a href="#collection">Women</a><a href="#collection">Men</a><a href="#collection">Kids</a><a href="#collection">Cashmere</a><a href="#collection">Sale</a>
        </nav>
        <div className="hl-actions"><button aria-label="Search">⌕</button><button aria-label="Account">♙</button><button aria-label="Shopping bag">Bag <span>{bagCount}</span></button></div>
      </header>

      <section className="hl-hero" id="new-arrivals">
        <div className="hero-copy">
          <p className="hero-kicker">THE HOLIDAY COLLECTION · 2026</p>
          <h1>Classics,<br /><em>with a twist.</em></h1>
          <p className="hero-description">Thoughtful layers for everywhere the season takes you.</p>
          <a href="#collection" className="hero-cta">Shop the collection <span>↗</span></a>
          <small className="hero-footnote">An independent commerce demo</small>
        </div>
        <div className="hero-image-credit">THE EVERYDAY, A LITTLE MORE SPECIAL</div>
      </section>

      <main className="hl-content" id="collection">
        <section className="catalog-column">
          <div className="collection-heading"><div><p className="section-eyebrow">THE GOOD-STUFF EDIT</p><h2>Pieces to <em>keep.</em></h2></div><a className="all-styles-link" href="#collection">Shop all styles ↗</a></div>
          <div className="catalog-toolbar">
            <div className="category-tabs" aria-label="Filter products">
              {categories.map((item) => <button key={item} className={category === item ? "selected" : ""} onClick={() => setCategory(item)}>{item}</button>)}
            </div>
            <button className="sort-button">☷ <span>Filter & sort</span></button>
          </div>
          <div className="product-grid">
            {visibleProducts.map((product) => (
              <article className="hl-product" key={product.sku}>
                <div className="hl-product-image">
                  <img src={`/images/${product.image}`} alt={product.name} loading="lazy" />
                  {product.badge && <span className="hl-badge">{product.badge}</span>}
                  <button className={`favorite-button ${saved.includes(product.sku) ? "is-saved" : ""}`} aria-label={saved.includes(product.sku) ? "Remove from favorites" : "Add to favorites"} onClick={() => setSaved((previous) => previous.includes(product.sku) ? previous.filter((sku) => sku !== product.sku) : [...previous, product.sku])}>{saved.includes(product.sku) ? "♥" : "♡"}</button>
                  <button className="ask-about-product" onClick={() => setInput(product.prompt)}>Ask the style assistant <span>↗</span></button>
                </div>
                <div className="hl-product-meta"><span>{product.audience.toUpperCase()} · {product.category.toUpperCase()}</span><span>★★★★★</span></div>
                <div className="hl-product-title"><h3>{product.name}</h3><strong>${product.price}</strong></div>
                <div className="product-color"><i></i>{product.color}</div>
              </article>
            ))}
          </div>
          <div className="demo-disclosure"><span>HARBOR LANE</span><p>This is an independent demo. Product descriptions, pricing and availability are sample catalog data and are not connected to any live retail system.</p></div>
        </section>

        <aside className="style-panel" aria-label="Harbor Lane style assistant">
          <div className="style-panel-header"><div className="style-avatar">H</div><div><strong>The Style Desk</strong><small><i></i> Your personal shopping assistant</small></div><button aria-label="Assistant menu">···</button></div>
          <div className="style-panel-body">
            <div className="assistant-greeting"><span className="greeting-spark">✳</span><p>A good outfit starts with a good question.</p><h2>What are you<br />looking for?</h2><small>Tell me the occasion, the fit or the feeling. I’ll help you find the right piece.</small></div>
            <p className="suggestion-heading">A FEW IDEAS TO GET STARTED</p>
            <button className="chat-suggestion" onClick={() => void send(undefined, "Show me women's cashmere sweaters")}>Find a soft cashmere layer <span>↗</span></button>
            <button className="chat-suggestion" onClick={() => void send(undefined, "Help me find a women's blazer")}>Help me find a great blazer <span>↗</span></button>
            <button className="chat-suggestion" onClick={() => void send(undefined, "Show me men's rollneck sweaters")}>Shop men’s classic sweaters <span>↗</span></button>
            {persona === "shopper" ? (
              <label className="demo-customer">Demo shopper
                <select value={customerId} onChange={(event) => { setCustomerId(event.target.value); setSessionId(null); setBagCount(0); setCheckout(null); }}>
                  <option value="CUST-001">Alex Rivera · Member</option><option value="CUST-003">Guest · Personalization off</option>
                </select>
              </label>
            ) : (
              <label className="demo-customer">Store ID<input value={storeId} onChange={(event) => setStoreId(event.target.value)} /></label>
            )}
            {messages.length > 0 && <div className="chat-transcript">
              {messages.map((message, index) => <div className={`chat-message ${message.role}`} key={`${message.role}-${index}`}><b>{message.role === "assistant" ? "H." : "YOU"}</b><p>{message.text}{message.citations?.length ? <small>Sources: {message.citations.join(", ")}</small> : null}</p></div>)}
              {busy && <div className="chat-thinking">Finding the right pieces…</div>}
              {meta.hitl && <div className="chat-hitl">An associate approval is needed for this request.</div>}
              {checkout && <div className="chat-hitl">Checkout {checkout.checkout_id} · {checkout.fulfillment} · subtotal ${checkout.bag.subtotal.toFixed(2)} — continue to payment (demo)</div>}
            </div>}
          </div>
          <form className="style-composer" onSubmit={send}>
            <textarea value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); } }} placeholder="Ask about fit, fabric or finding your style…" rows={2} />
            <div className="composer-bottom"><span>✳ Harbor Lane style assistant · demo</span><button type="submit" aria-label="Send message" disabled={busy || !input.trim()}>↑</button></div>
          </form>
          <p className="assistant-note">Your conversation is connected to the local demo catalog.</p>
        </aside>
      </main>
      <footer className="hl-footer"><span>HARBOR LANE · STYLE ASSISTANT DEMO</span><span>WELL-MADE CLASSICS.</span><span>AI SHOPPING ASSISTANT DEMO</span></footer>
    </div>
  );
}
