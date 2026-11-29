// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// Récap quotidien RH + business, envoyé par mail chaque nuit (tâche GitHub .github/workflows/recap-quotidien.yml).
// Marque blanche : rien de propre à un restaurant ici. Tout vient de la base (restaurants, salariés, pointages,
// réglages app_config) et de la caisse Hiboutik.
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
//   {"magasins":{"<restaurant_id>":<store_id Hiboutik>}, "plateformes":{"motif":"uber|deliveroo","commission":0.30},
//    "coef_charges":1.45, "majoration_conges_payes":0.10, "duree_max_jour_h":10, "duree_max_semaine_h":48}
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

// ── Ventes Hiboutik ──────────────────────────────────────────────────────────────────────────────────────
const diagnostics = new Set();
function lireVente(s) {
  const total = num(s.total, s.sale_total, s.total_gross);
  if (total == null) diagnostics.add('Ventes Hiboutik : montant introuvable (champs : ' + Object.keys(s).slice(0, 25).join(', ') + ')');
  const ht = num(s.total_without_taxes, s.without_taxes_total, s.total_net);
  return {
    total: total || 0,
    ht,
    paiement: String(s.payment || s.payment_type || ''),
    emporter: s.takeaway == null ? null : !(s.takeaway === 0 || s.takeaway === '0' || s.takeaway === false),
  };
}
async function ventesJour(storeId, d) {
  const brut = await hib(`/closed_sales/${storeId}/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}/`);
  return (Array.isArray(brut) ? brut : []).map(lireVente);
}
function synthese(ventes, motifPlateforme, commission) {
  const s = { ca: 0, ht: 0, htConnu: true, tickets: 0, surPlace: 0, emporter: 0, canalConnu: false, plateformes: {}, paiements: {} };
  ventes.forEach((v) => {
    s.ca += v.total;
    if (v.ht == null) s.htConnu = false; else s.ht += v.ht;
    if (v.total > 0) s.tickets++;
    if (v.emporter != null) { s.canalConnu = true; if (v.emporter) s.emporter += v.total; else s.surPlace += v.total; }
    const p = v.paiement || '?';
    s.paiements[p] = (s.paiements[p] || 0) + v.total;
    if (motifPlateforme.test(p)) s.plateformes[p] = (s.plateformes[p] || 0) + v.total;
  });
  s.caPlateformes = Object.values(s.plateformes).reduce((a, b) => a + b, 0);
  s.fraisPlateformes = s.caPlateformes * commission;
  s.panier = s.tickets ? s.ca / s.tickets : null;
  return s;
}
async function produitsVendus(storeId, d) {
  const brut = await hib(`/products_sold/${storeId}/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}/`);
  return (Array.isArray(brut) ? brut : []).map((l) => ({
    product_id: l.product_id,
    quantite: num(l.quantity, l.qty, l.quantity_sold) || 0,
    ca: num(l.total, l.item_total_gross, l.total_gross, l.sold_total),
  }));
}

