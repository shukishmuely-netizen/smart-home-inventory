'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';

// City codes as used in the chains' Stores files (CBS locality codes).
const CITIES: Record<string, string> = {
  '70': 'אשדוד', '5000': 'תל אביב - יפו', '3000': 'ירושלים', '4000': 'חיפה', '9000': 'באר שבע',
  '7100': 'אשקלון', '7400': 'נתניה', '8300': 'ראשון לציון', '7900': 'פתח תקווה', '8400': 'רחובות',
  '6600': 'חולון', '6200': 'בת ים', '8600': 'רמת גן', '2660': 'יבנה', '2630': 'קריית גת',
};

type Cat = { item_code: string; item_name: string; manufacturer: string | null; quantity: string | null; unit: string | null; store_count: number };
type Price = { chain: string; store_id: string; item_code: string; price: number; promo_price: number | null; promo_text: string | null };
type Store = { chain: string; store_id: string; store_name: string | null; address: string | null };

const key = (n: string) => (n || '').replace(/\s+/g, ' ').trim().toLowerCase();
const fmt = (n: number) => n.toFixed(2).replace(/\.00$/, '');

export default function PriceCompare({ shoppingList, household, onClose }: { shoppingList: any[]; household: string; onClose: () => void }) {
  const [cityCode, setCityCode] = useState('70');
  const [stores, setStores] = useState<Store[]>([]);
  const [matches, setMatches] = useState<Record<string, string>>({});
  const [catalog, setCatalog] = useState<Record<string, Cat>>({});
  const [prices, setPrices] = useState<Price[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [picking, setPicking] = useState<string | null>(null);   // item key being matched
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Cat[]>([]);

  const items = useMemo(() => {
    const seen = new Set<string>(); const out: { k: string; name: string; qty: number }[] = [];
    for (const s of shoppingList || []) {
      const k = key(s.item_name); if (!k || seen.has(k)) continue; seen.add(k);
      out.push({ k, name: s.item_name, qty: Math.max(1, Number(s.quantity) || 1) });
    }
    return out;
  }, [shoppingList]);

  const load = useCallback(async () => {
    setLoading(true); setErr(null);
    const [st, mt] = await Promise.all([
      supabase.from('price_settings').select('city_code').eq('household_id', household).maybeSingle(),
      supabase.from('price_matches').select('item_key,item_code').eq('household_id', household),
    ]);
    if (st.error || mt.error) { setErr('טבלאות המחירים עדיין לא קיימות במסד. צריך להריץ את קובץ ההגדרה פעם אחת.'); setLoading(false); return; }
    const cc = st.data?.city_code || '70'; setCityCode(cc);
    const m: Record<string, string> = {}; (mt.data || []).forEach((r: any) => { m[r.item_key] = r.item_code; }); setMatches(m);
    const stRes = await supabase.from('price_stores').select('chain,store_id,store_name,address').eq('city_code', cc);
    setStores((stRes.data || []) as Store[]);
    const codes = Array.from(new Set(Object.values(m)));
    if (codes.length) {
      const [pr, ct] = await Promise.all([
        supabase.from('store_prices').select('chain,store_id,item_code,price,promo_price,promo_text').in('item_code', codes),
        supabase.from('price_catalog').select('*').in('item_code', codes),
      ]);
      setPrices((pr.data || []) as Price[]);
      const c: Record<string, Cat> = {}; (ct.data || []).forEach((r: any) => { c[r.item_code] = r; }); setCatalog(c);
    } else { setPrices([]); setCatalog({}); }
    setLoading(false);
  }, [household]);
  useEffect(() => { load(); }, [load]);

  const changeCity = async (code: string) => {
    setCityCode(code);
    await supabase.from('price_settings').upsert({ household_id: household, city_code: code, city_name: CITIES[code] }, { onConflict: 'household_id' });
    load();
  };

  // search the catalog for the item being matched
  useEffect(() => {
    if (!picking) return;
    const words = key(q).split(' ').filter(Boolean);
    if (!words.length) { setResults([]); return; }
    const t = window.setTimeout(async () => {
      let qb = supabase.from('price_catalog').select('*');
      words.forEach(w => { qb = qb.ilike('item_name', `%${w}%`); });
      const { data } = await qb.order('store_count', { ascending: false }).limit(150);
      const rows = (data || []) as Cat[];
      // whole-word hits first ("חלב" before "סחלב"), then widely sold, then short names
      const score = (n: string) => words.filter(w => new RegExp(`(^|[\\s.,'"/-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s.,'"/-]|\\d)`).test(n.toLowerCase())).length;
      rows.sort((a, b) => (score(b.item_name) - score(a.item_name)) || (b.store_count - a.store_count) || (a.item_name.length - b.item_name.length));
      setResults(rows.slice(0, 12));
    }, 250);
    return () => window.clearTimeout(t);
  }, [q, picking]);

  const pick = async (k: string, c: Cat) => {
    setPicking(null);
    await supabase.from('price_matches').upsert({ household_id: household, item_key: k, item_code: c.item_code }, { onConflict: 'household_id,item_key' });
    load();
  };
  const unmatch = async (k: string) => {
    await supabase.from('price_matches').delete().eq('household_id', household).eq('item_key', k);
    load();
  };

  const byStore = useMemo(() => {
    const idx = new Map<string, Price>(); prices.forEach(p => idx.set(`${p.chain}|${p.store_id}|${p.item_code}`, p));
    const matched = items.filter(i => matches[i.k]);
    const rows = stores.map(s => {
      let total = 0, have = 0, promos = 0; const missing: string[] = [];
      for (const i of matched) {
        const p = idx.get(`${s.chain}|${s.store_id}|${matches[i.k]}`);
        if (!p) { missing.push(i.name); continue; }
        total += p.price * i.qty; have++;
        if (p.promo_price !== null && p.promo_price < p.price) promos++;
      }
      return { s, total, have, promos, missing };
    }).filter(r => r.have > 0);
    const full = rows.filter(r => r.have === matched.length);
    const best = full.length ? Math.min(...full.map(r => r.total)) : null;
    rows.sort((a, b) => (b.have - a.have) || (a.total - b.total));
    // products every listed branch has a price for: the fair basis when a chain lacks an item
    const commonCodes = matched.map(i => ({ code: matches[i.k], qty: i.qty }))
      .filter(m => rows.filter(r => r.have * 2 > matched.length).every(r => idx.has(`${r.s.chain}|${r.s.store_id}|${m.code}`)));
    const withCommon = rows.map(r => ({ ...r, inBasis: r.have * 2 > matched.length,
      common: commonCodes.reduce((t, m) => t + (idx.get(`${r.s.chain}|${r.s.store_id}|${m.code}`)?.price || 0) * m.qty, 0) }));
    return { rows: withCommon, matched: matched.length, best, commonCount: commonCodes.length };
  }, [items, matches, prices, stores]);

  return (
    <div className="fixed inset-0 z-[2500] overflow-y-auto p-4" style={{ background: 'var(--c-bg, #fff)' }} role="dialog" aria-modal="true" aria-label="השוואת מחירים">
      <div className="mx-auto grid max-w-2xl gap-4">
        <div className="flex items-center gap-2">
          <h2 className="t-title flex-1">השוואת מחירים לקנייה</h2>
          <button className="btn btn-secondary" onClick={onClose}>סגור</button>
        </div>
        <div className="card grid gap-2">
          <label className="t-label" htmlFor="pc-city">עיר</label>
          <select id="pc-city" className="field" value={cityCode} onChange={e => changeCity(e.target.value)}>
            {Object.entries(CITIES).map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
          <span className="t-micro t-dim">הסכום לפי מחירי מדף, בלי מבצעים, כדי שההשוואה תהיה שווה בין הרשתות. מתעדכן פעמיים ביום. ברמי לוי, יוחננוף ואושר עד מוצר שהותאם עכשיו יופיע אחרי העדכון הבא. לפני נסיעה מיוחדת כדאי לוודא בסניף.</span>
        </div>
        {err && <div className="note note-danger">{err}</div>}
        {loading && !err && <div className="t-body">טוען…</div>}
        {!loading && !err && stores.length === 0 && (
          <div className="note note-warn">עדיין אין מחירים לעיר הזאת. המשימה היומית טוענת אותם בפעם הבאה שהיא רצה.</div>
        )}

        {!err && (
          <div className="card grid gap-3">
            <h3 className="t-label">הפריטים ברשימה ({items.length})</h3>
            {items.length === 0 && <span className="t-body">הרשימה ריקה.</span>}
            {items.map(i => {
              const c = matches[i.k] ? catalog[matches[i.k]] : null;
              const open = picking === i.k;
              return (
                <div key={i.k} className="grid gap-2" style={{ borderTop: '1px solid var(--c-border, #0001)', paddingTop: 8 }}>
                  <div className="flex items-center gap-2">
                    <span className="t-body flex-1">{i.name}{i.qty > 1 ? ` × ${i.qty}` : ''}</span>
                    {c
                      ? <button className="chip chip-btn" onClick={() => unmatch(i.k)} title="בטל התאמה">{c.item_name}{c.manufacturer ? ` · ${c.manufacturer}` : ''} ✕</button>
                      : <button className="btn btn-secondary" onClick={() => { setPicking(open ? null : i.k); setQ(i.name); }}>{open ? 'סגור' : 'התאם מוצר'}</button>}
                  </div>
                  {open && (
                    <div className="grid gap-2">
                      <input className="field" value={q} onChange={e => setQ(e.target.value)} placeholder="חפש מוצר בקטלוג" autoFocus />
                      {results.map(r => (
                        <button key={r.item_code} className="card card-tight card-interactive text-right" onClick={() => pick(i.k, r)}>
                          <span className="t-body">{r.item_name}</span>
                          <span className="t-micro t-dim"> {r.manufacturer || ''} {r.quantity ? `· ${r.quantity} ${r.unit || ''}` : ''}</span>
                        </button>
                      ))}
                      {q.trim() && results.length === 0 && <span className="t-micro t-dim">לא נמצא. נסה מילה אחרת.</span>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {!err && byStore.matched > 0 && (
          <div className="card grid gap-2">
            <h3 className="t-label">כמה זה עולה בכל סניף ({byStore.matched} פריטים מותאמים)</h3>
            {byStore.commonCount > 0 && byStore.commonCount < byStore.matched && (
              <span className="t-micro t-dim">לא בכל הסניפים יש את כל הפריטים. בסניפים שיש בהם יותר מחצי מהרשימה מופיע גם הסכום על {byStore.commonCount} הפריטים המשותפים להם.</span>
            )}
            {byStore.rows.length === 0 && <span className="t-body">אין עדיין מחירים לפריטים המותאמים בסניפי העיר.</span>}
            {byStore.rows.map(r => {
              const isBest = byStore.best !== null && r.have === byStore.matched && r.total === byStore.best;
              return (
                <div key={r.s.chain + r.s.store_id} className="flex items-center gap-2" style={{ borderTop: '1px solid var(--c-border, #0001)', paddingTop: 8, fontWeight: isBest ? 700 : 400 }}>
                  <div className="flex-1">
                    <div className="t-body">{r.s.chain} · {r.s.store_name}{isBest ? ' · הזול ביותר' : ''}</div>
                    <div className="t-micro t-dim">{r.s.address || ''}{r.promos > 0 ? ` · מבצעים על ${r.promos} פריטים (לא בסכום)` : ''}{r.have < byStore.matched ? ` · חסרים ${r.missing.length}: ${r.missing.slice(0, 3).join(', ')}` : ''}</div>
                  </div>
                  <div className="text-left">
                    <div className="t-title num">₪{fmt(r.total)}</div>
                    {r.inBasis && byStore.commonCount > 0 && byStore.commonCount < byStore.matched && <div className="t-micro t-dim num">משותפים ₪{fmt(r.common)}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {!err && byStore.matched === 0 && items.length > 0 && !loading && (
          <div className="note note-info">התאם לפחות פריט אחד כדי לראות מחירים. כל התאמה נשמרת ולא תישאל עליה שוב.</div>
        )}
      </div>
    </div>
  );
}
