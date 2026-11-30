'use strict';
// Diagnostic ponctuel : comptages et noms de produits/catégories (aucun montant, aucun client).
const env = process.env;
async function hib(chemin) {
  const res = await fetch(`https://${env.HIBOUTIK_ACCOUNT}.hiboutik.com/api${chemin}`, { headers: { Authorization: 'Basic ' + Buffer.from(`${env.HIBOUTIK_LOGIN}:${env.HIBOUTIK_API_KEY}`).toString('base64'), Accept: 'application/json' } });
  return res.ok ? await res.json() : null;
}
(async () => {
  for (const store of [1, 2]) {
    const ventes = (await hib(`/closed_sales/${store}/2026/11/29/`)) || [];
    const nz = (v) => v !== null && v !== undefined && v !== '' && v !== 0 && v !== '0';
    const parPaiement = {};
    ventes.forEach((s) => { const k = s.payment; const o = parPaiement[k] || (parPaiement[k] = { n: 0, ship: 0, bill: 0, client: 0, emp: 0 }); o.n++; if (nz(s.shipping_address)) o.ship++; if (nz(s.billing_address)) o.bill++; if (Number(s.customer_id) > 0) o.client++; if (nz(s.takeaway)) o.emp++; });
    console.log(`store ${store} par paiement (n, shipping_address, billing_address, client, takeaway):`, JSON.stringify(parPaiement));
    console.log('types shipping_address:', [...new Set(ventes.map((s) => typeof s.shipping_address))].join(','), 'billing:', [...new Set(ventes.map((s) => typeof s.billing_address))].join(','));
    const mods = new Set(); const cats = {}; let multi = 0;
    for (const s of ventes.slice(0, 40)) {
      const d = await hib(`/sales/${s.sale_id}/`); const det = Array.isArray(d) ? d[0] : d; if (!det) continue;
      (det.line_items || []).forEach((l) => { cats[l.category_name] = (cats[l.category_name] || 0) + Number(l.quantity || 0); if (l.modifiers_conc) mods.add(String(l.modifiers_conc).slice(0, 80)); if (Array.isArray(l.modifiers) && l.modifiers.length && multi < 2) { multi++; console.log('modifiers[0] champs:', Object.keys(l.modifiers[0]).join(',')); } });
    }
    console.log('quantités par catégorie:', JSON.stringify(cats));
    console.log('exemples options:', [...mods].slice(0, 15).join(' || '));
  }
})().catch((e) => { console.log('ERREUR', e.message); process.exit(1); });