// ── Programme ────────────────────────────────────────────────────────────────────────────────────────────
async function main() {
  const manquants = ['HIBOUTIK_ACCOUNT', 'HIBOUTIK_LOGIN', 'HIBOUTIK_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY']
    .concat(DRY ? [] : ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'MAIL_TO']).filter((k) => !env[k]);
  if (manquants.length) throw new Error('Secrets manquants : ' + manquants.join(', '));

  // Veille = journée métier qui vient de se terminer (lancement à 1 h : la journée en cours est encore la veille).
  const dateDemandee = argVal('--date') || env.DATE_RECAP || '';
  if (dateDemandee && !/^\d{4}-\d{2}-\d{2}$/.test(dateDemandee)) throw new Error('Date invalide (format AAAA-MM-JJ)');
  // Journée récapitulée = dernière journée métier TERMINÉE. Avant 7 h (lancement de 1 h), la journée métier en cours est
  // encore la veille ; après 7 h (lancement à la main dans la journée), c'est la journée d'avant la journée en cours.
  const maintenant = new Date();
  const jourEnCours = depuisCle(RG.bizDateKey(maintenant));
  const J = dateDemandee ? depuisCle(dateDemandee) : (maintenant.getHours() < RG.HEURE_DEBUT_JOURNEE ? jourEnCours : plusJours(jourEnCours, -1));
  const kJ = cle(J);
  const J1 = plusJours(J, -364); // même jour de semaine, l'an dernier
  console.log('Récap : chargement des réglages et de la base');

  const reglages = (await config('recap_quotidien')) || {};
  const commission = num((reglages.plateformes || {}).commission) ?? 0.30;
  const motifPlateforme = new RegExp((reglages.plateformes || {}).motif || 'uber|deliveroo', 'i');
  const coefCharges = num(reglages.coef_charges) ?? 1;
  const majCP = num(reglages.majoration_conges_payes) ?? 0.10;
  const maxJourH = num(reglages.duree_max_jour_h) ?? 10;
  const maxSemaineH = num(reglages.duree_max_semaine_h) ?? 48;
  const enseigne = (await config('enseigne_nom')) || '';
  try { const m = await config(RG.MOTIFS_CLE); const l = m && (Array.isArray(m.liste) ? m.liste : (Array.isArray(m) ? m : null)); if (l && l.length) RG.MOTIFS = RG.normaliserMotifs(l); } catch (e) {}
  const motif = (code) => { try { return RG.nomMotif(code); } catch (e) { return code || 'absence'; } };

  const restos = ((await sb('restaurants', 'select=id,nom,label,actif,ordre&order=ordre')) || []).filter((r) => r.actif !== false);
  const nomResto = (id) => { const r = restos.find((x) => x.id === id); return r ? (r.nom || r.label || r.id) : (id || '—'); };

  // Magasins Hiboutik ↔ restaurants : réglage, sinon rapprochement par le nom.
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

  // ── Business ────────────────────────────────────────────────────────────────────────────────────────────
  console.log('Récap : ventes Hiboutik');
  const debutMois = new Date(J.getFullYear(), J.getMonth(), 1, 12);
  const business = [];
  for (const [restoId, storeId] of Object.entries(magasins)) {
    const jour = synthese(await ventesJour(storeId, J), motifPlateforme, commission);
    const jourN1 = synthese(await ventesJour(storeId, J1), motifPlateforme, commission);
    let mois = 0, moisN1 = 0;
    for (let d = new Date(debutMois); cle(d) <= kJ; d = plusJours(d, 1)) {
      mois += synthese(await ventesJour(storeId, d), motifPlateforme, commission).ca;
      const dN1 = new Date(d.getFullYear() - 1, d.getMonth(), d.getDate(), 12);
      if (dN1.getMonth() === d.getMonth()) moisN1 += synthese(await ventesJour(storeId, dN1), motifPlateforme, commission).ca;
    }
    business.push({ restoId, storeId, jour, jourN1, mois, moisN1 });
  }

  // Marge matière : produits vendus × coût de leur fiche (rattachement des produits de caisse dans l'admin).
  console.log('Récap : marge matière');
  const couts = (await config('couts_fiches')) || null;
  const mapping = (await sb('hiboutik_mapping', 'select=hiboutik_product_id,produit_vendu_code,confirmed,ignore')) || [];
  const fichePourProduit = {};
  mapping.forEach((m) => { if (m.confirmed && !m.ignore && m.produit_vendu_code) fichePourProduit[m.hiboutik_product_id] = m.produit_vendu_code; });
  for (const b of business) {
    const lignes = await produitsVendus(b.storeId, J);
    let coutMatiere = 0, caCouvert = 0, caLignes = 0, qteCouverte = 0, qteTotale = 0;
    lignes.forEach((l) => {
      qteTotale += l.quantite; if (l.ca != null) caLignes += l.ca;
      const code = fichePourProduit[l.product_id];
      // coûts rangés par restaurant (compositions propres à chacun) ; à défaut, ceux d'un autre restaurant
      const parResto = couts && (couts[b.restoId] || {});
      const c = code && couts && (parResto[code] || Object.values(couts).map((x) => x && typeof x === 'object' ? x[code] : null).find(Boolean));
      if (c && num(c.cout) != null) {
        coutMatiere += l.quantite * num(c.cout);
        qteCouverte += l.quantite; if (l.ca != null) caCouvert += l.ca;
      }
    });
    b.marge = {
      dispo: !!couts,
      coutMatiere,
      couverture: caLignes > 0 ? caCouvert / caLignes : (qteTotale > 0 ? qteCouverte / qteTotale : null),
      caCouvert: caLignes > 0 ? caCouvert : null,
    };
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

  // ── Mail ────────────────────────────────────────────────────────────────────────────────────────────────
  const td = 'style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right"';
  const tdg = 'style="padding:6px 10px;border-bottom:1px solid #eee;text-align:left"';
  const th = 'style="padding:6px 10px;background:#f4f1ec;text-align:right;font-weight:600"';
  const thg = 'style="padding:6px 10px;background:#f4f1ec;text-align:left;font-weight:600"';
  const table = (tete, lignes) => `<table style="border-collapse:collapse;width:100%;font-size:14px;margin:6px 0 14px">${tete}${lignes.join('')}</table>`;

  const tot = business.reduce((a, b) => ({ ca: a.ca + b.jour.ca, caN1: a.caN1 + b.jourN1.ca, mois: a.mois + b.mois, moisN1: a.moisN1 + b.moisN1, tickets: a.tickets + b.jour.tickets, plat: a.plat + b.jour.caPlateformes, frais: a.frais + b.jour.fraisPlateformes }), { ca: 0, caN1: 0, mois: 0, moisN1: 0, tickets: 0, plat: 0, frais: 0 });
  const totMasse = Object.values(masse).reduce((a, b) => a + b, 0);

  let html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#222;max-width:760px">`;
  html += `<h2 style="margin:0 0 4px">${esc(enseigne)}${enseigne ? ' — ' : ''}récap du ${libDate(J)}</h2>`;
  html += `<p style="margin:0 0 16px;color:#555">CA de la veille <b>${eur(tot.ca)}</b> TTC (${evolHtml(tot.ca, tot.caN1)} vs ${libDate(J1)}) · cumul du mois <b>${eur(tot.mois)}</b> (${evolHtml(tot.mois, tot.moisN1)} vs N-1)</p>`;

  html += `<h3 style="margin:18px 0 4px">Chiffre d'affaires</h3>`;
  html += table(`<tr><th ${thg}>Restaurant</th><th ${th}>CA veille TTC</th><th ${th}>N-1</th><th ${th}>Évol.</th><th ${th}>Mois</th><th ${th}>Mois N-1</th><th ${th}>Évol.</th></tr>`,
    business.map((b) => `<tr><td ${tdg}>${esc(nomResto(b.restoId))}</td><td ${td}>${eur(b.jour.ca)}</td><td ${td}>${eur(b.jourN1.ca)}</td><td ${td}>${evolHtml(b.jour.ca, b.jourN1.ca)}</td><td ${td}>${eur(b.mois)}</td><td ${td}>${eur(b.moisN1)}</td><td ${td}>${evolHtml(b.mois, b.moisN1)}</td></tr>`));

  html += `<h3 style="margin:18px 0 4px">Tickets et panier moyen</h3>`;
  html += table(`<tr><th ${thg}>Restaurant</th><th ${th}>Tickets</th><th ${th}>N-1</th><th ${th}>Panier moyen</th><th ${th}>N-1</th><th ${th}>Sur place</th><th ${th}>À emporter</th></tr>`,
    business.map((b) => `<tr><td ${tdg}>${esc(nomResto(b.restoId))}</td><td ${td}>${b.jour.tickets}</td><td ${td}>${b.jourN1.tickets}</td><td ${td}>${eur2(b.jour.panier)}</td><td ${td}>${eur2(b.jourN1.panier)}</td><td ${td}>${b.jour.canalConnu ? eur(b.jour.surPlace) : '—'}</td><td ${td}>${b.jour.canalConnu ? eur(b.jour.emporter) : '—'}</td></tr>`));

  html += `<h3 style="margin:18px 0 4px">Plateformes de livraison (frais de ${pct(commission)} retirés)</h3>`;
  const lignesPlat = [];
  business.forEach((b) => Object.entries(b.jour.plateformes).forEach(([p, ca]) => lignesPlat.push(`<tr><td ${tdg}>${esc(nomResto(b.restoId))} · ${esc(p)}</td><td ${td}>${eur(ca)}</td><td ${td}>${pct(b.jour.ca ? ca / b.jour.ca : null)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;color:#c0392b">− ${eur(ca * commission)}</td><td ${td}><b>${eur(ca * (1 - commission))}</b></td></tr>`)));
  html += lignesPlat.length
    ? table(`<tr><th ${thg}>Plateforme</th><th ${th}>CA brut TTC</th><th ${th}>Part du CA</th><th ${th}>Frais</th><th ${th}>Net</th></tr>`, lignesPlat)
      + `<p style="margin:0 0 8px;color:#555">CA total net des frais de plateformes : <b>${eur(tot.ca - tot.frais)}</b> (au lieu de ${eur(tot.ca)}).</p>`
    : `<p style="color:#555">Aucune vente plateforme hier.</p>`;

  html += `<h3 style="margin:18px 0 4px">Marge matière (veille)</h3>`;
  html += table(`<tr><th ${thg}>Restaurant</th><th ${th}>Coût matière</th><th ${th}>Marge brute</th><th ${th}>Taux</th><th ${th}>Ventes couvertes par une fiche</th></tr>`,
    business.map((b) => {
      if (!b.marge.dispo) return `<tr><td ${tdg}>${esc(nomResto(b.restoId))}</td><td ${td} colspan="4">coûts des fiches pas encore publiés (ouvrir Recettes dans l'admin)</td></tr>`;
      const base = b.marge.caCouvert != null ? b.marge.caCouvert / 1.1 : null; // HT approximé (TVA 10 %) sur la part couverte
      return `<tr><td ${tdg}>${esc(nomResto(b.restoId))}</td><td ${td}>${eur(b.marge.coutMatiere)}</td><td ${td}>${base != null ? eur(base - b.marge.coutMatiere) : '—'}</td><td ${td}>${base ? pct((base - b.marge.coutMatiere) / base) : '—'}</td><td ${td}>${pct(b.marge.couverture)}</td></tr>`;
    }));

  html += `<h3 style="margin:18px 0 4px">Masse salariale (veille)</h3>`;
  html += totMasse > 0
    ? table(`<tr><th ${thg}>Restaurant</th><th ${th}>Masse salariale</th><th ${th}>Ratio / CA HT</th></tr>`,
      Object.entries(masse).map(([r, m]) => { const b = business.find((x) => x.restoId === r); const caHt = b ? (b.jour.htConnu ? b.jour.ht : b.jour.ca / 1.1) : null; return `<tr><td ${tdg}>${esc(nomResto(r))}</td><td ${td}>${eur(m)}</td><td ${td}>${caHt ? pct(m / caHt) : '—'}</td></tr>`; }))
    : (Object.keys(parEmp).length ? '' : '<p style="color:#555">Aucune heure pointée.</p>');
  if (sansTaux) html += `<p style="color:#b35c00;margin:0 0 8px">${sansTaux} salarié(s) ayant travaillé n'ont pas de taux horaire dans leur fiche : masse salariale ${totMasse > 0 ? 'incomplète' : 'non calculable'}.</p>`;

  html += `<h3 style="margin:22px 0 4px">RH — présences de la veille</h3>`;
  const presents = Object.values(parEmp).sort((a, b) => String(a.resto).localeCompare(String(b.resto)) || a.debut.localeCompare(b.debut));
  html += presents.length
    ? table(`<tr><th ${thg}>Salarié</th><th ${thg}>Restaurant</th><th ${th}>Arrivée</th><th ${th}>Départ</th><th ${th}>Heures</th><th ${th}>Semaine</th></tr>`,
      presents.map((p) => `<tr><td ${tdg}>${esc(nomEmp(p.id))}${p.manuel ? ' <span style="color:#888">(corrigé)</span>' : ''}</td><td ${tdg}>${esc(nomResto(p.resto))}</td><td ${td}>${RG.heureCourte(p.debut)}</td><td ${td}>${RG.heureCourte(p.fin)}</td><td ${td}>${h2(p.mins)}</td><td ${td}>${h2(semaine[p.id] || 0)}</td></tr>`))
    : '<p style="color:#555">Aucun pointage complet hier.</p>';

  const liste = (titre, items) => items.length ? `<p style="margin:10px 0 2px"><b>${titre}</b></p><ul style="margin:0 0 8px;padding-left:20px">${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : '';
  html += liste('Pointages à vérifier', oublis.map((e) => `${esc(nomEmp(e.employee_id))} : ${e.type === 'entree' ? 'entrée' : 'sortie'} à ${RG.heureCourte(e.timestamp)} sans ${e.type === 'entree' ? 'sortie' : 'entrée'}`));
  html += liste('Heures sup. et alertes de durée', alertes.map(esc));
  html += liste('Absences', absences.map((a) => `${esc(nomEmp(a.employee_id))} : ${esc(motif(a.type))} (${frDate(a.date_debut)} → ${frDate(a.date_fin)})`).concat(absPlan.map((a) => `${esc(nomEmp(a.employee_id))} : ${esc(motif(a.code))} (planning)`)));
  html += liste('Demandes en attente', demAbs.map((d) => `Absence — ${esc(nomEmp(d.employee_id))} : ${esc(motif(d.type))} du ${frDate(d.date_debut)} au ${frDate(d.date_fin)} (demandée le ${frDate(String(d.created_at).slice(0, 10))})`)
    .concat(demAco.map((d) => `Acompte — ${esc(nomEmp(d.employee_id))} : ${eur(num(d.montant))} souhaité le ${frDate(d.date_souhaitee)}`)));

  if (diagnostics.size) html += `<p style="margin:20px 0 0;padding:8px 10px;background:#fff6e5;color:#8a5300;font-size:12px"><b>À régler :</b><br>${[...diagnostics].map(esc).join('<br>')}</p>`;
  html += `<p style="margin:20px 0 0;color:#999;font-size:11px">N-1 = même jour de semaine il y a 52 semaines. CA d'après la caisse (ventes clôturées). Marge sur les produits rattachés à une fiche recette, HT estimé à 10 %. Masse salariale = heures pointées × taux horaire${majCP ? ' × ' + String(1 + majCP).replace('.', ',') + ' (congés payés)' : ''} × coefficient de charges de chaque salarié${coefCharges !== 1 ? ' (à défaut ' + String(coefCharges).replace('.', ',') + ')' : ''}.</p></div>`;

  const sujet = `${enseigne ? enseigne + ' — ' : ''}Récap du ${libDate(J)} : ${eur(tot.ca)} (${(() => { const e = evol(tot.ca, tot.caN1); return e == null ? 'N-1 n.c.' : (e >= 0 ? '+' : '') + pct(e) + ' vs N-1'; })()})`;
  console.log(`Récap : mail prêt (${appelsHiboutik} appels Hiboutik)`);

  if (DRY) { fs.writeFileSync(DRY, `<!-- ${esc(sujet)} -->\n` + html); console.log('Récap : aperçu écrit (aucun envoi)'); return; }
  const nodemailer = require('nodemailer');
  const port = Number(env.SMTP_PORT || 465);
  const t = nodemailer.createTransport({ host: env.SMTP_HOST, port, secure: port === 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } });
  await t.sendMail({ from: env.MAIL_FROM || env.SMTP_USER, to: env.MAIL_TO, subject: sujet, html });
  console.log('Récap : mail envoyé');
}

main().catch((e) => { console.error('Récap : échec — ' + (e && e.message ? e.message : e)); process.exit(1); });
