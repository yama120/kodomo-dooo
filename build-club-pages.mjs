/* クラブごとの短いURL（/c/<slug>/）のページを静的HTMLで生成する。
   実行： node build-club-pages.mjs          （生成する）
          node build-club-pages.mjs --check     （DBも読んで、付く名前・未設定のクラブを表示。何も書かない）
          node build-club-pages.mjs --validate  （対応表の形式・重複の検査だけ。通信しない）

   ■ 何をしているか
   クラブ詳細（club.html）をそのまま型として読み込み、
     ・タイトル / 説明文 / canonical / OGP / 構造化データ をクラブごとに焼き込む
     ・window.CHIBI_CLUB でクラブIDを渡す（club.html 側が ?id= の代わりに読む）
   だけを行う。画面の定義は club.html だけにあり、ここではコピーしない。
   club.html を直せば、次の生成で全クラブのページに反映される。

   ■ なぜこの形か
   club.html?id=<UUID> は1ファイルの使い回しで、クラブ名も写真もJSが後から入れる。
   LINE・Instagram・X のリンクプレビューはJSを実行しないので、
   どのクラブを貼っても「クラブ詳細｜チビスポ」と共通画像になってしまう。
   配信は GitHub Pages で、URLの書き換えも転送もできないため、
   クラブごとに実体のあるページを置く以外に直す方法がない。

   ■ URL
     /c/<slug>/      クラブのページ
     /c/<旧slug>/    名前を変えたクラブの旧URL（新URLへ転送するだけのページ）
     /c/slugs.js     クラブID→slug の対応表（サイト内リンクを短いURLにするため）
   club.html?id=<UUID> は今までどおり開ける（配布済みのリンク・アプリ・アクセス集計が使っている）。

   ■ slug の決め方（club-slugs.json が唯一の正）
     ・英数字だけの名前の新規クラブは、ここで機械的に付けて club-slugs.json に書き足す
     ・日本語を含む名前は読みを機械で決められないので、ここでは付けない。
       club-slugs-pending.json に書き出し、クラウドルーティンが AUTO-CLUB-SLUGS.md に従って
       club-slugs.json に追記する（追記の push で自動更新がもう一度走り、ページができる）
     ・slug を変えるときは、古い値を old に移す。旧URLは転送ページとして残り続ける
     ・一度使った slug は、別のクラブに使い回さない（配布済みのチラシが別のクラブに飛ぶため） */
import { writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const CHECK_ONLY = process.argv.includes("--check");
const ORIGIN = "https://chibispo.com";
const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(ROOT, "c");
const MAP_FILE = join(ROOT, "club-slugs.json");
const PENDING_FILE = join(ROOT, "club-slugs-pending.json");
const SB = "https://emkpkomrgknzrmxqbrvx.supabase.co";
const KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVta3Brb21yZ2tuenJteHFicnZ4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY5Nzg0MTYsImV4cCI6MjA5MjU1NDQxNn0.YmtVc_0le-EDjGzv1PJHet0ShnhfFZLIYT587FzcJHQ";

const COLS = "id,name,sport,pref,city,address,address1,age_groups,fee_num,days,trial,photo_url,website_url,instagram,created_at";

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RESERVED = new Set(["index", "slugs", "new", "admin", "api", "assets"]);

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const yen = (n) => "¥" + Number(n).toLocaleString("ja-JP");
/* <script> の中に置くJSON。</script> や <!-- で途切れないようにする */
const jsonForScript = (o) => JSON.stringify(o).replace(/</g, "\\u003c");

/* ============ 対応表を読む・検査する ============ */
const mapDoc = JSON.parse(readFileSync(MAP_FILE, "utf8"));
const map = mapDoc.clubs;

function validateMap() {
  const seen = new Map();   // slug → クラブID（現行・旧の両方）
  for (const [id, e] of Object.entries(map)) {
    for (const s of [e.slug, ...(e.old || [])]) {
      if (!SLUG_RE.test(s) || s.length < 3 || s.length > 40) throw new Error(`slug の形式が不正: "${s}"（${id}）`);
      if (RESERVED.has(s)) throw new Error(`予約語は使えません: "${s}"（${id}）`);
      if (seen.has(s)) throw new Error(`slug が重複: "${s}"（${seen.get(s)} と ${id}）`);
      seen.set(s, id);
    }
  }
  return seen;
}
const used = validateMap();
if (process.argv.includes("--validate")) {
  console.log(`club-slugs.json は正常です（${Object.keys(map).length}クラブ・slug ${used.size}個）。`);
  process.exit(0);
}

/* ============ クラブを取得 ============ */
const res = await fetch(`${SB}/rest/v1/teams?select=${COLS}&status=eq.approved&order=created_at.asc`, {
  headers: { apikey: KEY, Authorization: `Bearer ${KEY}` },
});
if (!res.ok) throw new Error(`teams取得に失敗: HTTP ${res.status}`);
const clubs = await res.json();
/* 0件はDB側の異常（権限・障害）。ここで止めないと、全クラブのページを消してコミットしてしまう */
if (!Array.isArray(clubs) || clubs.length === 0) throw new Error("承認済みクラブが0件です。生成を中止します");

/* ============ 新規クラブに slug を付ける（英数字だけの名前のみ） ============ */
function mechanicalSlug(name) {
  if (!/^[\x20-\x7e]+$/.test(name)) return null;                // 日本語を含む名前は付けない
  const s = name.toLowerCase().replace(/&/g, " and ").replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return SLUG_RE.test(s) && s.length >= 3 && !RESERVED.has(s) ? s : null;
}
const added = [], unnamed = [];
for (const c of clubs) {
  if (map[c.id]) continue;
  let s = mechanicalSlug(String(c.name || "").trim());
  if (s) { for (let n = 2; used.has(s); n++) s = `${s.replace(/-\d+$/, "")}-${n}`; }
  if (!s) { unnamed.push(c); continue; }
  map[c.id] = { slug: s, old: [] };
  used.set(s, c.id);
  added.push(`${c.name} → /c/${s}/`);
}

/* ============ club.html を型にして1ページ組み立てる ============ */
const TEMPLATE = readFileSync(join(ROOT, "club.html"), "utf8");

/* 説明文。club.html のJS（SEOの節）と同じ組み立て。変えるときは両方直す */
function description(t) {
  const area = [t.pref, t.city].filter(Boolean).join(" ");
  return [
    `${t.name}（${area}）の${t.sport || "スポーツ"}クラブ。`,
    t.age_groups && t.age_groups.length ? `対象は${t.age_groups.join("・")}。` : "",
    t.fee_num != null ? (Number(t.fee_num) === 0 ? "月謝は無料。" : `月謝は${yen(t.fee_num)}〜。`) : "",
    t.days && t.days.length ? `${t.days.join("・")}曜に活動。` : "",
    t.trial ? "体験・見学を受け付けています。" : "",
  ].join("").slice(0, 150);
}

function replaceOnce(s, re, to, what, url) {
  if (!re.test(s)) throw new Error(`${what} を差し替えられませんでした（club.html の形が変わった？）: ${url}`);
  return s.replace(re, to);
}

function pageHtml(t, slug) {
  const url = `/c/${slug}/`, full = ORIGIN + url;
  const title = `${t.name || "クラブ"}｜チビスポ`;
  const desc = description(t);
  const ld = {
    "@context": "https://schema.org", "@type": "SportsActivityLocation",
    name: t.name, url: full, description: desc,
    address: {
      "@type": "PostalAddress", addressCountry: "JP",
      addressRegion: t.pref || undefined, addressLocality: t.city || undefined,
      streetAddress: t.address1 || t.address || undefined,
    },
    ...(t.photo_url ? { image: t.photo_url } : {}),
    ...(t.website_url ? { sameAs: [t.website_url] } : {}),
    ...(t.fee_num != null ? { priceRange: Number(t.fee_num) === 0 ? "無料" : `${yen(t.fee_num)}〜/月` } : {}),
  };

  let s = TEMPLATE;
  // 1階層深いので、相対パスの起点がルートに固定されていること（club.html 側の <base href="/">）を確かめる
  if (!s.includes('<base href="/">')) throw new Error(`club.html に <base href="/"> がありません: ${url}`);
  // クラブIDを渡す（club.html のJSが ?id= の代わりに読む）
  s = replaceOnce(s, /(<base href="\/">)/,
    (_, a) => `${a}\n<script>window.CHIBI_CLUB=${jsonForScript({ id: t.id, slug })};</script>`, "base", url);
  s = replaceOnce(s, /<title>[\s\S]*?<\/title>/, () => `<title>${esc(title)}</title>`, "title", url);
  s = replaceOnce(s, /(<meta name="description" content=")[^"]*(">)/, (_, a, b) => a + esc(desc) + b, "description", url);
  s = replaceOnce(s, /(<link rel="canonical" href=")[^"]*(">)/, (_, a, b) => a + full + b, "canonical", url);
  s = replaceOnce(s, /(<meta property="og:title" content=")[^"]*(">)/, (_, a, b) => a + esc(title) + b, "og:title", url);
  s = replaceOnce(s, /(<meta property="og:description" content=")[^"]*(">)/, (_, a, b) => a + esc(desc) + b, "og:description", url);
  s = replaceOnce(s, /(<meta property="og:url" content=")[^"]*(">)/, (_, a, b) => a + full + b, "og:url", url);
  if (t.photo_url) {
    s = replaceOnce(s, /(<meta property="og:image" content=")[^"]*(">)/, (_, a, b) => a + esc(t.photo_url) + b, "og:image", url);
  }
  s = replaceOnce(s, /<\/head>/, () => `<script type="application/ld+json">${jsonForScript(ld)}</script>\n</head>`, "</head>", url);
  return s;
}

/* 旧URL用。新URLへ送るだけのページ（GitHub Pages は301を返せないので、meta refresh と canonical で伝える） */
function redirectHtml(toSlug) {
  const to = `${ORIGIN}/c/${toSlug}/`;
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>ページが移動しました｜チビスポ</title>
<link rel="canonical" href="${to}">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${to}">
<script>location.replace(${jsonForScript(`/c/${toSlug}/`)}+location.search+location.hash);</script>
</head>
<body><p>ページが移動しました。<a href="${to}">新しいページを開く</a></p></body>
</html>
`;
}

/* ============================ 生成 ============================ */
const live = clubs.filter((c) => map[c.id]);
const pages = live.map((c) => ({ slug: map[c.id].slug, html: pageHtml(c, map[c.id].slug) }));   // 書き出す前に全部組む（途中で落ちても中途半端に消さない）
const redirects = live.flatMap((c) => (map[c.id].old || []).map((o) => ({ slug: o, html: redirectHtml(map[c.id].slug) })));
const slugsJs = "/* 生成物。手で編集しない（元は club-slugs.json、生成は build-club-pages.mjs） */\n" +
  `window.CHIBI_SLUGS=${jsonForScript(Object.fromEntries(live.map((c) => [c.id, map[c.id].slug])))};\n`;

console.log(`承認済み ${clubs.length}件 ／ 短いURLあり ${live.length}件 ／ 旧URLの転送 ${redirects.length}件`);
if (added.length) console.log(`新しく付けた名前（${added.length}件）:\n  ` + added.join("\n  "));
if (unnamed.length) {
  console.log(`名前が未設定のクラブ（${unnamed.length}件）。club-slugs.json に追記すると次の生成でページができます:\n  ` +
    unnamed.map((c) => `${c.id}  ${c.name}（${[c.pref, c.city].filter(Boolean).join(" ")}）`).join("\n  "));
}
if (CHECK_ONLY) { console.log("--check のため、何も書き出していません。"); process.exit(0); }

// 掲載をやめたクラブのページが残らないよう、毎回まるごと作り直す
if (existsSync(OUT)) rmSync(OUT, { recursive: true });
for (const p of [...pages, ...redirects]) {
  mkdirSync(join(OUT, p.slug), { recursive: true });
  writeFileSync(join(OUT, p.slug, "index.html"), p.html);
}
writeFileSync(join(OUT, "slugs.js"), slugsJs);
if (added.length) writeFileSync(MAP_FILE, JSON.stringify(mapDoc, null, 1) + "\n");
/* 名前が未設定のクラブを書き出す（クラウドルーティンが読む。0件でも空の一覧で上書きする）。
   日時は入れない。中身が同じなら毎朝の差分が出ないようにするため */
writeFileSync(PENDING_FILE, JSON.stringify({
  _: "短いURLの名前が未設定のクラブ（生成物・手で編集しない）。名前の付け方は AUTO-CLUB-SLUGS.md",
  pending: unnamed.map((c) => ({
    id: c.id, name: c.name, pref: c.pref || "", city: c.city || "", sport: c.sport || "",
    instagram: c.instagram || "", website_url: c.website_url || "",
  })),
}, null, 1) + "\n");
console.log(`/c/ に ${pages.length + redirects.length}ページと slugs.js を書き出しました。`);
