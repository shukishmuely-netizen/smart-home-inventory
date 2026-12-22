#!/usr/bin/env python3
"""Daily price job: upserts a compact price index for the chosen city into Supabase.
Run: python3 prices/fetch_prices.py [--dry-run] [--api-only] [--codes=barcode,barcode]
Shufersal: the chain's own price-transparency files (full catalog).
Rami Levy / Yochananof / Osher Ad: Open Israeli Supermarkets API, only for products the
household matched (price_matches). Token: ~/.config/supermarket-prices/ois_env.
--codes implies --dry-run and replaces the household matches (for testing)."""
import gzip, html, json, os, re, sys, time, urllib.parse, urllib.request, xml.etree.ElementTree as ET

try:  # launchd jobs must be allowed to read iCloud-evicted files in ~/Documents
    import ctypes; ctypes.CDLL('libc.dylib').setiopolicy_np(3, 0, 2)
except Exception: pass
HERE = os.path.dirname(os.path.abspath(__file__))
HOUSEHOLD = '92e1a987-99b7-41ec-93fb-ae2ada2bcf72'
CODES = [c for a in sys.argv if a.startswith('--codes=') for c in a[8:].split(',') if c]
DRY = '--dry-run' in sys.argv or bool(CODES)
UA = {'User-Agent': 'Mozilla/5.0'}

def env():
    e = dict(os.environ)
    p = os.path.expanduser('~/.config/supermarket-prices/env')
    if not os.path.exists(p): p = os.path.join(HERE, '..', '.env.local')
    for p in (p, os.path.expanduser('~/.config/supermarket-prices/ois_env')):
        if not os.path.exists(p): continue
        for l in open(p, encoding='utf-8'):
            if '=' in l and not l.startswith('#'):
                k, v = l.strip().split('=', 1); e.setdefault(k, v)
    return e
ENV = env()
SB = ENV.get('NEXT_PUBLIC_SUPABASE_URL', '').rstrip('/')
KEY = ENV.get('SUPABASE_SERVICE_ROLE_KEY', '')

def sb(method, path, body=None, prefer=None):
    h = {'apikey': KEY, 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json'}
    if prefer: h['Prefer'] = prefer
    req = urllib.request.Request(SB + '/rest/v1/' + path, method=method, headers=h,
                                 data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=120) as r:
        t = r.read(); return json.loads(t) if t else None

def upsert(table, rows, conflict):
    for i in range(0, len(rows), 1000):
        sb('POST', f'{table}?on_conflict={conflict}', rows[i:i+1000], 'resolution=merge-duplicates,return=minimal')

def get(url, timeout=180):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout).read()

def parse_xml(raw):
    if raw[:2] == b'\x1f\x8b': raw = gzip.decompress(raw)
    return ET.fromstring(raw.decode('utf-8-sig').encode('utf-8'))

def num(x):
    try: return float(x)
    except Exception: return None

def items_of(root):
    for it in root.iter('Item'):
        d = {c.tag: (c.text or '').strip() for c in it}
        code = d.get('ItemCode', '')
        if not code or d.get('ItemType') == '0' or len(code) < 8 or not d.get('ItemName'): continue
        yield d

def promos_of(root):
    """per item code: (price, text) for regular-customer promos with a fixed price."""
    out = {}
    for p in root.iter('Promotion'):
        club = (p.findtext('ClubID') or '0')
        if not club.startswith('0'): continue
        text = (p.findtext('PromotionDescription') or '').strip()
        for pi in p.iter('PromotionItem'):
            code = (pi.findtext('ItemCode') or '').strip()
            price = num(pi.findtext('DiscountedPrice'))
            minq = num(pi.findtext('MinQty')) or 1
            if code and price and minq == 1:
                if code not in out or price < out[code][0]: out[code] = (price, text)
    return out

# ---------------- Shufersal ----------------
SH = 'https://prices.shufersal.co.il/FileObject/UpdateCategory'
def sh_link(cat, store=0):
    q = urllib.parse.urlencode(dict(catID=cat, storeId=store, sort='Time', sortdir='DESC'))
    h = get(f'{SH}?{q}', 60).decode('utf-8', 'ignore')
    l = [html.unescape(x) for x in re.findall(r'href="(https://pricesprodpublic[^"]+)"', h)]
    return l[0] if l else None

def shufersal(city_code):
    root = parse_xml(get(sh_link(5)))
    stores = [{c.tag: (c.text or '').strip() for c in s} for s in root.iter('Store') if (s.findtext('City') or '').strip() == city_code]
    stores = [s for s in stores if 'סיטונאות' not in s.get('StoreName', '')]
    for s in stores:
        sid = str(int(s['StoreID']))
        try:
            price = parse_xml(get(sh_link(2, sid)))
            pl = sh_link(4, sid)
            promo = promos_of(parse_xml(get(pl))) if pl else {}
        except Exception as e:
            print('  skip store', sid, e); continue
        yield {'chain': 'שופרסל', 'store_id': sid, 'store_name': s.get('StoreName'), 'address': s.get('Address')}, list(items_of(price)), promo

