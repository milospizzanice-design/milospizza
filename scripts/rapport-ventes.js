// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// Rapport des ventes du jour : CA par canal, plateformes, produits vendus (familles, classement, suppléments),
// ratios et origine des commandes. Fonctions pures, utilisées par scripts/recap-quotidien.js.
//
// Marque blanche : aucun nom de restaurant, de produit ni de plateforme imposé. Les règles par défaut ci-dessous
// (familles, codes de paiement des plateformes) se remplacent dans app_config › recap_quotidien :
//   "plateformes": {"codes": {"UBER": "uber", "DLVR": "deliveroo", "DCITY": "delicity"},
//                   "noms": {"uber": "Uber Eats", "deliveroo": "Deliveroo", "delicity": "Delicity"},
//                   "taux": {"uber": 0.30, "deliveroo": 0.30}}       ← taux de frais estimé quand le net réel est inconnu
//   "familles": [["pizzas", "pizz|calzone|formule"], ["desserts", "dessert|douceur|glace"], …]  (ordre = priorité)
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
'use strict';

const num = (...vals) => { for (const v of vals) { const n = Number(v); if (v !== undefined && v !== null && v !== '' && isFinite(n)) return n; } return null; };
const sansAccents = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
// Clé de rapprochement d'un produit : sans emoji, accents, casse, ponctuation ni mots vides (« pizza », « la »…).
const MOTS_VIDES = new Set(['pizza', 'pizz', 'la', 'le', 'les', 'l', 'de', 'du', 'des', 'au', 'aux', 'et', 'a', 'd']);
const cleProduit = (s) => sansAccents(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w && !MOTS_VIDES.has(w)).join(' ');
// Nom lisible : sans emoji ni espaces doublés ; tout en majuscules → « Première lettre en majuscule ».
const nomLisible = (s) => {
  let t = String(s || '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').replace(/\s+/g, ' ').trim();
  if (t && t === t.toUpperCase()) t = t.charAt(0) + t.slice(1).toLowerCase();
  return t;
};

const FAMILLES_DEFAUT = [
  ['supplements', 'suppl|touche gourmande|\\bextra\\b|\\boptions?\\b'],
  ['formules', 'formule|menu enfant|\\bmidi\\b'],
  ['desserts', 'dessert|douceur|glace|tiramis|brulee|cookie|chausson|haagen|\\bben\\b|mousse|panna|gourmand'],
  ['boissons', 'boisson|soft|alcool|biere|\\bvins?\\b|cocktail|\\bchaud|\\bcafe\\b|expresso|cappuccino|capuccino|noisette|deca|\\bthe\\b|\\beaux?\\b|coca|perrier|pellegrino|vittel|ice tea|fuze|orangina|sprite|\\bjus\\b|limonade|prosecco|champagne|moretti|heineken|corona|monaco|spritz|ricard|\\bgin\\b|vodka|rhum|whisk|glenfiddich|jack|limoncello|amaretto|martini|sirop|lambrusco|valpolicella|chardonnay|bastide|bailli|estandon|ecume|cotes? du rhone|fut\\b|diplomatico|liqueur'],
  ['panuozzos', 'panuozz'],
  ['pizzas', 'pizz|calzone|\\bmini'],
  ['entrees', 'entree|salade|bowl|apero|camembert|commencer|focaccia|charcuterie|stracciatella|parmigiano'],
];
const LIBELLES_FAMILLES = { pizzas: 'Pizzas', formules: 'Formules', panuozzos: 'Panuozzos', entrees: 'Entrées & camemberts', desserts: 'Desserts', boissons: 'Boissons', supplements: 'Suppléments', autres: 'Autres' };

