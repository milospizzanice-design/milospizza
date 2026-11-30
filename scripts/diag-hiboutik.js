'use strict';
// Diagnostic ponctuel : affiche UNIQUEMENT des noms de champs et des comptages (aucun montant, aucun nom de client).
const env = process.env;
async function hib(chemin) {
  const res = await fetch(`https://${env.HIBOUTIK_ACCOUNT}.hiboutik.com/api${chemin}`, { headers: { Authorization: 'Basic ' + Buffer.from(`${env.HIBOUTIK_LOGIN}:${env.HIBOUTIK_API_KEY}`).toString('base64'), Accept: 'application/json' } });
  return { status: res.status, json: res.ok ? await res.json() : null };
}
const cles = (o) => (o && typeof o === 'object' ? Object.keys(o).join(',') : String(o));
const typeDe = (v) => (Array.isArray(v) ? 'array' + v.length : v === null ? 'null' : typeof v);
(async () => {
  for (const store of [1, 2]) {
    const v = await hib(`/closed_sales/${store}/2026/11/29/`);
    const ventes = Array.isArray(v.json) ? v.json : [];
    console.log(`store ${store} closed_sales status ${v.status} n=${ventes.length}`);
    if (!ventes.length) continue;
    console.log('closed_sales champs:', cles(ventes[0]));
    const comptes = {};
    for (const k of Object.keys(ventes[0])) {
      const vals = new Set(ventes.map((s) => s[k]));
      if (vals.size <= 6 && !/total|amount|price|date|id$|name|comment|email|phone|address|vat|ticket|uniq/i.test(k)) comptes[k] = [...vals].map((x) => `${x}:${ventes.filter((s) => s[k] === x).length}`).join('|');
    }
    console.log('closed_sales valeurs courtes:', JSON.stringify(comptes));
    console.log('ventes avec customer_id non nul:', ventes.filter((s) => Number(s.customer_id) > 0).length);
    const d = await hib(`/sales/${ventes[0].sale_id}/`);
    const det = Array.isArray(d.json) ? d.json[0] : d.json;
    console.log('sale detail status', d.status, 'champs:', cles(det));
    if (det) for (const k of Object.keys(det)) if (Array.isArray(det[k]) && det[k].length && typeof det[k][0] === 'object') console.log(`  sous-liste ${k} champs:`, cles(det[k][0]));
    const avecClient = ventes.find((s) => Number(s.customer_id) > 0);
    if (avecClient) {
      const c = await hib(`/customer/${avecClient.customer_id}/`);
      const cj = Array.isArray(c.json) ? c.json[0] : c.json;
      console.log('customer status', c.status, 'champs:', cles(cj));
      const a = await hib(`/customer/${avecClient.customer_id}/addresses/`);
      console.log('addresses status', a.status, 'type', typeDe(a.json), 'champs:', cles(Array.isArray(a.json) ? a.json[0] : a.json));
      const sc = await hib(`/sales/${avecClient.sale_id}/`);
      const scd = Array.isArray(sc.json) ? sc.json[0] : sc.json;
      if (scd) console.log('vente avec client — champs adresse non vides:', Object.keys(scd).filter((k) => /addr|livr|deliver|ship/i.test(k) && scd[k] && scd[k] !== '0').join(',') || 'aucun');
    }
    const p = await hib(`/products_sold/${store}/2026/11/29/`);
    const pl = Array.isArray(p.json) ? p.json : [];
    console.log('products_sold status', p.status, 'n', pl.length, 'champs:', cles(pl[0]));
  }
  const cat = await hib('/categories/');
  console.log('categories status', cat.status, 'n', Array.isArray(cat.json) ? cat.json.length : '-', 'champs:', cles(Array.isArray(cat.json) ? cat.json[0] : cat.json));
})().catch((e) => { console.log('ERREUR', e.message); process.exit(1); });