# ---------------- Open Israeli Supermarkets API ----------------
OIS = 'https://data.openisraelisupermarkets.co.il'
API_CHAINS = ('רמי לוי', 'יוחננוף', 'אושר עד')

def ois(path, params=None):
    url = OIS + path + ('?' + urllib.parse.urlencode(params) if params else '')
    req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + ENV['OIS_API_TOKEN'],
                                               'User-Agent': 'supermarket-basket/1.0'})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=120) as r: return json.load(r)
        except Exception:
            if attempt == 2: raise
            time.sleep(5)

def api_chains(city_code, city_name):
    if not ENV.get('OIS_API_TOKEN'):
        print('API chains skipped: no token'); return
    codes = CODES or sorted({r['item_code'] for r in
                             sb('GET', f'price_matches?household_id=eq.{HOUSEHOLD}&select=item_code')})
    names = {}
    for row in ois('/chains/')['chains']:
        c = row['chain']
        for short in API_CHAINS:
            if short in c['chainName']: names[c['id']] = short
    city = {city_name, city_code}
    stores = {}
    for value in city:
        for st in ois('/stores/', {'city': value})['stores']:
            if st['chainId'] in names and str(st['address']['city']).strip() in city:
                stores[st['id']] = {'chain': names[st['chainId']], 'store_id': str(st['storeNumber']),
                                    'store_name': st['storeName'], 'address': st['address'].get('storeAddress'),
                                    'city_code': city_code, 'city_name': city_name}
    for st in stores.values(): print(f"  API store {st['chain']} {st['store_id']} {st['store_name']}")
    if not stores:
        print('API chains: no stores in city'); return
    if not DRY: upsert('price_stores', list(stores.values()), 'chain,store_id')
    for code in codes:
        try:
            data = ois('/analytics/price-comparison/cross-chain/' + urllib.parse.quote(code), {'current_only': 'true'})
        except Exception as e:
            print('  API', code, 'FAILED (old prices kept):', repr(e)[:120]); continue
        rows = {}
        for ch in data.get('chainComparison', []):
            for r in ch['storePrices']:
                st = stores.get(r.get('storeId'))
                price = num(r.get('totalPrice'))
                if not st or not price or price <= 0: continue
                rows[(st['chain'], st['store_id'])] = {'chain': st['chain'], 'store_id': st['store_id'], 'item_code': code,
                                                       'price': price, 'unit_price': None, 'promo_price': None, 'promo_text': None}
        print('  API', code, {f'{k[0]} {k[1]}': v['price'] for k, v in rows.items()})
        if not DRY:
            for st in stores.values():
                sb('DELETE', f'store_prices?chain=eq.{urllib.parse.quote(st["chain"])}&store_id=eq.{st["store_id"]}&item_code=eq.{urllib.parse.quote(code)}', prefer='return=minimal')
            if rows: upsert('store_prices', list(rows.values()), 'chain,store_id,item_code')
    print('API chains done:', len(codes), 'matched products')

def main():
    s = sb('GET', f'price_settings?household_id=eq.{HOUSEHOLD}&select=city_code,city_name')
    city_code, city_name = (s[0]['city_code'], s[0]['city_name']) if s else ('70', 'אשדוד')
    print('city', city_name, city_code)
    try: api_chains(city_code, city_name)
    except Exception as e: print('API chains FAILED:', repr(e)[:200])
    if '--api-only' in sys.argv: return
    sources = [('שופרסל', lambda: shufersal(city_code))]
    catalog, counts = {}, {}
    for chain, gen in sources:
        try:
            n = 0
            for store, items, promo in gen():
                store.update(city_code=city_code, city_name=city_name)
                rows = []
                for it in items:
                    code = it['ItemCode']; p = num(it.get('ItemPrice'))
                    if p is None: continue
                    pp = promo.get(code)
                    rows.append({'chain': chain, 'store_id': store['store_id'], 'item_code': code, 'price': p,
                                 'unit_price': num(it.get('UnitOfMeasurePrice')), 'promo_price': pp[0] if pp else None,
                                 'promo_text': pp[1] if pp else None})
                    counts[code] = counts.get(code, 0) + 1
                    catalog[code] = {'item_code': code, 'item_name': it['ItemName'], 'manufacturer': it.get('ManufactureName') or None,
                                     'quantity': it.get('Quantity') or None, 'unit': it.get('UnitQty') or None, 'is_weighted': it.get('bIsWeighted') == '1'}
                print(f'  {chain} store {store["store_id"]} {store["store_name"]}: {len(rows)} prices')
                n += 1
                if not DRY:
                    upsert('price_stores', [store], 'chain,store_id')
                    sb('DELETE', f'store_prices?chain=eq.{urllib.parse.quote(chain)}&store_id=eq.{store["store_id"]}', prefer='return=minimal')
                    upsert('store_prices', rows, 'chain,store_id,item_code')
            print(chain, 'stores done:', n)
        except Exception as e:
            print(chain, 'FAILED:', repr(e)[:200])
    for c in catalog.values(): c['store_count'] = counts.get(c['item_code'], 0)
    print('catalog', len(catalog))
    if not catalog: sys.exit(1)
    if not DRY: upsert('price_catalog', list(catalog.values()), 'item_code')

main()
