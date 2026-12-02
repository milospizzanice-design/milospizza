// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// Récap quotidien RH + business, envoyé par mail chaque nuit (tâche GitHub .github/workflows/recap-quotidien.yml).
// Marque blanche : rien de propre à un restaurant ici. Tout vient de la base (restaurants, salariés, pointages,
// réglages app_config), de la caisse Hiboutik et des ventes Deliveroo / Delicity relevées chaque nuit
// (table ventes_plateformes). Une commande Delicity ressaisie en caisse n'est comptée qu'une fois.
//
// DÉPÔT PUBLIC : les journaux des tâches GitHub sont lisibles par tous. Ce script n'écrit donc AUCUN chiffre, nom
// ou donnée dans la console : seulement des étapes et des messages d'erreur techniques. Les diagnostics (champs
// Hiboutik inattendus…) partent dans le mail.
//
// Secrets (GitHub › Settings › Secrets and variables › Actions) :
//   HIBOUTIK_ACCOUNT, HIBOUTIK_LOGIN, HIBOUTIK_API_KEY  (déjà présents)
//   SUPABASE_URL, SUPABASE_SERVICE_KEY                  (clé « service_role » : lecture même base fermée)
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS          (boîte d'envoi, ex. adresse restoglobal)
//   MAIL_FROM (facultatif, défaut SMTP_USER), MAIL_TO   (destinataires séparés par des virgules)
//
// Réglages facultatifs dans app_config, clé « recap_quotidien » (JSON) :
//   {"magasins":{"<restaurant_id>":<store_id Hiboutik>}, "plateformes":{"commissions":{"uber":0.30,"deliveroo":0.28}},
//    "coef_charges":1.45, "majoration_conges_payes":0.10, "duree_max_jour_h":10, "duree_max_semaine_h":48,
//    "ecart_doublon_eur":1}
//   « coef_charges » sert pour les salariés dont la fiche n'a pas son propre coefficient (colonne employees.coef_charges,
//   = (brut + charges patronales) ÷ brut, lu sur le bulletin). « majoration_conges_payes » ajoute le coût des congés
//   payés acquis pendant les heures travaillées (10 % par défaut, 0 pour ne pas en tenir compte).
//   Sans « magasins », les magasins Hiboutik sont rapprochés des restaurants par leur nom.
// Coûts des fiches : app_config « couts_fiches » ({restaurant_id: {code fiche: {cout, emb, incomplet}}}), publiés par
// l'admin à chaque ouverture de Recettes (même calcul que l'écran).
//
// Lancement : node scripts/recap-quotidien.js [--date AAAA-MM-JJ] [--dry-run fichier.html]
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const env = process.env;
const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const DRY = argVal('--dry-run');

// Logique commune (journées métier, appariement des pointages) : le MÊME fichier que l'admin et la tablette.
function chargerRG() {
  const ctx = { console: { log() {}, warn() {}, error() {} }, setTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'restoglobal-commun.js'), 'utf8'), ctx);
  return ctx.RG;
}
const RG = chargerRG();