// Lignes qui ne sont pas des plats : remises, promotions, articles libres…
const HORS_PRODUITS_DEFAUT = '^(produit inconnu|divers|remise|promo|offert|reduction)';
function reglesFamilles(reglages) {
  const src = Array.isArray(reglages && reglages.familles) && reglages.familles.length ? reglages.familles : FAMILLES_DEFAUT;
  const r = src.map(([f, motif]) => [f, new RegExp(motif, 'i')]);
  r.horsProduits = new RegExp((reglages && reglages.hors_produits) || HORS_PRODUITS_DEFAUT, 'i');
  return r;
}
// Famille d'un article : d'abord d'après sa catégorie (caisse, fiche ou plateforme), sinon d'après son nom.
function famille(regles, categorie, nom) {
  if (regles.horsProduits && regles.horsProduits.test(sansAccents(nom).trim())) return 'autres';
  const c = sansAccents(categorie).toLowerCase();
  if (c) for (const [f, re] of regles) if (re.test(c)) return f;
  const n = sansAccents(nom).toLowerCase();
  for (const [f, re] of regles) if (re.test(n)) return f;
  return c ? 'autres' : 'pizzas'; // un plat sans catégorie ni mot-clé reconnu est le plus souvent une pizza à nom propre
}

// Canal d'une vente de caisse. Plateforme : d'après le moyen de paiement. Livraison directe : adresse de livraison
// renseignée. Sur place : vente non marquée « à emporter » avec des couverts. Sinon : à emporter.
function canalCaisse(vente, codes) {
  const pay = String(vente.payment || '').toUpperCase();
  const plateforme = codes[pay] || null;
  if (plateforme) return { canal: 'livraison', plateforme };
  const adresse = num(vente.shipping_address) > 0;
  if (adresse) return { canal: 'livraison', plateforme: null };
  const emporter = !(vente.takeaway === 0 || vente.takeaway === '0' || vente.takeaway === false || vente.takeaway == null);
  if (!emporter && num(vente.guests_number) > 0) return { canal: 'sur_place', plateforme: null };
  return { canal: 'emporter', plateforme: null };
}

