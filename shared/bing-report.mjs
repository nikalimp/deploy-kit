#!/usr/bin/env node
// @nikitos-shared bing-report.mjs
// Еженедельная выгрузка Bing Webmaster Tools → <REPORTS_DIR>/bing/YYYY-MM-DD.json.
// Запускает deploy-kit/.github/workflows/data.yml вместе с Search Console и Яндексом. Без зависимостей.
//
// Секрет BING_WEBMASTER_API_KEY — ключ API аккаунта Bing Webmaster (bing.com/webmasters → Настройки → API Access).
// Один ключ видит все сайты аккаунта, в том числе сайты клиентов, где этот аккаунт добавлен пользователем.
// SITE_URL — адрес сайта (https://example.ru), REPORTS_DIR — папка отчётов (по умолчанию specs/reports).
// BING_SITE — необязательно: адрес сайта точно как в Bing (https://example.ru/), иначе ищется сам.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SITE_URL = (process.env.SITE_URL || "").replace(/\/$/, "");
const HOST = SITE_URL.replace(/^https?:\/\//, "").replace(/^www\./, "");
const REPORTS = process.env.REPORTS_DIR || "specs/reports";
const KEY = process.env.BING_WEBMASTER_API_KEY;
const API = "https://ssl.bing.com/webmaster/api.svc/json";

const day = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const hostOf = (u) => String(u).replace(/^https?:\/\//i, "").split(/[/?#]/)[0].toLowerCase().replace(/^www\./, "");
// Bing отдаёт даты как «/Date(1734307200000-0800)/»
const bingDate = (s) => {
  const m = /\/Date\((-?\d+)/.exec(String(s ?? ""));
  return m ? day(new Date(Number(m[1]))) : String(s ?? "").slice(0, 10);
};
const safe = (p) => p.catch((e) => ({ error: String(e.message).slice(0, 400) }));

async function call(method, params = {}) {
  const url = `${API}/${method}?${new URLSearchParams({ ...params, apikey: KEY })}`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * (i + 1))); continue; }
    const text = await r.text();
    // ключ не попадает в лог: в ошибке только метод
    if (!r.ok) throw new Error(`${r.status} ${method}: ${text.replace(KEY, "***").slice(0, 300)}`);
    const d = JSON.parse(text || "{}");
    return d.d ?? d;
  }
  throw new Error(`Не ответил ${method}`);
}

const totals = (rows) => {
  const clicks = rows.reduce((s, r) => s + (r.clicks ?? 0), 0);
  const impressions = rows.reduce((s, r) => s + (r.impressions ?? 0), 0);
  return { clicks, impressions, ctr: impressions ? Math.round((clicks / impressions) * 10000) / 100 : 0 };
};

/** Запросы и страницы Bing приходят недельными строками: складываем по ключу за период. */
function group(rows, from, to, limit) {
  const by = new Map();
  for (const r of rows ?? []) {
    const d = bingDate(r.Date);
    if (d < from || d > to) continue;
    const k = r.Query;
    const cur = by.get(k) ?? { key: k, clicks: 0, impressions: 0, posSum: 0, posW: 0 };
    cur.clicks += r.Clicks ?? 0;
    cur.impressions += r.Impressions ?? 0;
    const pos = r.AvgImpressionPosition;
    if (pos > 0) { cur.posSum += pos * (r.Impressions || 1); cur.posW += r.Impressions || 1; }
    by.set(k, cur);
  }
  return [...by.values()]
    .map(({ posSum, posW, ...x }) => ({ ...x, position: posW ? Math.round((posSum / posW) * 10) / 10 : null }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks)
    .slice(0, limit);
}

async function main() {
  if (!KEY) throw new Error("Нет секрета BING_WEBMASTER_API_KEY");
  if (!HOST) throw new Error("Нет SITE_URL");
  const to = day(addDays(new Date(), -1)), from = day(addDays(new Date(), -28));
  const prevTo = day(addDays(new Date(), -29)), prevFrom = day(addDays(new Date(), -56));

  const sites = await call("GetUserSites");
  const list = Array.isArray(sites) ? sites : [];
  const same = list.filter((s) => hostOf(s.Url) === HOST);
  const site =
    (process.env.BING_SITE ? list.find((s) => s.Url === process.env.BING_SITE) : undefined) ??
    same.find((s) => s.IsVerified && /^https:/i.test(s.Url)) ??
    same.find((s) => s.IsVerified) ??
    same[0];
  // сайт ещё не подключён — это не поломка выгрузки: предупреждение и выход без ошибки
  if (!site) { console.log(`::warning::Bing: сайта ${HOST} нет в аккаунте Bing Webmaster этого ключа — подключите по чек-листу запуска`); return; }
  if (!site.IsVerified) { console.log(`::warning::Bing: ${site.Url} в Bing Webmaster не подтверждён — данных нет`); return; }

  const siteUrl = site.Url;
  const [traffic, queries, pages, crawl, quota] = await Promise.all([
    safe(call("GetRankAndTrafficStats", { siteUrl })),
    safe(call("GetQueryStats", { siteUrl })),
    safe(call("GetPageStats", { siteUrl })),
    safe(call("GetCrawlStats", { siteUrl })),
    safe(call("GetUrlSubmissionQuota", { siteUrl })),
  ]);

  const daily = Array.isArray(traffic)
    ? traffic.map((r) => ({ date: bingDate(r.Date), clicks: r.Clicks ?? 0, impressions: r.Impressions ?? 0 })).sort((a, b) => a.date.localeCompare(b.date))
    : [];
  const cur = daily.filter((r) => r.date >= from && r.date <= to);
  const prev = daily.filter((r) => r.date >= prevFrom && r.date <= prevTo);
  const lastCrawl = Array.isArray(crawl) ? crawl.map((r) => ({ ...r, Date: bingDate(r.Date) })).sort((a, b) => a.Date.localeCompare(b.Date)).at(-1) : null;

  const report = {
    host: HOST,
    generated: new Date().toISOString(),
    period: [from, to],
    site: { url: siteUrl, verified: Boolean(site.IsVerified) },
    totals: totals(cur),
    prev: prev.length ? totals(prev) : null,
    daily: cur,
    queries: Array.isArray(queries) ? group(queries, from, to, 50) : queries,
    pages: Array.isArray(pages) ? group(pages, from, to, 50) : pages,
    index: lastCrawl
      ? { date: lastCrawl.Date, inIndex: lastCrawl.InIndex ?? null, crawled: lastCrawl.CrawledPages ?? null, crawlErrors: lastCrawl.CrawlErrors ?? null, blockedByRobots: lastCrawl.BlockedByRobotsTxt ?? null }
      : crawl?.error ? crawl : null,
    quota: quota?.error ? quota : quota ? { daily: quota.DailyQuota ?? null, monthly: quota.MonthlyQuota ?? null } : null,
  };
  const file = join(REPORTS, "bing", `${day(new Date())}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(report, null, 1));
  console.log(`✓ ${HOST} ${from}…${to}: Bing — показов ${report.totals.impressions}, кликов ${report.totals.clicks}, в индексе ${report.index?.inIndex ?? "?"} → ${file}`);
  for (const [k, v] of Object.entries({ traffic, queries, pages, crawl, quota })) if (v?.error) console.log(`::warning::Bing ${k}: ${v.error.replace(/\s+/g, " ")}`);
}

// ::error:: — причина видна в аннотациях запуска
main().catch((e) => { const m = String(e.message).replace(/\s+/g, " ").slice(0, 900); console.error(`✗ ${m}`); console.log(`::error::Bing: ${m}`); process.exit(1); });
