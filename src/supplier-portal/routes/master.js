/**
 * The supplier item master (services/item-master.js).
 *
 *   GET  /master/categories            the allowed Group > Category > Sub Category
 *   POST /master/categories            { group, category, sub?, note? } -> add one (APPROVER)
 *   GET  /master/names                 manufacturers and products, for the pickers
 *   GET  /master/products              every product with its supplier count and lowest rate per KG (?group&category&sub&q&site)
 *   GET  /master/quotes                read quotes with lines not yet in the master (?site=)
 *   GET  /master/quotes/:id            one quote: each line, and what it is or may be in the master
 *   POST /master/quotes/:id/lines      { lines: [...] } -> add lines to the master (BUYER, APPROVER)
 *   POST /master/quotes/:id/delete     { lineNos: [...] } or { all: true }, note? -> delete lines not in
 *                                      the master from the list, or the whole quote (BUYER, APPROVER)
 *   POST /master/rates/:id/replace     { productId? | newProduct?, fields to change, note, withdraw? } -> correct a rate (APPROVER)
 *   GET  /master/search                every rate for a search, cheapest first
 *                                      (?q=&group=&category=&sub=&gsm=&plant=KOL|AHM&form=Reel|Sheet&latest=0)
 *
 * Everything is a new record. A buyer picks categories; only an approver adds one.
 */

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import {
  listCategories, addCategory, masterNames, quotesWaiting, quoteForMaster, saveLines, removeLines, replaceRate, masterProducts,
} from '../services/item-master.js';
import { searchMaster, plantFrom, formFrom } from '../services/master-search.js';

const router = Router();
router.use(requireAuth);

router.get('/categories', async (req, res, next) => {
  try { res.json({ categories: await listCategories() }); } catch (err) { next(err); }
});

router.post('/categories', requireRole('APPROVER'), async (req, res, next) => {
  try { res.status(201).json(await addCategory(req.body || {}, req.sp.actor)); } catch (err) { next(err); }
});

router.get('/names', async (req, res, next) => {
  try { res.json(await masterNames()); } catch (err) { next(err); }
});

router.get('/products', async (req, res, next) => {
  try {
    const { group = '', category = '', sub = '', q = '', site = '' } = req.query;
    const box = (v) => String(v).slice(0, 200).trim() || null; // typed or picked
    res.json({ products: await masterProducts({
      group: box(group), category: box(category), sub: box(sub), q: String(q).slice(0, 200),
      site: ['KOL', 'AHM'].includes(site) ? site : null,
    }) });
  } catch (err) { next(err); }
});

router.get('/quotes', async (req, res, next) => {
  try { res.json({ quotes: await quotesWaiting({ site: req.query.site || null }) }); } catch (err) { next(err); }
});

router.get('/quotes/:id', async (req, res, next) => {
  try { res.json(await quoteForMaster(req.params.id)); } catch (err) { next(err); }
});

router.post('/quotes/:id/lines', requireRole('BUYER', 'APPROVER'), async (req, res, next) => {
  try { res.status(201).json({ saved: await saveLines(req.params.id, req.body?.lines, req.sp.actor) }); } catch (err) { next(err); }
});

router.post('/quotes/:id/delete', requireRole('BUYER', 'APPROVER'), async (req, res, next) => {
  try {
    if (!/^[0-9a-f]{24}$/.test(req.params.id)) return res.status(404).json({ error: 'Quote not found.' });
    res.status(201).json(await removeLines(req.params.id, req.body || {}, req.sp.actor));
  } catch (err) { next(err); }
});

router.post('/rates/:id/replace', requireRole('APPROVER'), async (req, res, next) => {
  try {
    if (!/^[0-9a-f]{24}$/.test(req.params.id)) return res.status(404).json({ error: 'Rate not found.' });
    res.status(201).json(await replaceRate(req.params.id, req.body || {}, req.sp.actor));
  } catch (err) { next(err); }
});

router.get('/search', async (req, res, next) => {
  try {
    const { q = '', group = '', category = '', sub = '', gsm = '', plant = '', form = '', latest } = req.query;
    const box = (v) => String(v).slice(0, 200).trim() || null; // typed or picked
    res.json(await searchMaster({
      q, group: box(group), category: box(category), sub: box(sub),
      gsm: Number.isFinite(Number(gsm)) && gsm !== '' ? Number(gsm) : null, plant: plantFrom(String(plant).slice(0, 50)),
      form: formFrom(String(form).slice(0, 50)), latest: latest !== '0',
    }));
  } catch (err) { next(err); }
});

export default router;