// ── Agrégation d'une journée pour un restaurant ──────────────────────────────────────────────────────────
// ventes : [{ vente (closed_sales), lignes: [{nom, categorie, qte, ca, code, options:[{nom, prix}]}] }]
// plateformesJour : lignes de ventes_plateformes de ce restaurant pour ce jour
// ctx : { codes, regles, ficheParCode(code) / fichePourNom(nom) → {code, nom, categorie} | null, coutFiche(code) → nombre | null, taux }
function journee(ventes, plateformesJour, ctx) {
  const j = {
    ca: 0, commandes: 0,
    canaux: { sur_place: { ca: 0, n: 0 }, emporter: { ca: 0, n: 0 }, livraison: { ca: 0, n: 0 } },
    plateformes: {}, // p → { ca, n, net, netReel, horsCaisse, sources: {source: {ca, n}}, canaux: {emporter: ca, livraison: ca} }
    livraisonDirecte: { ca: 0, n: 0 },
    produits: {},    // cle → { nom, famille, qte, ca, code }
    supplements: {}, // nom → { qte, ca }
    familles: {},    // famille → qte
    horsCaisse: 0, coutMatiere: 0, caCouvert: 0, caArticles: 0,
  };
  const P = (p) => j.plateformes[p] || (j.plateformes[p] = { ca: 0, n: 0, net: 0, netReel: true, horsCaisse: false, sources: {}, canaux: {} });
  const ajouterArticle = (l) => {
    const fiche = (l.code && ctx.ficheParCode(l.code)) || ctx.fichePourNom(l.nom);
    const fam = famille(ctx.regles, l.categorie || (fiche && fiche.categorie), l.nom);
    const qte = num(l.qte) || 0; const ca = num(l.ca) || 0;
    if (fam === 'supplements' && !(ca > 0)) return; // option gratuite (choix d'une formule, d'une base…) : pas un supplément vendu
    j.caArticles += ca;
    if (fam === 'supplements') {
      const k = nomLisible(l.nom); const s = j.supplements[k] || (j.supplements[k] = { qte: 0, ca: 0 }); s.qte += qte; s.ca += ca;
    } else {
      const cle = (fiche && fiche.code) || cleProduit(l.nom);
      const p = j.produits[cle] || (j.produits[cle] = { cle, nom: (fiche && fiche.nom) ? nomLisible(fiche.nom) : nomLisible(l.nom), famille: fam, qte: 0, ca: 0 });
      p.qte += qte; p.ca += ca;
    }
    j.familles[fam] = (j.familles[fam] || 0) + qte;
    const cout = fiche && fiche.code ? ctx.coutFiche(fiche.code) : null;
    if (cout != null) { j.coutMatiere += cout * qte; j.caCouvert += ca; }
    (l.options || []).forEach((o) => {
      if (!(num(o.prix) > 0)) return; // option gratuite = choix (boisson d'une formule, base…), pas un supplément
      if (fam === 'panuozzos' || fam === 'formules') { // garniture d'un produit composé : fait partie du produit
        const p = j.produits[(fiche && fiche.code) || cleProduit(l.nom)]; if (p) p.ca += num(o.prix) * (qte || 1); return;
      }
      const k = nomLisible(o.nom); const s = j.supplements[k] || (j.supplements[k] = { qte: 0, ca: 0 });
      s.qte += qte || 1; s.ca += num(o.prix) * (qte || 1);
      j.familles.supplements = (j.familles.supplements || 0) + (qte || 1);
      // coût matière du supplément : fiche du même nom (ex. « Ajoutez une touche gourmande › Mozzarella »)
      const fo = ctx.fichePourNom(o.nom); const co = fo ? ctx.coutFiche(fo.code) : null;
      j.caArticles += num(o.prix) * (qte || 1);
      if (co != null) { j.coutMatiere += co * (qte || 1); j.caCouvert += num(o.prix) * (qte || 1); }
    });
  };

  // 1) Caisse
  const dejaEnCaisse = {};
  ventes.forEach(({ vente, lignes }) => {
    const total = num(vente.total) || 0;
    const c = canalCaisse(vente, ctx.codes);
    j.ca += total; if (total > 0) j.commandes++;
    j.canaux[c.canal].ca += total; if (total > 0) j.canaux[c.canal].n++;
    if (c.plateforme) { const p = P(c.plateforme); p.ca += total; if (total > 0) p.n++; p.canaux.livraison = (p.canaux.livraison || 0) + total; dejaEnCaisse[c.plateforme] = true; }
    else if (c.canal === 'livraison') { j.livraisonDirecte.ca += total; if (total > 0) j.livraisonDirecte.n++; }
    lignes.forEach(ajouterArticle);
  });

  // 2) Plateformes relevées à part (back-offices). Si la caisse contient déjà les ventes de cette plateforme ce
  //    jour-là, on ne les ajoute pas une deuxième fois : elles servent seulement au net, à l'origine et au canal.
  const parP = {};
  plateformesJour.forEach((r) => { (parP[r.plateforme] = parP[r.plateforme] || []).push(r); });
  Object.entries(parP).forEach(([pf, rows]) => {
    const p = P(pf);
    const enCaisse = !!dejaEnCaisse[pf];
    const caRel = rows.reduce((a, r) => a + (num(r.ca_ttc) || 0), 0);
    const nRel = rows.reduce((a, r) => a + (num(r.commandes) || 1), 0);
    rows.forEach((r) => {
      const src = r.source || null;
      if (src) { const s = p.sources[src] || (p.sources[src] = { ca: 0, n: 0 }); s.ca += num(r.ca_ttc) || 0; s.n += num(r.commandes) || 1; }
    });
    if (!enCaisse) {
      p.horsCaisse = true; p.ca += caRel; p.n += nRel; j.ca += caRel; j.commandes += nRel; j.horsCaisse += caRel;
      p.canaux = {};
      rows.forEach((r) => {
        const canal = r.canal === 'emporter' ? 'emporter' : 'livraison';
        p.canaux[canal] = (p.canaux[canal] || 0) + (num(r.ca_ttc) || 0);
        j.canaux[canal].ca += num(r.ca_ttc) || 0; j.canaux[canal].n += num(r.commandes) || 1;
        (Array.isArray(r.lignes) ? r.lignes : []).forEach((l) => ajouterArticle({ nom: l.nom, categorie: l.categorie || null, qte: l.qte, ca: l.ca, options: l.options }));
      });
    } else {
      // canal emporter/livraison des commandes plateforme saisies en caisse : on reprend celui du back-office
      const emp = rows.filter((r) => r.canal === 'emporter').reduce((a, r) => a + (num(r.ca_ttc) || 0), 0);
      if (emp > 0 && caRel > 0) {
        const partEmp = Math.min(1, emp / caRel) * p.ca;
        p.canaux = { emporter: partEmp, livraison: p.ca - partEmp };
        j.canaux.livraison.ca -= partEmp; j.canaux.emporter.ca += partEmp;
      }
    }
    // Net : réel quand le back-office le donne pour toutes les commandes et qu'aucun taux n'est imposé, sinon estimé.
    const taux = ctx.taux[pf];
    const netConnu = rows.every((r) => num(r.net) != null);
    if (taux == null && netConnu && rows.length) { const ratio = caRel > 0 ? rows.reduce((a, r) => a + num(r.net), 0) / caRel : 1; p.net = p.ca * ratio; p.netReel = true; }
    else { p.net = p.ca * (1 - (taux == null ? 0 : taux)); p.netReel = false; }
  });
  Object.entries(j.plateformes).forEach(([pf, p]) => {
    if (parP[pf]) return;
    const taux = ctx.taux[pf]; p.net = p.ca * (1 - (taux == null ? 0 : taux)); p.netReel = false;
  });
  return j;
}