// ── Accès aux données ────────────────────────────────────────────────────────────────────────────────────
async function sb(table, query) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?${query}`, {
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, Range: `${from}-${from + 999}` },
    });
    if (res.status === 404) return null; // table absente
    if (!res.ok) throw new Error(`Base ${table} : HTTP ${res.status}`);
    const lot = await res.json();
    out.push(...lot);
    if (lot.length < 1000) return out;
  }
}
async function config(cle) {
  const r = await sb('app_config', `select=value&key=eq.${encodeURIComponent(cle)}`);
  if (!r || !r.length) return null;
  const v = r[0].value;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (e) { return v; }
}
let appelsHiboutik = 0;
async function hib(chemin) {
  const tout = [];
  for (let p = 1; p <= 40; p++) {
    appelsHiboutik++;
    const sep = chemin.includes('?') ? '&' : '?';
    const res = await fetch(`https://${env.HIBOUTIK_ACCOUNT}.hiboutik.com/api${chemin}${sep}p=${p}`, {
      headers: { Authorization: 'Basic ' + Buffer.from(`${env.HIBOUTIK_LOGIN}:${env.HIBOUTIK_API_KEY}`).toString('base64'), Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Hiboutik ${chemin.split('/').slice(0, 2).join('/')} : HTTP ${res.status}`);
    const j = await res.json();
    if (!Array.isArray(j)) return j;
    tout.push(...j);
    if (j.length < 250) break;
  }
  return tout;
}

// ── Dates (heure de Paris : la tâche fixe TZ=Europe/Paris) ───────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
const cle = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const depuisCle = (k) => { const [y, m, j] = k.split('-').map(Number); return new Date(y, m - 1, j, 12); };
const plusJours = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const frDate = (k) => { const m = String(k || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : (k || '—'); };
const libDate = (d) => `${JOURS[d.getDay()]} ${d.getDate()}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;

// ── Mise en forme ────────────────────────────────────────────────────────────────────────────────────────
const eur = (x) => x == null || isNaN(x) ? '—' : x.toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + ' €';
const eur2 = (x) => x == null || isNaN(x) ? '—' : x.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const pct = (x) => x == null || !isFinite(x) ? '—' : (x * 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' %';
const evol = (a, b) => (b > 0 && a != null) ? (a - b) / b : null;
const evolHtml = (a, b) => {
  const e = evol(a, b);
  if (e == null) return '<span style="color:#888">n.c.</span>';
  const c = e >= 0 ? '#1a7f37' : '#c0392b';
  return `<b style="color:${c}">${e >= 0 ? '+' : ''}${pct(e)}</b>`;
};
const h2 = (min) => `${Math.floor(min / 60)} h ${pad(Math.round(min % 60))}`;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = (...vals) => { for (const v of vals) { const n = Number(v); if (v !== undefined && v !== null && v !== '' && isFinite(n)) return n; } return null; };
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ── Classements ──────────────────────────────────────────────────────────────────────────────────────────
const diagnostics = new Set();
const PLATEFORMES = ['Uber Eats', 'Deliveroo', 'Delicity'];
// Mode d'encaissement lisible à partir du libellé de la caisse (ESP, CB, SUMUP, UBER, DIV…).
function libPaiement(p) {
  const s = norm(p);
  if (!s) return 'Non précisé';
  if (/uber/.test(s)) return 'Uber Eats';
  if (/deliveroo/.test(s)) return 'Deliveroo';
  if (/delicity/.test(s)) return 'Delicity';
  if (/sum ?up/.test(s)) return 'SumUp';
  if (/^esp|espece|cash|liquide/.test(s)) return 'Espèces';
  if (/^cb\b|^cb$|carte|card|visa|tpe|bancaire/.test(s)) return 'CB';
  if (/^tr\b|^trd|ticket|titre|swile|edenred|resto|conecs|up dej/.test(s)) return 'Titres-restaurant';
  if (/^ch(q|e)|cheque/.test(s)) return 'Chèque';
  if (/^vir|virement/.test(s)) return 'Virement';
  return String(p);
}
// Famille de produit (pizzas, salades, desserts…) d'après la catégorie et le nom. null = option, pas un produit.
function famille(categorie, nom) {
  const c = norm(categorie), n = norm(nom), s = c + ' ' + n;
  if (/\boptions?\b|supplement|touche gourmande/.test(c)) return null;
  if (/\bsalades?\b|\bbowls?\b/.test(s)) return 'Salades';
  if (/dessert|douceur|sucre|tiramisu|nutella|\bglaces?\b|panna|fondant|cookie|chausson|crumble|brownie|mousse/.test(s)) return 'Desserts';
  if (/panuozzo/.test(s)) return 'Panuozzos';
  if (/pizza|calzone/.test(c)) return 'Pizzas';
  if (/camembert|commencer|entree|starter|antipast|burrata|bruschett|focacc/.test(s)) return 'Entrées';
  if (/boisson|\bsofts?\b|\bvins?\b|biere|cocktail|aperitif|digestif|\bcafes?\b|chaude|\beaux?\b|coca|ice tea|\bjus\b|spritz|limonade|\bthe\b|perrier|orangina|schweppes|san pellegrino|champagne|rose|rouge|blanc/.test(s)) return 'Boissons';
  if (/pizza/.test(s)) return 'Pizzas';
  return 'Autres';
}
const FAMILLES = ['Pizzas', 'Salades', 'Entrées', 'Panuozzos', 'Desserts', 'Boissons', 'Autres'];
const cleNom = (s) => norm(s).replace(/^((la|le|les|l|pizza|pizzas)\s+)+/, '').trim();
// Deux noms de produit désignent-ils la même chose ? (« Piccante 🌶️ » ↔ « PIZZA PICCANTE »)
function memeProduit(a, b) {
  const x = cleNom(a), y = cleNom(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const GENERIQUES = new Set(['pizza', 'pizzas', 'formule', 'menu', 'maison', 'classique', 'canette', 'bouteille']);
  const mots = (t) => t.split(' ').filter((m) => m.length >= 4 && !GENERIQUES.has(m));
  const my = new Set(mots(y));
  return mots(x).some((m) => my.has(m));
}

// ── Ventes Hiboutik ──────────────────────────────────────────────────────────────────────────────────────
function lireVente(s, restoId) {
  const total = num(s.total, s.sale_total, s.total_gross);
  if (total == null) diagnostics.add('Ventes Hiboutik : montant introuvable (champs : ' + Object.keys(s).slice(0, 25).join(', ') + ')');
  const ht = num(s.total_without_taxes, s.without_taxes_total, s.total_net);
  return {
    id: s.sale_id, restoId,
    total: total || 0,
    ht,
    paiement: String(s.payment || s.payment_type || ''),
    emporter: s.takeaway == null ? null : !(s.takeaway === 0 || s.takeaway === '0' || s.takeaway === false),
    heure: s.completed_at || s.created_at || null,
  };
}
async function ventesJour(storeId, d, restoId) {
  const brut = await hib(`/closed_sales/${storeId}/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}/`);
  return (Array.isArray(brut) ? brut : []).map((s) => lireVente(s, restoId));
}
const caJour = async (storeId, d) => (await ventesJour(storeId, d)).reduce((a, v) => a + v.total, 0);
const detailsVente = {};
async function detailVente(id) {
  if (id == null) return null;
  if (detailsVente[id] !== undefined) return detailsVente[id];
  let d = null;
  try { const r = await hib(`/sales/${id}/`); d = Array.isArray(r) ? r[0] : r; } catch (e) { diagnostics.add('Détail des ventes Hiboutik illisible (' + e.message + ')'); }
  return (detailsVente[id] = d || null);
}
// Répartition d'un ticket par mode d'encaissement (un ticket « DIV » est payé en plusieurs fois : on lit son détail).
async function encaissementsVente(v) {
  if (!/^div|multi|mixte/i.test(v.paiement)) return { [libPaiement(v.paiement)]: v.total };
  const d = await detailVente(v.id);
  const det = d && (d.payment_details || d.payments || d.sale_payments);
  if (!Array.isArray(det) || !det.length) { diagnostics.add('Paiements multiples sans détail lisible : comptés en « Paiement divisé »'); return { 'Paiement divisé': v.total }; }
  const out = {};
  det.forEach((p) => { const k = libPaiement(p.payment_type || p.type || p.payment); out[k] = (out[k] || 0) + (num(p.payment_amount, p.amount, p.total) || 0); });
  return out;
}
async function produitsVendus(storeId, d) {
  const brut = await hib(`/products_sold/${storeId}/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}/`);
  return (Array.isArray(brut) ? brut : []).map((l) => ({
    product_id: l.product_id,
    nom: l.product_model || l.product_name || '',
    quantite: num(l.quantity, l.qty, l.quantity_sold) || 0,
    ca: num(l.total, l.item_total_gross, l.total_gross, l.sold_total),
  }));
}
const lignesDetail = (d) => (d && (d.line_items || d.lines || d.products)) || [];

// ── Programme ────────────────────────────────────────────────────────────────────────────────────────────
async function main() {
  const manquants = ['HIBOUTIK_ACCOUNT', 'HIBOUTIK_LOGIN', 'HIBOUTIK_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY']
    .concat(DRY ? [] : ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'MAIL_TO']).filter((k) => !env[k]);
  if (manquants.length) throw new Error('Secrets manquants : ' + manquants.join(', '));

  const dateDemandee = argVal('--date') || env.DATE_RECAP || '';
  if (dateDemandee && !/^\d{4}-\d{2}-\d{2}$/.test(dateDemandee)) throw new Error('Date invalide (format AAAA-MM-JJ)');
  // Journée récapitulée = dernière journée métier TERMINÉE. Avant 7 h (lancement de nuit), la journée métier en cours est
  // encore la veille ; après 7 h (lancement à la main dans la journée), c'est la journée d'avant la journée en cours.
  const maintenant = new Date();
  const jourEnCours = depuisCle(RG.bizDateKey(maintenant));
  const J = dateDemandee ? depuisCle(dateDemandee) : (maintenant.getHours() < RG.HEURE_DEBUT_JOURNEE ? jourEnCours : plusJours(jourEnCours, -1));
  const kJ = cle(J);
  const J1 = plusJours(J, -364); // même jour de semaine, l'an dernier
  console.log('Récap : chargement des réglages et de la base');

  const reglages = (await config('recap_quotidien')) || {};
  const rp = reglages.plateformes || {};
  const commUber = num((rp.commissions || {}).uber, rp.commission) ?? 0.30;
  const commDeliveroo = num((rp.commissions || {}).deliveroo) ?? 0.28;
  const motifUber = new RegExp(rp.motif_uber || 'uber', 'i');
  const coefCharges = num(reglages.coef_charges) ?? 1;
  const majCP = num(reglages.majoration_conges_payes) ?? 0.10;
  const maxJourH = num(reglages.duree_max_jour_h) ?? 10;
  const maxSemaineH = num(reglages.duree_max_semaine_h) ?? 48;
  const ecartMax = num(reglages.ecart_doublon_eur) ?? 1; // écart de montant toléré entre une commande Delicity et sa ressaisie en caisse
  const enseigne = (await config('enseigne_nom')) || '';
  try { const m = await config(RG.MOTIFS_CLE); const l = m && (Array.isArray(m.liste) ? m.liste : (Array.isArray(m) ? m : null)); if (l && l.length) RG.MOTIFS = RG.normaliserMotifs(l); } catch (e) {}
  const motif = (code) => { try { return RG.nomMotif(code); } catch (e) { return code || 'absence'; } };

  const restos = ((await sb('restaurants', 'select=id,nom,label,actif,ordre&order=ordre')) || []).filter((r) => r.actif !== false);
  const nomResto = (id) => { const r = restos.find((x) => x.id === id); return r ? (r.nom || r.label || r.id) : (id || '—'); };

  let magasins = reglages.magasins || null;
  if (!magasins) {
    magasins = {};
    try {
      const stores = await hib('/stores/');
      (Array.isArray(stores) ? stores : []).forEach((st) => {
        const n = norm(st.store_name || st.name);
        const r = restos.find((x) => n && norm(x.nom || x.label) && n.includes(norm(x.nom || x.label)));
        if (r && magasins[r.id] == null) magasins[r.id] = st.store_id;
      });
    } catch (e) { diagnostics.add('Liste des magasins Hiboutik illisible : réglez « magasins » dans app_config › recap_quotidien'); }
    if (!Object.keys(magasins).length) diagnostics.add('Aucun magasin Hiboutik rapproché d\'un restaurant : réglez « magasins » dans app_config › recap_quotidien');
  }

  // Catalogues : catégories des produits de caisse, carte (pour classer les articles Delicity), fiches et leurs coûts.
  console.log('Récap : catalogues');
  const catProduit = {}, nomProduit = {};
  try {
    const cats = {}; ((await hib('/categories/')) || []).forEach((c) => { cats[c.category_id] = c.category_name; });
    ((await hib('/products/')) || []).forEach((p) => { catProduit[p.product_id] = cats[p.product_category] || ''; nomProduit[p.product_id] = p.product_model || p.product_name || ''; });
  } catch (e) { diagnostics.add('Catalogue Hiboutik illisible : familles de produits estimées d\'après les noms'); }
  const carte = {};
  try {
    const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'menudata.json'), 'utf8'));
    const nomCat = {}; (m.cats || []).forEach((c) => { nomCat[c.id] = (c.name && c.name.fr) || c.id; });
    (m.items || []).forEach((i) => { const n = cleNom(i.name && i.name.fr); if (n && !carte[n]) carte[n] = nomCat[i.cat] || ''; });
  } catch (e) {}
  const categorieCarte = (nom) => { const k = cleNom(nom); if (carte[k] != null) return carte[k]; const t = Object.keys(carte).find((x) => memeProduit(x, k)); return t ? carte[t] : ''; };
  const couts = (await config('couts_fiches')) || null;
  const mapping = (await sb('hiboutik_mapping', 'select=hiboutik_product_id,produit_vendu_code,confirmed,ignore')) || [];
  const fichePourProduit = {};
  mapping.forEach((m) => { if (m.confirmed && !m.ignore && m.produit_vendu_code) fichePourProduit[m.hiboutik_product_id] = m.produit_vendu_code; });
  let fichesParNom = {};
  const categorieFiche = {};
  try { ((await sb('produits_vendus', 'select=code,nom,categorie&actif=eq.true')) || []).forEach((p) => { categorieFiche[p.code] = p.categorie || ''; const k = cleNom(p.nom); if (k && !fichesParNom[k]) fichesParNom[k] = p.code; }); } catch (e) {}
  // Correspondances plateformes → fiches, app_config « correspondances_plateformes » (JSON) :
  //   {"produits":{"<nom sur la plateforme>":"<code fiche>"}, "options":{"<nom d'option>":"<code fiche>" | null},
  //    "formules":["<nom de formule sur la plateforme>"], "moitie_moitie":["<code fiche>"]}
  // « produits » passe avant le rapprochement par ressemblance des noms. « options » : une option à null est gratuite
  // et sans matière (ex. « Pizza coupée »). « formules » : le coût vient des choix (pizza, boisson) relevés en options.
  // « moitie_moitie » : pizza moitié-moitié, coût = moyenne des deux pizzas notées en commentaire du ticket, sinon
  // moyenne des fiches de pizza.
  const corr = (await config('correspondances_plateformes')) || {};
  const indexer = (o) => { const out = {}; Object.entries(o || {}).forEach(([k, v]) => { const c = cleNom(k); if (c) out[c] = v; }); return out; };
  const aliasProduits = indexer(corr.produits), aliasOptions = indexer(corr.options);
  const formules = new Set((corr.formules || []).map(cleNom));
  const moitieMoitie = new Set(corr.moitie_moitie || []);
  const ficheParNom = (nom) => {
    const k = cleNom(nom);
    if (aliasProduits[k]) return aliasProduits[k];
    if (fichesParNom[k]) return fichesParNom[k];
    const t = Object.keys(fichesParNom).find((x) => memeProduit(x, k)); return t ? fichesParNom[t] : null;
  };
  // Option : correspondance déclarée, sinon nom identique à une fiche ; ressemblance seulement pour les choix d'une formule.
  const ficheOption = (nom, choixFormule) => {
    const k = cleNom(nom);
    if (k in aliasOptions) return aliasOptions[k] || false; // false = option gratuite sans matière
    if (fichesParNom[k]) return fichesParNom[k];
    return choixFormule ? ficheParNom(nom) : null;
  };
  const optionsSansFiche = new Set();
  const coutBrutFiche = (restoId, code) => {
    if (!code || !couts) return null;
    const c = (couts[restoId] || {})[code] || Object.values(couts).map((x) => x && typeof x === 'object' ? x[code] : null).find(Boolean);
    return c && num(c.cout) != null ? num(c.cout) : null;
  };
  const coutMoyenPizzas = (restoId) => {
    const l = Object.keys(categorieFiche).filter((c) => /pizza/i.test(categorieFiche[c]) && !moitieMoitie.has(c)).map((c) => coutBrutFiche(restoId, c)).filter((x) => x != null);
    return l.length ? l.reduce((a, b) => a + b, 0) / l.length : null;
  };
  const coutFiche = (restoId, code) => (moitieMoitie.has(code) && coutBrutFiche(restoId, code) == null ? coutMoyenPizzas(restoId) : coutBrutFiche(restoId, code));

  // ── Données de la journée ───────────────────────────────────────────────────────────────────────────────
  console.log('Récap : ventes Hiboutik et plateformes');
  const plat = (await sb('ventes_plateformes', `select=*&jour=eq.${kJ}`)) || [];
  const ventes = {}; // restoId → tickets Hiboutik
  for (const [restoId, storeId] of Object.entries(magasins)) ventes[restoId] = await ventesJour(storeId, J, restoId);
  const ids = [...new Set(Object.keys(magasins).concat(plat.map((p) => p.restaurant_id)))]
    .sort((a, b) => restos.findIndex((r) => r.id === a) - restos.findIndex((r) => r.id === b));

  // Doublons : une commande Delicity ressaisie dans la caisse (pour l'envoyer en cuisine, souvent dans l'AUTRE restaurant)
  // ne doit compter qu'une fois. On cherche, dans les tickets Hiboutik des deux restaurants, un ticket de même montant
  // (total payé ou total des articles, à ecartMax près) dont les articles correspondent. Trouvé : la vente compte dans
  // le restaurant du ticket (celui qui a préparé), en encaissement Delicity, et la ligne Delicity n'est pas ajoutée.
  console.log('Récap : contrôle des doublons Delicity / caisse');
  const tousTickets = Object.values(ventes).flat();
  const pris = new Set();
  const transferts = []; // {cmd, vente, statut: 'confirme'|'possible'}
  for (const cmd of plat.filter((p) => p.plateforme === 'delicity')) {
    const lignes = Array.isArray(cmd.lignes) ? cmd.lignes : [];
    const totArticles = lignes.reduce((a, l) => a + (num(l.ca) || 0) + (l.options || []).reduce((b, o) => b + (num(o.prix) || 0), 0) * (num(l.qte) || 1), 0);
    const cands = tousTickets.filter((v) => !pris.has(v) && v.total > 0 && !motifUber.test(v.paiement)
      && (Math.abs(v.total - (num(cmd.ca_ttc) || 0)) <= ecartMax || Math.abs(v.total - totArticles) <= ecartMax))
      .sort((a, b) => (a.restoId === cmd.restaurant_id) - (b.restoId === cmd.restaurant_id)); // l'autre restaurant d'abord
    let trouve = null, possible = null;
    for (const v of cands.slice(0, 6)) {
      const det = lignesDetail(await detailVente(v.id));
      if (!det.length || !lignes.length) { possible = possible || v; continue; }
      const ok = lignes.filter((l) => det.some((d) => memeProduit(l.nom, d.product_model || d.product_name || d.name))).length;
      if (ok / lignes.length >= 0.5) { trouve = v; break; }
    }
    if (trouve) { pris.add(trouve); transferts.push({ cmd, vente: trouve, statut: 'confirme' }); }
    else if (possible) transferts.push({ cmd, vente: possible, statut: 'possible' });
  }
  const venteDelicity = new Map(transferts.filter((t) => t.statut === 'confirme').map((t) => [t.vente, t.cmd]));
  const cmdRessaisie = new Set(transferts.filter((t) => t.statut === 'confirme').map((t) => t.cmd));

  // ── Synthèse par restaurant ─────────────────────────────────────────────────────────────────────────────
  const R = {};
  const nouveau = (id) => ({
    id, nom: nomResto(id), ca: 0, ht: 0, commandes: 0, enc: {}, plat: {}, familles: {},
    emporter: 0, surPlace: 0, canalConnu: false, caisse: 0, caisseN1: 0, mois: 0, moisN1: 0,
    matiere: { cout: 0, caCouvert: 0, caProduits: 0, qteCouverte: 0, qteTotale: 0, caManquant: false, dispo: !!couts }, masse: 0, salaries: [], autres: {},
  });
  ids.forEach((id) => { R[id] = nouveau(id); });
  const ajEnc = (r, k, x) => { r.enc[k] = (r.enc[k] || 0) + x; };
  const ajPlat = (r, k, ca, frais, cmd) => { const p = r.plat[k] || (r.plat[k] = { ca: 0, frais: 0, commandes: 0 }); p.ca += ca; p.frais += frais; p.commandes += cmd; };
  const ajFam = (r, cat, nom, q) => {
    let f = famille(cat, nom);
    if (f === 'Autres') f = famille(categorieCarte(nom), nom); // ex. « Recommandations du Chef » : on regarde la carte
    if (f) r.familles[f] = (r.familles[f] || 0) + q;
    if (f === 'Autres') { const n = String(nom || '?').trim(); r.autres[n] = (r.autres[n] || 0) + q; }
  };
  // coutTotal (facultatif) remplace q × coût de la fiche (pizzas moitié-moitié lues sur les tickets).
  const ajMatiere = (r, code, q, ca, coutTotal) => {
    const c = coutFiche(r.id, code), m = r.matiere;
    m.qteTotale += q; if (ca != null) m.caProduits += ca; else m.caManquant = true;
    if (coutTotal != null) { m.cout += coutTotal; m.qteCouverte += q; if (ca != null) m.caCouvert += ca; }
    else if (c != null) { m.cout += q * c; m.qteCouverte += q; if (ca != null) m.caCouvert += ca; }
  };
  // Formule de plateforme : son coût vient des choix relevés en options, elle compte donc comme couverte.
  const ajFormule = (r, q, ca) => { const m = r.matiere; m.qteTotale += q; m.qteCouverte += q; if (ca != null) { m.caProduits += ca; m.caCouvert += ca; } else m.caManquant = true; };
  // Option (supplément ou choix de formule) : s'ajoute au coût matière du produit, sans compter comme une vente à part.
  const ajOption = (r, nom, q, choixFormule) => {
    const code = ficheOption(nom, choixFormule);
    if (code === false || !(q > 0)) return;
    const c = code ? coutFiche(r.id, code) : null;
    if (c != null) r.matiere.cout += q * c; else optionsSansFiche.add(String(nom).trim());
  };
  // Pizzas moitié-moitié vendues en caisse : les deux pizzas sont notées en commentaire de la ligne du ticket.
  const coutMoitieMoitieCaisse = async (restoId, productIds, q) => {
    const couts = [];
    for (const v of ventes[restoId] || []) {
      if (couts.length >= q) break;
      for (const l of lignesDetail(await detailVente(v.id))) {
        if (!productIds.has(String(l.product_id))) continue;
        const txt = String(l.product_comments || l.comments || l.comment || l.line_item_comments || '').trim();
        const parts = txt.split(/\s*(?:\/|\+|,|;|&|\bet\b|\s-\s)\s*/i).filter(Boolean).slice(0, 2);
        const cs = parts.map((p) => coutFiche(restoId, ficheParNom(p))).filter((x) => x != null);
        couts.push(cs.length === 2 ? (cs[0] + cs[1]) / 2 : null);
      }
    }
    const moy = coutMoyenPizzas(restoId);
    if (moy == null && !couts.some((x) => x != null)) return null;
    let total = 0;
    for (let i = 0; i < q; i++) total += couts[i] != null ? couts[i] : (moy || 0);
    if (couts.length < q || couts.some((x) => x == null)) diagnostics.add('Pizza moitié-moitié sans les deux pizzas lisibles en commentaire : coût moyen d\'une pizza utilisé');
    return total;
  };

  for (const id of ids) {
    const r = R[id];
    for (const v of ventes[id] || []) {
      r.ca += v.total; r.caisse += v.total;
      r.ht += v.ht != null ? v.ht : v.total / 1.1;
      if (v.total > 0) r.commandes++;
      if (v.emporter != null) { r.canalConnu = true; if (v.emporter) r.emporter += v.total; else r.surPlace += v.total; }
      const cmd = venteDelicity.get(v);
      if (cmd) { ajEnc(r, 'Delicity', v.total); ajPlat(r, 'Delicity', v.total, Math.max(0, (num(cmd.ca_ttc) || 0) - (num(cmd.net) || 0)), 1); continue; }
      const enc = await encaissementsVente(v);
      Object.entries(enc).forEach(([k, x]) => ajEnc(r, k, x));
      if (enc['Uber Eats']) ajPlat(r, 'Uber Eats', enc['Uber Eats'], enc['Uber Eats'] * commUber, 1);
    }
    // Produits de la caisse (familles + coût matière)
    if (magasins[id] != null) {
      for (const l of await produitsVendus(magasins[id], J)) {
        ajFam(r, catProduit[l.product_id] || '', l.nom || nomProduit[l.product_id] || (Number(l.product_id) === 0 ? 'Saisie libre en caisse (sans produit)' : 'produit ' + l.product_id), l.quantite);
        const code = fichePourProduit[l.product_id];
        const mm = moitieMoitie.has(code) ? await coutMoitieMoitieCaisse(id, new Set([String(l.product_id)]), l.quantite) : null;
        ajMatiere(r, code, l.quantite, l.ca, mm);
      }
    }
    // Plateformes hors caisse
    for (const p of plat.filter((x) => x.restaurant_id === id)) {
      const lignes = Array.isArray(p.lignes) ? p.lignes : [];
      const ca = num(p.ca_ttc) || 0;
      if (p.plateforme === 'deliveroo') {
        const net = num(p.net) ?? ca;
        ajPlat(r, 'Deliveroo', ca, ca - net * (1 - commDeliveroo), num(p.commandes) || 0); // remises financées + commission
        ajEnc(r, 'Deliveroo', ca);
        // Deliveroo donne les options à part (catégorie « Options ») : suppléments, et choix des formules (pizza, boisson).
        const avecFormule = lignes.some((l) => norm(l.categorie) !== 'options' && formules.has(cleNom(l.nom)));
        lignes.forEach((l) => {
          const q = num(l.qte) || 0;
          ajFam(r, l.categorie, l.nom, q);
          if (norm(l.categorie) === 'options') ajOption(r, l.nom, q, avecFormule);
          else if (formules.has(cleNom(l.nom))) ajFormule(r, q, num(l.ca));
          else ajMatiere(r, ficheParNom(l.nom), q, num(l.ca));
        });
      } else if (p.plateforme === 'delicity') {
        if (cmdRessaisie.has(p)) continue; // déjà comptée via le ticket de caisse
        ajPlat(r, 'Delicity', ca, Math.max(0, ca - (num(p.net) ?? ca)), num(p.commandes) || 1);
        ajEnc(r, 'Delicity', ca);
        lignes.forEach((l) => {
          const q = num(l.qte) || 0, formule = formules.has(cleNom(l.nom));
          ajFam(r, categorieCarte(l.nom), l.nom, q);
          if (formule) ajFormule(r, q, num(l.ca)); else ajMatiere(r, ficheParNom(l.nom), q, num(l.ca));
          (Array.isArray(l.options) ? l.options : []).forEach((o) => ajOption(r, o && o.nom, q, formule)); // suppléments, payants ou non
        });
      } else {
        const k = p.plateforme.charAt(0).toUpperCase() + p.plateforme.slice(1);
        ajPlat(r, k, ca, Math.max(0, ca - (num(p.net) ?? ca)), num(p.commandes) || 0); ajEnc(r, k, ca);
      }
      r.ca += ca; r.ht += ca / 1.1; r.commandes += num(p.commandes) || (p.plateforme === 'delicity' ? 1 : 0);
    }
  }

  if (optionsSansFiche.size) diagnostics.add('Options des plateformes sans fiche (non comptées dans la matière) : ' + [...optionsSansFiche].sort().join(', ') + ' — à relier dans app_config › correspondances_plateformes');

  // Comparaisons : caisse Hiboutik du même jour l'an dernier, cumul du mois (caisse + plateformes enregistrées).
  console.log('Récap : cumuls du mois et N-1');
  const debutMois = new Date(J.getFullYear(), J.getMonth(), 1, 12);
  const platMois = (await sb('ventes_plateformes', `select=restaurant_id,plateforme,ref,ca_ttc,jour&jour=gte.${cle(debutMois)}&jour=lte.${kJ}`)) || [];
  for (const id of ids) {
    const r = R[id], st = magasins[id];
    if (st != null) {
      r.caisseN1 = await caJour(st, J1);
      for (let d = new Date(debutMois); cle(d) <= kJ; d = plusJours(d, 1)) {
        r.mois += cle(d) === kJ ? r.caisse : await caJour(st, d);
        const dN1 = new Date(d.getFullYear() - 1, d.getMonth(), d.getDate(), 12);
        if (dN1.getMonth() === d.getMonth()) r.moisN1 += await caJour(st, dN1);
      }
    }
    r.moisCaisse = r.mois;
    r.mois += platMois.filter((p) => p.restaurant_id === id && p.jour !== kJ).reduce((a, p) => a + (num(p.ca_ttc) || 0), 0)
      + (r.ca - r.caisse); // jour J : plateformes déjà dédoublonnées
  }

  // ── RH ──────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('Récap : pointages et absences');
  // coef_charges (coefficient propre à chaque salarié) est une colonne récente : si la base ne l'a pas encore, on relit sans.
  const champsEmp = 'id,prenom,nom,restaurant_id,actif,archive,date_fin,taux_horaire,heures_contrat';
  let emps;
  try { emps = (await sb('employees', `select=${champsEmp},coef_charges`)) || []; }
  catch (e) { emps = (await sb('employees', `select=${champsEmp}`)) || []; }
  const nomEmp = (id) => { const e = emps.find((x) => String(x.id) === String(id)); return e ? `${e.prenom || ''} ${e.nom || ''}`.trim() : `#${id}`; };
  const lundi = plusJours(J, -((J.getDay() + 6) % 7));
  const bornes = RG.bizPeriodeBornes(cle(lundi), kJ);
  const pts = (await sb('time_entries', `select=id,employee_id,restaurant_id,type,timestamp,manuel,motif,corrige_de_id&timestamp=gte.${bornes.debutISO}&timestamp=lt.${bornes.finISO}&order=timestamp`)) || [];
  const annul = await sb('pointage_annulations', 'select=entry_id');
  RG.ANNULES = {}; (annul || []).forEach((a) => { RG.ANNULES[String(a.entry_id)] = a; });
  const app = RG.appairerPointages(pts);
  const shiftsJ = app.shifts.filter((s) => s.jour === kJ);
  const parEmp = {};
  shiftsJ.forEach((s) => {
    const k = String(s.employee_id);
    const p = parEmp[k] || (parEmp[k] = { id: s.employee_id, resto: s.entree.restaurant_id || s.sortie.restaurant_id, mins: 0, debut: s.in, fin: s.out, manuel: false });
    p.mins += s.mins; if (s.in < p.debut) p.debut = s.in; if (s.out > p.fin) p.fin = s.out; p.manuel = p.manuel || s.manuel;
  });
  const semaine = {};
  app.shifts.forEach((s) => { semaine[s.employee_id] = (semaine[s.employee_id] || 0) + s.mins; });
  const oublis = app.sansSortie.concat(app.sansEntree).concat(app.enCours).filter((e) => RG.bizDateKey(e.timestamp) === kJ);

  // Masse salariale de la veille : heures pointées × taux horaire × (1 + congés payés) × coefficient de charges du
  // salarié (à défaut, celui des réglages).
  const masse = {}; let sansTaux = 0;
  Object.values(parEmp).forEach((p) => {
    const e = emps.find((x) => String(x.id) === String(p.id));
    const t = e && num(e.taux_horaire);
    if (t > 0) masse[p.resto] = (masse[p.resto] || 0) + (p.mins / 60) * t * (1 + majCP) * (num(e.coef_charges) > 0 ? num(e.coef_charges) : coefCharges); else sansTaux++;
  });

  const absences = (await sb('absences', `select=employee_id,type,date_debut,date_fin&date_debut=lte.${kJ}&date_fin=gte.${kJ}`)) || [];
  const absPlan = (await sb('absences_planning', `select=employee_id,code&date=eq.${kJ}`)) || [];
  const demAbs = (await sb('demandes_absence', 'select=employee_id,type,date_debut,date_fin,created_at&statut=eq.att&order=created_at')) || [];
  const demAco = (await sb('demandes_acompte', 'select=employee_id,montant,date_souhaitee,created_at&statut=eq.att&order=created_at')) || [];

  const alertes = [];
  Object.values(parEmp).forEach((p) => { if (p.mins > maxJourH * 60) alertes.push(`${nomEmp(p.id)} : ${h2(p.mins)} travaillées (plus de ${maxJourH} h)`); });
  Object.entries(semaine).forEach(([id, m]) => {
    const e = emps.find((x) => String(x.id) === String(id));
    if (m > maxSemaineH * 60) alertes.push(`${nomEmp(id)} : ${h2(m)} depuis lundi (plus de ${maxSemaineH} h)`);
    else if (e && num(e.heures_contrat) > 0 && m > num(e.heures_contrat) * 60) alertes.push(`${nomEmp(id)} : ${h2(m)} depuis lundi pour un contrat de ${num(e.heures_contrat)} h (heures sup.)`);
  });

  // Coût salarial par salarié, rangé par restaurant.
  const horsResto = {};
  Object.values(parEmp).forEach((p) => {
    const e = emps.find((x) => String(x.id) === String(p.id));
    const t = e && num(e.taux_horaire);
    const cout = t > 0 ? (p.mins / 60) * t * (1 + majCP) * (num(e.coef_charges) > 0 ? num(e.coef_charges) : coefCharges) : null;
    const ligne = { id: p.id, nom: nomEmp(p.id), debut: p.debut, fin: p.fin, mins: p.mins, cout, manuel: p.manuel };
    const r = R[p.resto];
    if (r) { r.salaries.push(ligne); if (cout) r.masse += cout; }
    else (horsResto[p.resto] = horsResto[p.resto] || []).push(ligne);
  });

  // ── Totaux ──────────────────────────────────────────────────────────────────────────────────────────────
  const liste = ids.map((id) => R[id]);
  const G = nouveau('__global'); G.nom = 'Les deux restaurants';
  liste.forEach((r) => {
    ['ca', 'ht', 'commandes', 'emporter', 'surPlace', 'caisse', 'caisseN1', 'mois', 'moisN1', 'masse'].forEach((k) => { G[k] += r[k] || 0; });
    G.canalConnu = G.canalConnu || r.canalConnu;
    Object.entries(r.enc).forEach(([k, x]) => ajEnc(G, k, x));
    Object.entries(r.plat).forEach(([k, p]) => ajPlat(G, k, p.ca, p.frais, p.commandes));
    Object.entries(r.familles).forEach(([k, q]) => { G.familles[k] = (G.familles[k] || 0) + q; });
    ['cout', 'caCouvert', 'caProduits', 'qteCouverte', 'qteTotale'].forEach((k) => { G.matiere[k] += r.matiere[k]; });
    G.matiere.caManquant = G.matiere.caManquant || r.matiere.caManquant;
    Object.entries(r.autres).forEach(([k, q]) => { G.autres[k] = (G.autres[k] || 0) + q; });
    G.salaries.push(...r.salaries);
  });
  const fraisPlat = (r) => Object.values(r.plat).reduce((a, p) => a + p.frais, 0);
  const caPlat = (r) => Object.values(r.plat).reduce((a, p) => a + p.ca, 0);
  // Coût matière rapporté à tout le CA HT produits : on extrapole la part non couverte par une fiche.
  // Part des ventes couvertes par une fiche : en CA si toutes les lignes ont leur montant, sinon en quantités.
  const couverture = (r) => { const m = r.matiere; return !m.caManquant && m.caProduits > 0 ? m.caCouvert / m.caProduits : (m.qteTotale > 0 ? m.qteCouverte / m.qteTotale : null); };
  const matiereEstimee = (r) => { const c = couverture(r); return c > 0 ? r.matiere.cout / c : null; };

  // ── Mail ────────────────────────────────────────────────────────────────────────────────────────────────
  const COUL = { global: '#2b2d42', restos: ['#c0392b', '#1f6f8b', '#6a4c93', '#2a9d8f'] };
  const couleurResto = (id) => COUL.restos[Math.max(0, ids.indexOf(id)) % COUL.restos.length];
  const COUL_ENC = { 'Espèces': '#2a9d8f', 'CB': '#264653', 'SumUp': '#3a86ff', 'Titres-restaurant': '#e9c46a', 'Chèque': '#8d99ae', 'Virement': '#8d99ae', 'Uber Eats': '#06c167', 'Deliveroo': '#00ccbc', 'Delicity': '#ff6b35', 'Paiement divisé': '#adb5bd' };
  const coulEnc = (k) => COUL_ENC[k] || '#adb5bd';
  const ordreEnc = (a, b) => (PLATEFORMES.includes(a[0]) - PLATEFORMES.includes(b[0])) || (b[1] - a[1]);
  const F = 'font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif';
  const td = 'style="padding:7px 10px;border-bottom:1px solid #eceae6;text-align:right;white-space:nowrap"';
  const tdg = 'style="padding:7px 10px;border-bottom:1px solid #eceae6;text-align:left"';
  const thS = (c, al) => `style="padding:7px 10px;background:${c}14;color:${c};text-align:${al};font-weight:700;font-size:12px;text-transform:uppercase;letter-spacing:.3px;white-space:nowrap"`;
  const table = (c, entetes, lignes) => `<table style="border-collapse:collapse;width:100%;font-size:14px;margin:4px 0 12px">`
    + `<tr>${entetes.map((h, i) => `<th ${thS(c, i ? 'right' : 'left')}>${h}</th>`).join('')}</tr>${lignes.join('')}</table>`;
  const titre = (c, t) => `<h3 style="margin:20px 0 6px;font-size:15px;color:${c};border-left:4px solid ${c};padding-left:8px">${t}</h3>`;
  const barre = (part, c) => `<div style="background:#eceae6;border-radius:4px;height:8px;width:100%;min-width:60px"><div style="background:${c};border-radius:4px;height:8px;width:${Math.max(0, Math.min(100, Math.round((part || 0) * 100)))}%"></div></div>`;
  const pastille = (c) => `<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${c};margin-right:6px;vertical-align:middle"></span>`;
  const ratioCoul = (x, ok, alerte) => x == null ? '#888' : (x <= ok ? '#1a7f37' : (x <= alerte ? '#b35c00' : '#c0392b'));

  const tuile = (c, lib, val, sous) => `<td style="width:33%;padding:5px"><div style="background:${c}10;border:1px solid ${c}33;border-radius:10px;padding:10px 12px">`
    + `<div style="font-size:11px;color:#666;text-transform:uppercase;letter-spacing:.3px">${lib}</div>`
    + `<div style="font-size:22px;font-weight:800;color:${c};margin-top:2px">${val}</div>`
    + `<div style="font-size:12px;color:#666;margin-top:2px">${sous || '&nbsp;'}</div></div></td>`;
  function tuiles(r, c) {
    const fp = fraisPlat(r), cp = caPlat(r), me = matiereEstimee(r);
    const pm = r.ht > 0 ? r.masse / r.ht : null, pmat = r.ht > 0 && me != null ? me / r.ht : null;
    const coutTotal = r.masse + fp + (me || 0);
    return `<table style="border-collapse:collapse;width:100%;margin:6px 0 4px"><tr>`
      + tuile(c, 'CA TTC du jour', eur(r.ca), `HT ≈ ${eur(r.ht)}`)
      + tuile(c, 'Commandes', String(r.commandes), `panier moyen ${eur2(r.commandes ? r.ca / r.commandes : null)}`)
      + tuile(c, 'Plateformes', pct(r.ca ? cp / r.ca : null), `${eur(cp)} · frais ${eur(fp)}`)
      + `</tr><tr>`
      + tuile(c, 'Masse salariale', `<span style="color:${ratioCoul(pm, 0.30, 0.38)}">${pct(pm)}</span>`, `${eur(r.masse)} · du CA HT`)
      + tuile(c, 'Coût matière', `<span style="color:${ratioCoul(pmat, 0.28, 0.33)}">${pct(pmat)}</span>`, me != null ? `≈ ${eur(me)} · du CA HT` : 'fiches non publiées')
      + tuile(c, 'Coût du jour', `<span style="color:${ratioCoul(r.ht ? coutTotal / r.ht : null, 0.65, 0.75)}">${pct(r.ht ? coutTotal / r.ht : null)}</span>`, `${eur(coutTotal)} · reste ${eur(r.ht - coutTotal)}`)
      + `</tr></table>`;
  }
  function blocEncaissements(r, c) {
    const lignes = Object.entries(r.enc).filter(([, x]) => Math.abs(x) >= 0.005).sort(ordreEnc).map(([k, x]) =>
      `<tr><td ${tdg}>${pastille(coulEnc(k))}${esc(k)}${PLATEFORMES.includes(k) ? ' <span style="color:#999;font-size:12px">plateforme</span>' : ''}</td><td ${td}><b>${eur2(x)}</b></td><td ${td}>${pct(r.ca ? x / r.ca : null)}</td><td style="padding:7px 10px;border-bottom:1px solid #eceae6;width:35%">${barre(r.ca ? x / r.ca : 0, coulEnc(k))}</td></tr>`);
    return lignes.length ? table(c, ['Encaissement', 'Montant', '% CA', ''], lignes.concat(`<tr><td ${tdg}><b>Total</b></td><td ${td}><b>${eur2(r.ca)}</b></td><td ${td}>100 %</td><td style="border-bottom:1px solid #eceae6"></td></tr>`)) : '<p style="color:#888">Aucune vente.</p>';
  }
  function blocPlateformes(r, c) {
    const l = Object.entries(r.plat).filter(([, p]) => p.ca || p.commandes).map(([k, p]) =>
      `<tr><td ${tdg}>${pastille(coulEnc(k))}${esc(k)}</td><td ${td}>${p.commandes}</td><td ${td}>${eur2(p.ca)}</td><td ${td}>${pct(r.ca ? p.ca / r.ca : null)}</td><td style="padding:7px 10px;border-bottom:1px solid #eceae6;text-align:right;color:#c0392b;white-space:nowrap">− ${eur2(p.frais)}</td><td ${td}><b>${eur2(p.ca - p.frais)}</b></td></tr>`);
    if (!l.length) return '<p style="color:#888;margin:0 0 8px">Aucune vente plateforme.</p>';
    const ca = caPlat(r), fr = fraisPlat(r);
    return table(c, ['Plateforme', 'Cdes', 'CA TTC', '% CA', 'Frais', 'Net'], l.concat(`<tr><td ${tdg}><b>Total</b></td><td ${td}></td><td ${td}><b>${eur2(ca)}</b></td><td ${td}><b>${pct(r.ca ? ca / r.ca : null)}</b></td><td style="padding:7px 10px;border-bottom:1px solid #eceae6;text-align:right;color:#c0392b"><b>− ${eur2(fr)}</b></td><td ${td}><b>${eur2(ca - fr)}</b></td></tr>`));
  }
  function blocProduits(r, c) {
    const f = FAMILLES.filter((k) => r.familles[k]);
    if (!f.length) return '<p style="color:#888;margin:0 0 8px">Aucun produit relevé.</p>';
    const au = Object.entries(r.autres).sort((x, y) => y[1] - x[1]);
    const noteAutres = au.length ? `<p style="margin:-6px 0 10px;font-size:12px;color:#777">Autres : ${au.slice(0, 12).map(([n, q]) => `${esc(n)} ×${Math.round(q)}`).join(', ')}${au.length > 12 ? '…' : ''}</p>` : '';
    return `<table style="border-collapse:collapse;width:100%;margin:4px 0 12px"><tr>${f.map((k) =>
      `<td style="padding:4px;text-align:center"><div style="background:${c}10;border-radius:8px;padding:8px 4px"><div style="font-size:20px;font-weight:800;color:${c}">${Math.round(r.familles[k])}</div><div style="font-size:12px;color:#555">${k}</div></div></td>`).join('')}</tr></table>` + noteAutres;
  }
  function blocCouts(r, c) {
    const me = matiereEstimee(r), fp = fraisPlat(r), tot = r.masse + fp + (me || 0);
    const l = (lib, x, note) => `<tr><td ${tdg}>${lib}${note ? ` <span style="color:#999;font-size:12px">${note}</span>` : ''}</td><td ${td}>${x == null ? '—' : eur(x)}</td><td ${td}>${r.ht && x != null ? pct(x / r.ht) : '—'}</td></tr>`;
    return table(c, ['Coût du jour', 'Montant', '% CA HT'], [
      l('Matière', me, couverture(r) != null ? `estimée, ${pct(couverture(r))} des ventes couvertes par une fiche` : (r.matiere.dispo ? '' : 'coûts des fiches non publiés')),
      l('Masse salariale', r.masse),
      l('Frais plateformes', fp),
      `<tr><td ${tdg}><b>Total</b></td><td ${td}><b>${eur(tot)}</b></td><td ${td}><b>${r.ht ? pct(tot / r.ht) : '—'}</b></td></tr>`,
      `<tr><td ${tdg}><b>Reste sur le CA HT</b></td><td ${td}><b style="color:${r.ht - tot >= 0 ? '#1a7f37' : '#c0392b'}">${eur(r.ht - tot)}</b></td><td ${td}>${r.ht ? pct((r.ht - tot) / r.ht) : '—'}</td></tr>`]);
  }
  function blocSalaries(r, c) {
    if (!r.salaries.length) return '<p style="color:#888;margin:0 0 8px">Aucun pointage.</p>';
    const l = r.salaries.sort((a, b) => a.debut.localeCompare(b.debut)).map((s) =>
      `<tr><td ${tdg}>${esc(s.nom)}${s.manuel ? ' <span style="color:#888;font-size:12px">(corrigé)</span>' : ''}</td><td ${td}>${RG.heureCourte(s.debut)}–${RG.heureCourte(s.fin)}</td><td ${td}>${h2(s.mins)}</td><td ${td}>${h2(semaine[s.id] || 0)}</td><td ${td}>${s.cout != null ? eur(s.cout) : '<span style="color:#b35c00">taux ?</span>'}</td><td ${td}>${s.cout != null && r.ht ? pct(s.cout / r.ht) : '—'}</td></tr>`);
    const mins = r.salaries.reduce((a, s) => a + s.mins, 0);
    return table(c, ['Salarié', 'Horaires', 'Heures', 'Semaine', 'Coût', '% CA HT'], l.concat(`<tr><td ${tdg}><b>Total</b></td><td ${td}></td><td ${td}><b>${h2(mins)}</b></td><td ${td}></td><td ${td}><b>${eur(r.masse)}</b></td><td ${td}><b>${r.ht ? pct(r.masse / r.ht) : '—'}</b></td></tr>`));
  }
  const ligneEvol = (r) => `<p style="margin:2px 0 0;font-size:13px;color:#555">Caisse ${evolHtml(r.caisse, r.caisseN1)} vs ${libDate(J1)} (${eur(r.caisseN1)}) · cumul du mois <b>${eur(r.mois)}</b> (caisse ${evolHtml(r.moisCaisse != null ? r.moisCaisse : r.mois, r.moisN1)} vs N-1)</p>`;

  const totCaisse = liste.reduce((a, r) => a + (r.moisCaisse || 0), 0); G.moisCaisse = totCaisse;
  let html = `<div style="${F};color:#222;max-width:780px;margin:0 auto;background:#ffffff">`;
  // En-tête
  html += `<div style="background:${COUL.global};color:#fff;border-radius:12px;padding:16px 18px;margin-bottom:10px">`
    + `<div style="font-size:13px;opacity:.8">${esc(enseigne)}${enseigne ? ' · ' : ''}récap du ${libDate(J)}</div>`
    + `<div style="font-size:30px;font-weight:800;margin-top:4px">${eur(G.ca)} <span style="font-size:14px;font-weight:400;opacity:.85">TTC · ${G.commandes} commandes</span></div>`
    + `<div style="font-size:13px;margin-top:6px">${liste.map((r) => `${pastille(couleurResto(r.id))}${esc(r.nom)} <b>${eur(r.ca)}</b>`).join(' &nbsp; ')}</div></div>`;

  // 1. Les deux restaurants réunis
  const cg = COUL.global;
  html += `<h2 style="margin:18px 0 2px;font-size:19px;color:${cg}">Les deux restaurants</h2>` + ligneEvol(G);
  html += tuiles(G, cg);
  html += titre(cg, 'Comparatif des restaurants');
  const colR = (f) => liste.map((r) => `<td ${td}>${f(r)}</td>`).join('');
  const enteteR = ['', ...liste.map((r) => `<span style="color:${couleurResto(r.id)}">${esc(r.nom)}</span>`), 'Total'];
  const lc = (lib, f, gras) => `<tr><td ${tdg}>${gras ? '<b>' + lib + '</b>' : lib}</td>${colR(f)}<td ${td}><b>${f(G)}</b></td></tr>`;
  const encKeys = Object.entries(G.enc).filter(([, x]) => Math.abs(x) >= 0.005).sort(ordreEnc).map(([k]) => k);
  html += table(cg, enteteR, [
    lc('CA TTC', (r) => eur(r.ca), true),
    lc('Commandes', (r) => String(r.commandes)),
    lc('Panier moyen', (r) => eur2(r.commandes ? r.ca / r.commandes : null)),
    ...encKeys.map((k) => lc(`${pastille(coulEnc(k))}${esc(k)}`, (r) => r.enc[k] ? `${eur(r.enc[k])} <span style="color:#999;font-size:12px">${pct(r.ca ? r.enc[k] / r.ca : null)}</span>` : '—')),
    lc('Part plateformes', (r) => pct(r.ca ? caPlat(r) / r.ca : null)),
    lc('Frais plateformes', (r) => eur(fraisPlat(r))),
    ...FAMILLES.filter((k) => G.familles[k]).map((k) => lc(k, (r) => String(Math.round(r.familles[k] || 0)))),
    lc('Masse salariale', (r) => `${eur(r.masse)} <span style="color:${ratioCoul(r.ht ? r.masse / r.ht : null, 0.30, 0.38)};font-size:12px">${pct(r.ht ? r.masse / r.ht : null)}</span>`),
    lc('Matière (estimée)', (r) => { const m = matiereEstimee(r); return m == null ? '—' : `${eur(m)} <span style="color:#999;font-size:12px">${pct(r.ht ? m / r.ht : null)}</span>`; }),
    lc('Reste sur CA HT', (r) => { const t = r.masse + fraisPlat(r) + (matiereEstimee(r) || 0); return `<span style="color:${r.ht - t >= 0 ? '#1a7f37' : '#c0392b'}">${eur(r.ht - t)}</span>`; }, true),
  ]);
  html += titre(cg, 'Encaissements') + blocEncaissements(G, cg);
  html += titre(cg, 'Plateformes') + blocPlateformes(G, cg);
  html += titre(cg, 'Produits vendus') + blocProduits(G, cg);

  // Doublons
  html += titre(cg, 'Contrôle des doublons Delicity / caisse');
  html += transferts.length
    ? '<ul style="margin:0 0 8px;padding-left:20px;font-size:14px">' + transferts.map((t) => t.statut === 'confirme'
      ? `<li>Commande Delicity n° ${esc(t.cmd.ref)} (${esc(nomResto(t.cmd.restaurant_id))}, ${eur2(num(t.cmd.ca_ttc))}) ressaisie en caisse à <b>${esc(nomResto(t.vente.restoId))}</b> (ticket ${esc(t.vente.id)}${t.vente.heure ? ' de ' + esc(String(t.vente.heure).slice(11, 16)) : ''}, ${eur2(t.vente.total)}) : comptée une seule fois, à ${esc(nomResto(t.vente.restoId))}.</li>`
      : `<li style="color:#b35c00">Doublon possible : commande Delicity n° ${esc(t.cmd.ref)} (${esc(nomResto(t.cmd.restaurant_id))}, ${eur2(num(t.cmd.ca_ttc))}) et ticket ${esc(t.vente.id)} de ${esc(nomResto(t.vente.restoId))} (${eur2(t.vente.total)}), même montant mais articles non vérifiables : comptés deux fois, à vérifier.</li>`).join('') + '</ul>'
    : `<p style="margin:0 0 8px;color:#1a7f37">Aucune commande Delicity ressaisie en caisse${plat.some((p) => p.plateforme === 'delicity') ? '' : ' (aucune commande Delicity enregistrée pour ce jour)'}.</p>`;

  // 2. Détail par restaurant
  for (const r of liste) {
    const c = couleurResto(r.id);
    html += `<div style="margin-top:26px;border-top:4px solid ${c};padding-top:6px">`
      + `<h2 style="margin:6px 0 2px;font-size:19px;color:${c}">${esc(r.nom)}</h2>` + ligneEvol(r);
    html += tuiles(r, c);
    html += titre(c, 'Encaissements') + blocEncaissements(r, c);
    if (r.canalConnu) html += `<p style="margin:-6px 0 8px;font-size:13px;color:#555">Caisse : sur place ${eur(r.surPlace)} · à emporter ${eur(r.emporter)}</p>`;
    html += titre(c, 'Plateformes') + blocPlateformes(r, c);
    html += titre(c, 'Produits vendus') + blocProduits(r, c);
    html += titre(c, 'Masse salariale') + blocSalaries(r, c);
    html += titre(c, 'Coûts du jour') + blocCouts(r, c);
    html += `</div>`;
  }
  const autres = Object.entries(horsResto);
  if (autres.length) {
    html += titre(cg, 'Autres sites (hors CA)');
    autres.forEach(([id, l]) => { html += `<p style="margin:0 0 4px;font-size:14px"><b>${esc(nomResto(id))}</b> : ${l.map((s) => `${esc(s.nom)} ${h2(s.mins)}${s.cout != null ? ' (' + eur(s.cout) + ')' : ''}`).join(', ')}</p>`; });
  }

  // 3. RH
  html += `<div style="margin-top:26px;border-top:4px solid ${cg};padding-top:6px"><h2 style="margin:6px 0 2px;font-size:19px;color:${cg}">RH</h2>`;
  const puces = (t, items, coul) => items.length ? `<p style="margin:12px 0 2px;color:${coul || '#222'}"><b>${t}</b></p><ul style="margin:0 0 8px;padding-left:20px;font-size:14px">${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : '';
  html += puces('Pointages à vérifier', oublis.map((e) => `${esc(nomEmp(e.employee_id))} : ${e.type === 'entree' ? 'entrée' : 'sortie'} à ${RG.heureCourte(e.timestamp)} sans ${e.type === 'entree' ? 'sortie' : 'entrée'}`), '#c0392b');
  html += puces('Heures sup. et alertes de durée', alertes.map(esc), '#b35c00');
  html += puces('Absences', absences.map((a) => `${esc(nomEmp(a.employee_id))} : ${esc(motif(a.type))} (${frDate(a.date_debut)} → ${frDate(a.date_fin)})`).concat(absPlan.map((a) => `${esc(nomEmp(a.employee_id))} : ${esc(motif(a.code))} (planning)`)));
  html += puces('Demandes en attente', demAbs.map((d) => `Absence — ${esc(nomEmp(d.employee_id))} : ${esc(motif(d.type))} du ${frDate(d.date_debut)} au ${frDate(d.date_fin)} (demandée le ${frDate(String(d.created_at).slice(0, 10))})`)
    .concat(demAco.map((d) => `Acompte — ${esc(nomEmp(d.employee_id))} : ${eur(num(d.montant))} souhaité le ${frDate(d.date_souhaitee)}`)));
  if (sansTaux) html += `<p style="color:#b35c00;margin:8px 0">${sansTaux} salarié(s) ayant travaillé n'ont pas de taux horaire dans leur fiche : masse salariale incomplète.</p>`;
  if (!oublis.length && !alertes.length && !absences.length && !absPlan.length && !demAbs.length && !demAco.length && !sansTaux) html += '<p style="color:#1a7f37;margin:8px 0">Rien à signaler.</p>';
  html += `</div>`;

  if (diagnostics.size) html += `<p style="margin:20px 0 0;padding:8px 10px;background:#fff6e5;color:#8a5300;font-size:12px;border-radius:6px"><b>À régler :</b><br>${[...diagnostics].map(esc).join('<br>')}</p>`;
  html += `<p style="margin:20px 0 0;color:#999;font-size:11px;line-height:1.5">CA = caisse Hiboutik (ventes clôturées) + Deliveroo et Delicity relevés sur les portails. Une commande Delicity ressaisie en caisse n'est comptée qu'une fois, dans le restaurant du ticket. `
    + `Frais : Uber ${pct(commUber)} du CA ; Deliveroo = ventes brutes − ventes nettes × ${String(1 - commDeliveroo).replace('.', ',')} (remises + commission ${pct(commDeliveroo)}) ; Delicity = CA TTC − net perçu. `
    + `HT estimé à 10 % pour les plateformes. Matière = produits rattachés à une fiche, extrapolée à toutes les ventes. Masse salariale = heures pointées × taux horaire${majCP ? ' × ' + String(1 + majCP).replace('.', ',') + ' (congés payés)' : ''} × coefficient de charges${coefCharges !== 1 ? ' (à défaut ' + String(coefCharges).replace('.', ',') + ')' : ''}. `
    + `N-1 = même jour de semaine il y a 52 semaines, caisse seule. Cumul du mois : jours précédents non dédoublonnés.</p></div>`;

  const e = evol(G.caisse, G.caisseN1);
  const sujet = `${enseigne ? enseigne + ' — ' : ''}Récap du ${libDate(J)} : ${eur(G.ca)}${liste.length > 1 ? ' (' + liste.map((r) => `${r.nom} ${eur(r.ca)}`).join(' · ') + ')' : ''}${e == null ? '' : ' · caisse ' + (e >= 0 ? '+' : '') + pct(e) + ' vs N-1'}`;
  console.log(`Récap : mail prêt (${appelsHiboutik} appels Hiboutik)`);

  if (DRY) { fs.writeFileSync(DRY, `<!-- ${esc(sujet)} -->\n` + html); console.log('Récap : aperçu écrit (aucun envoi)'); return; }
  const nodemailer = require('nodemailer');
  const port = Number(env.SMTP_PORT || 465);
  const t = nodemailer.createTransport({ host: env.SMTP_HOST, port, secure: port === 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } });
  await t.sendMail({ from: env.MAIL_FROM || env.SMTP_USER, to: env.MAIL_TO, subject: sujet, html });
  console.log('Récap : mail envoyé');
}

main().catch((e) => { console.error('Récap : échec — ' + (e && e.message ? e.message : e)); process.exit(1); });