// ── Mise en forme ─────────────────────────────────────────────────────────────────────────────────────────
function rendu(jours, opts) {
  const { eur, eur2, pct, esc, evolHtml, nomResto, nomPlateforme, table, td, tdg, th, thg } = opts;
  const somme = (f) => jours.reduce((a, x) => a + f(x), 0);
  let html = '';

  // 1) Chiffre d'affaires par restaurant et par canal
  const aSurPlace = jours.some((x) => x.j.canaux.sur_place.ca > 0);
  const tousPf = [...new Set(jours.flatMap((x) => Object.keys(x.j.plateformes)))].sort();
  html += `<h3 style="margin:18px 0 4px">Chiffre d'affaires par canal (TTC)</h3>`;
  const ligneCanaux = (lib, j, gras) => {
    const c = (x) => gras ? `<b>${x}</b>` : x;
    return `<tr><td ${tdg}>${c(esc(lib))}</td><td ${td}>${c(eur(j.ca))}</td>`
      + (aSurPlace ? `<td ${td}>${j.canaux.sur_place.ca > 0 ? eur(j.canaux.sur_place.ca) : '—'}</td>` : '')
      + `<td ${td}>${eur(j.canaux.emporter.ca)}</td><td ${td}>${eur(j.canaux.livraison.ca)}</td>`
      + `<td ${td}>${j.livraisonDirecte.ca > 0 ? eur(j.livraisonDirecte.ca) : '—'}</td>`
      + tousPf.map((pf) => `<td ${td}>${j.plateformes[pf] && j.plateformes[pf].ca > 0 ? eur(j.plateformes[pf].ca) : '—'}</td>`).join('') + '</tr>';
  };
  const totJ = fusion(jours.map((x) => x.j));
  html += table(`<tr><th ${thg}>Restaurant</th><th ${th}>CA total</th>${aSurPlace ? `<th ${th}>Sur place</th>` : ''}<th ${th}>À emporter</th><th ${th}>Livraison</th><th ${th}>dont directe</th>${tousPf.map((pf) => `<th ${th}>dont ${esc(nomPlateforme(pf))}</th>`).join('')}</tr>`,
    jours.map((x) => ligneCanaux(nomResto(x.restoId), x.j)).concat(jours.length > 1 ? [ligneCanaux('Total', totJ, true)] : []));
  if (somme((x) => x.j.horsCaisse) > 0) html += `<p style="margin:0 0 8px;color:#555">Dont <b>${eur(somme((x) => x.j.horsCaisse))}</b> de commandes plateformes non saisies en caisse (${jours.filter((x) => x.j.horsCaisse > 0).map((x) => esc(nomResto(x.restoId)) + ' ' + eur(x.j.horsCaisse)).join(', ')}).</p>`;

  // 2) Commandes et panier moyen par canal
  html += `<h3 style="margin:18px 0 4px">Commandes et panier moyen</h3>`;
  const panier = (c) => c.n ? eur2(c.ca / c.n) : '—';
  html += table(`<tr><th ${thg}>Restaurant</th><th ${th}>Commandes</th><th ${th}>Panier moyen</th>${aSurPlace ? `<th ${th}>Sur place</th>` : ''}<th ${th}>À emporter</th><th ${th}>Livraison</th></tr>`,
    jours.map((x) => `<tr><td ${tdg}>${esc(nomResto(x.restoId))}</td><td ${td}>${x.j.commandes}</td><td ${td}>${x.j.commandes ? eur2(x.j.ca / x.j.commandes) : '—'}</td>${aSurPlace ? `<td ${td}>${x.j.canaux.sur_place.n ? x.j.canaux.sur_place.n + ' · ' + panier(x.j.canaux.sur_place) : '—'}</td>` : ''}<td ${td}>${x.j.canaux.emporter.n} · ${panier(x.j.canaux.emporter)}</td><td ${td}>${x.j.canaux.livraison.n} · ${panier(x.j.canaux.livraison)}</td></tr>`));

  // 3) Plateformes : brut, frais, net
  const lignesPf = [];
  jours.forEach((x) => Object.entries(x.j.plateformes).sort().forEach(([pf, p]) => {
    if (!(p.ca > 0)) return;
    lignesPf.push(`<tr><td ${tdg}>${esc(nomResto(x.restoId))} · ${esc(nomPlateforme(pf))}${p.horsCaisse ? ' <span style="color:#b35c00">(hors caisse)</span>' : ''}</td><td ${td}>${p.n}</td><td ${td}>${eur(p.ca)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;color:#c0392b">− ${eur(p.ca - p.net)}</td><td ${td}><b>${eur(p.net)}</b>${p.netReel ? '' : ' <span style="color:#888">(estimé)</span>'}</td><td ${td}>${pct(p.ca ? (p.ca - p.net) / p.ca : null)}</td></tr>`);
  }));
  if (lignesPf.length) {
    html += `<h3 style="margin:18px 0 4px">Plateformes</h3>`;
    html += table(`<tr><th ${thg}>Plateforme</th><th ${th}>Cmd</th><th ${th}>Vendu TTC</th><th ${th}>Frais</th><th ${th}>Net</th><th ${th}>Taux</th></tr>`, lignesPf);
  }

  // 4) Origine des commandes (quand une plateforme la donne)
  const lignesSrc = [];
  jours.forEach((x) => Object.entries(x.j.plateformes).forEach(([pf, p]) => Object.entries(p.sources).forEach(([src, s]) => {
    const m = (opts.sourcesMois[x.restoId] || {})[pf + '|' + src] || {};
    lignesSrc.push(`<tr><td ${tdg}>${esc(nomResto(x.restoId))} · ${esc(nomPlateforme(pf))} · ${esc(src)}</td><td ${td}>${s.n}</td><td ${td}>${eur(s.ca)}</td><td ${td}>${m.n || 0} · ${eur(m.ca || 0)}</td><td ${td}>${evolHtml(m.ca || 0, m.caPrec || 0)}</td></tr>`);
  })));
  if (lignesSrc.length) {
    html += `<h3 style="margin:18px 0 4px">Origine des commandes en ligne</h3>`;
    html += table(`<tr><th ${thg}>Origine</th><th ${th}>Cmd</th><th ${th}>CA</th><th ${th}>Mois en cours</th><th ${th}>vs mois préc.</th></tr>`, lignesSrc);
  }

  // 5) Produits : volumes par famille et ratios
  html += `<h3 style="margin:18px 0 4px">Ce qui a été vendu</h3>`;
  const fams = ['pizzas', 'formules', 'panuozzos', 'entrees', 'desserts', 'boissons', 'supplements'].filter((f) => jours.some((x) => x.j.familles[f]));
  const ratio = (j, f) => { const pz = (j.familles.pizzas || 0) + (j.familles.formules || 0); return pz ? pct((j.familles[f] || 0) / pz) : '—'; };
  html += table(`<tr><th ${thg}>Restaurant</th>${fams.map((f) => `<th ${th}>${LIBELLES_FAMILLES[f]}</th>`).join('')}<th ${th}>Desserts / pizza</th><th ${th}>Boissons / pizza</th><th ${th}>Suppl. / pizza</th></tr>`,
    jours.concat(jours.length > 1 ? [{ restoId: null, j: totJ }] : []).map((x) => `<tr><td ${tdg}>${x.restoId ? esc(nomResto(x.restoId)) : '<b>Total</b>'}</td>${fams.map((f) => `<td ${td}>${x.j.familles[f] || 0}</td>`).join('')}<td ${td}>${ratio(x.j, 'desserts')}</td><td ${td}>${ratio(x.j, 'boissons')}</td><td ${td}>${ratio(x.j, 'supplements')}</td></tr>`));

  // 6) Classement des pizzas (tous restaurants), puis détail desserts / boissons / suppléments
  const classement = (filtre, max) => Object.values(totJ.produits).filter((p) => filtre(p.famille)).sort((a, b) => b.qte - a.qte || b.ca - a.ca).slice(0, max);
  const totalPizzas = (totJ.familles.pizzas || 0) + (totJ.familles.formules || 0);
  const parResto = (cle, fam) => jours.map((x) => { const p = Object.values(x.j.produits).find((v) => v.cle === cle && v.famille === fam); return p ? p.qte : 0; });
  const top = classement((f) => f === 'pizzas' || f === 'formules', 30);
  if (top.length) {
    html += `<h3 style="margin:18px 0 4px">Classement des pizzas</h3>`;
    html += table(`<tr><th ${th}>#</th><th ${thg}>Pizza</th>${jours.length > 1 ? jours.map((x) => `<th ${th}>${esc(nomResto(x.restoId))}</th>`).join('') : ''}<th ${th}>Total</th><th ${th}>Part</th><th ${th}>CA TTC</th></tr>`,
      top.map((p, i) => `<tr><td ${td}>${i + 1}</td><td ${tdg}>${esc(p.nom)}</td>${jours.length > 1 ? parResto(p.cle, p.famille).map((q) => `<td ${td}>${q || '—'}</td>`).join('') : ''}<td ${td}><b>${p.qte}</b></td><td ${td}>${pct(totalPizzas ? p.qte / totalPizzas : null)}</td><td ${td}>${eur(p.ca)}</td></tr>`));
  }
  const detail = (titre, fam) => {
    const l = classement((f) => f === fam, 40);
    if (!l.length) return '';
    return `<p style="margin:10px 0 2px"><b>${titre}</b></p>` + table(`<tr><th ${thg}>Article</th>${jours.length > 1 ? jours.map((x) => `<th ${th}>${esc(nomResto(x.restoId))}</th>`).join('') : ''}<th ${th}>Total</th><th ${th}>CA TTC</th></tr>`,
      l.map((p) => `<tr><td ${tdg}>${esc(p.nom)}</td>${jours.length > 1 ? parResto(p.cle, p.famille).map((q) => `<td ${td}>${q || '—'}</td>`).join('') : ''}<td ${td}>${p.qte}</td><td ${td}>${eur(p.ca)}</td></tr>`));
  };
  html += detail('Desserts', 'desserts') + detail('Entrées & camemberts', 'entrees') + detail('Panuozzos', 'panuozzos') + detail('Boissons', 'boissons');
  const sup = Object.entries(totJ.supplements).sort((a, b) => b[1].qte - a[1].qte);
  if (sup.length) {
    html += `<p style="margin:10px 0 2px"><b>Suppléments</b></p>` + table(`<tr><th ${thg}>Supplément</th>${jours.length > 1 ? jours.map((x) => `<th ${th}>${esc(nomResto(x.restoId))}</th>`).join('') : ''}<th ${th}>Total</th><th ${th}>CA TTC</th></tr>`,
      sup.map(([k, s]) => `<tr><td ${tdg}>${esc(k)}</td>${jours.length > 1 ? jours.map((x) => `<td ${td}>${(x.j.supplements[k] || {}).qte || '—'}</td>`).join('') : ''}<td ${td}>${s.qte}</td><td ${td}>${eur(s.ca)}</td></tr>`));
  }
  return { html, total: totJ };
}

// Somme de plusieurs journées (restaurants) en une seule.
function fusion(liste) {
  const t = { ca: 0, commandes: 0, canaux: { sur_place: { ca: 0, n: 0 }, emporter: { ca: 0, n: 0 }, livraison: { ca: 0, n: 0 } }, plateformes: {}, livraisonDirecte: { ca: 0, n: 0 }, produits: {}, supplements: {}, familles: {}, horsCaisse: 0, coutMatiere: 0, caCouvert: 0, caArticles: 0 };
  liste.forEach((j) => {
    ['ca', 'commandes', 'horsCaisse', 'coutMatiere', 'caCouvert', 'caArticles'].forEach((k) => { t[k] += j[k]; });
    Object.keys(t.canaux).forEach((c) => { t.canaux[c].ca += j.canaux[c].ca; t.canaux[c].n += j.canaux[c].n; });
    t.livraisonDirecte.ca += j.livraisonDirecte.ca; t.livraisonDirecte.n += j.livraisonDirecte.n;
    Object.entries(j.plateformes).forEach(([pf, p]) => { const q = t.plateformes[pf] || (t.plateformes[pf] = { ca: 0, n: 0, net: 0, netReel: true, horsCaisse: false, sources: {}, canaux: {} }); q.ca += p.ca; q.n += p.n; q.net += p.net; q.netReel = q.netReel && p.netReel; q.horsCaisse = q.horsCaisse || p.horsCaisse; });
    Object.values(j.produits).forEach((p) => { const key = p.famille + '|' + p.cle; const q = t.produits[key] || (t.produits[key] = { cle: p.cle, nom: p.nom, famille: p.famille, qte: 0, ca: 0 }); q.qte += p.qte; q.ca += p.ca; });
    Object.entries(j.supplements).forEach(([k, s]) => { const q = t.supplements[k] || (t.supplements[k] = { qte: 0, ca: 0 }); q.qte += s.qte; q.ca += s.ca; });
    Object.entries(j.familles).forEach(([f, n]) => { t.familles[f] = (t.familles[f] || 0) + n; });
  });
  return t;
}

module.exports = { journee, rendu, fusion, famille, reglesFamilles, canalCaisse, cleProduit, nomLisible, LIBELLES_FAMILLES };
