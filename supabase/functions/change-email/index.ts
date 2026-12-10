import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

/* ログインに使うメールアドレスの変更。
   3つの action を持つ：
     request … 新しいアドレスに確認メールを送る（要本人のJWT＋現在のパスワード）
     peek    … 確認リンクの中身を見る（未ログインでも可・トークンのみ）
     confirm … 変更を確定する（未ログインでも可・トークンのみ）

   確認リンクを踏むまでは何も変わらない。打ち間違えたアドレスに
   切り替わってログインできなくなるのを防ぐため。

   トークンは DB に置かず、service_role キーで署名した文字列にしている
   （テーブルを増やさない）。中に「変更前のアドレス」を入れてあり、
   確定時に今のアドレスと一致しなければ無効。これで使い回しを防ぐ。

   確定時に team_members / teams 側のアドレスも揃える。
   揃えないと、ログインは新しいアドレスなのに申込の通知だけ
   古いアドレスに届き続ける。

   デプロイ： supabase functions deploy change-email --no-verify-jwt */

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const SITE = 'https://chibispo.com';
const TTL_MS = 24 * 60 * 60 * 1000;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json', ...cors } });

/* 検証用アカウントから実在の相手へメールを出さない（club-invite と同じガード） */
const TEST_ADDRS = ['app-parent-test@chibispo.com', 'app-test@chibispo.com'];
const isTestAddr = (e: string) => TEST_ADDRS.includes(String(e || '').toLowerCase());

const norm = (e: unknown) => String(e || '').trim().toLowerCase();
const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
/* ilike は _ と % をワイルドカードとして読む。アドレスに _ が入ることは普通にあるので潰す */
const like = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/* ---- 署名つきトークン ---- */
const enc = new TextEncoder();
const b64u = (buf: ArrayBuffer | Uint8Array) => {
  const a = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const c of a) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (s: string) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const a = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
  return a;
};
const hmacKey = () =>
  crypto.subtle.importKey('raw', enc.encode('change-email:' + SERVICE_ROLE), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

type Payload = { uid: string; old: string; neu: string; exp: number };

async function signToken(p: Payload): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(p)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(), enc.encode(body));
  return body + '.' + b64u(sig);
}
async function readToken(token: unknown): Promise<{ p?: Payload; error?: string }> {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return { error: 'bad_token' };
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(), unb64u(sig), enc.encode(body));
    if (!ok) return { error: 'bad_token' };
    const p = JSON.parse(new TextDecoder().decode(unb64u(body))) as Payload;
    if (!p.uid || !p.old || !p.neu || !p.exp) return { error: 'bad_token' };
    if (p.exp < Date.now()) return { error: 'expired' };
    return { p };
  } catch (_e) {
    return { error: 'bad_token' };
  }
}

/* そのアドレスを別のアカウントがすでに使っているか。
   以前に作った保護者アカウントなどが残っていると、変更は必ず失敗する。
   確認メールを送る前に止めて、理由をそのまま伝える。
   調べられなかったときは false（止めない）。確定時にもう一度判定する */
async function emailTaken(addr: string, selfId: string): Promise<boolean> {
  try {
    for (let page = 1; page <= 5; page++) {
      const r = await fetch(
        `${SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(addr)}&page=${page}&per_page=100`,
        { headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}` } },
      );
      if (!r.ok) return false;
      const j = await r.json();
      const users = (Array.isArray(j) ? j : j?.users || []) as { id: string; email?: string }[];
      if (users.some((u) => u.id !== selfId && norm(u.email) === addr)) return true;
      if (users.length < 100) return false;
    }
  } catch (_e) { /* 調べられなければ止めない */ }
  return false;
}

async function sendMail(to: string, subject: string, inner: string): Promise<number | string> {
  if (!RESEND_API_KEY) return 'skipped_no_key';
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({
      from: 'チビスポ <info@chibispo.com>',
      to,
      subject,
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Noto Sans JP',sans-serif;background:#fafbfc;padding:28px 16px;">
          <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #edf0f4;border-radius:16px;padding:28px 24px;">
            <div style="font-size:19px;font-weight:800;color:#f0435c;letter-spacing:.04em;">チビスポ</div>
            ${inner}
            <p style="font-size:11px;color:#9aa1b2;margin:16px 0 0;">
              チビスポ ／ <a href="${SITE}" style="color:#9aa1b2;">chibispo.com</a>
            </p>
          </div>
        </div>`,
    }),
  });
  return r.status;
}

serve(async (req) => {
  try {
    return await handle(req);
  } catch (e) {
    console.error('change-email exception', e);
    return json({ ok: false, error: 'exception', detail: String((e as Error)?.message || e).slice(0, 200) }, 500);
  }
});

async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
  const { action, token, new_email, password } = await req.json().catch(() => ({}));
  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');

  /* ---------- 確認メールを送る（要本人のJWT＋現在のパスワード） ---------- */
  if (action === 'request') {
    if (!bearer) return json({ ok: false, error: 'no_auth' }, 401);
    const { data: ures } = await admin.auth.getUser(bearer);
    const user = ures?.user;
    if (!user || !user.email) return json({ ok: false, error: 'invalid_token' }, 401);

    const oldAddr = norm(user.email);
    const newAddr = norm(new_email);
    if (!validEmail(newAddr)) return json({ ok: false, error: 'bad_email' }, 400);
    if (newAddr === oldAddr) return json({ ok: false, error: 'same_email' }, 400);

    /* Google でログインしている人はパスワードを持たない。
       アドレスだけ変えても Google 側のログインは元のままなので、ここでは扱わない */
    const providers = ((user.app_metadata?.providers as string[] | undefined) || [String(user.app_metadata?.provider || '')]);
    if (!providers.includes('email')) return json({ ok: false, error: 'oauth_account' }, 400);

    /* 本人確認。ログインしたままの端末を他人が触っても、
       パスワードを知らなければアカウントを持っていけないようにする */
    const pr = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SERVICE_ROLE },
      body: JSON.stringify({ email: user.email, password: String(password || '') }),
    });
    if (!pr.ok) return json({ ok: false, error: pr.status === 429 ? 'rate_limited' : 'wrong_password' }, 403);
    if (await emailTaken(newAddr, user.id)) return json({ ok: false, error: 'email_in_use' }, 409);

    if (isTestAddr(oldAddr) && !isTestAddr(newAddr)) {
      return json({ ok: true, mail: 'skipped_test_account_to_real_recipient' });
    }

    const tk = await signToken({ uid: user.id, old: oldAddr, neu: newAddr, exp: Date.now() + TTL_MS });
    const link = `${SITE}/email-change.html?token=${encodeURIComponent(tk)}`;
    const mail = await sendMail(newAddr, '【チビスポ】メールアドレス変更の確認', `
      <h1 style="font-size:17px;font-weight:700;color:#21315b;margin:18px 0 0;">メールアドレス変更の確認</h1>
      <p style="font-size:13.5px;line-height:1.9;color:#4a5468;margin:14px 0 0;">
        チビスポのログインに使うメールアドレスを、このアドレス
        （<strong style="color:#21315b;">${esc(newAddr)}</strong>）に変更する手続きを受け付けました。<br>
        下のボタンを押すと、変更の確認画面が開きます。
      </p>
      <p style="margin:22px 0 0;text-align:center;">
        <a href="${link}" style="display:inline-block;background:#E43B4D;color:#ffffff;font-size:14px;font-weight:800;text-decoration:none;padding:13px 28px;border-radius:10px;">変更を確認する</a>
      </p>
      <p style="font-size:12px;line-height:1.8;color:#7a8299;margin:18px 0 0;">
        リンクの有効期限は24時間です。確認が済むまで、ログインはこれまでのアドレスのままです。
      </p>
      <hr style="border:none;border-top:1px solid #edf0f4;margin:22px 0 0;">
      <p style="font-size:11.5px;line-height:1.8;color:#7a8299;margin:16px 0 0;">
        心当たりがない場合は、このメールを破棄してください。何も変更されません。
      </p>`);
    return json({ ok: true, mail });
  }

  /* ---------- 確認リンクの中身を見る（未ログインでも可） ---------- */
  if (action === 'peek') {
    const { p, error } = await readToken(token);
    if (!p) return json({ ok: false, error }, 400);
    const { data } = await admin.auth.admin.getUserById(p.uid);
    const cur = norm(data?.user?.email);
    if (cur === p.neu) return json({ ok: false, error: 'already_done', new_email: p.neu }, 409);
    if (cur !== p.old) return json({ ok: false, error: 'stale' }, 409);
    return json({ ok: true, old_email: p.old, new_email: p.neu });
  }

  /* ---------- 変更を確定する（未ログインでも可・トークンが本人確認） ---------- */
  if (action === 'confirm') {
    const { p, error } = await readToken(token);
    if (!p) return json({ ok: false, error }, 400);
    const { data } = await admin.auth.admin.getUserById(p.uid);
    const cur = norm(data?.user?.email);
    if (cur === p.neu) return json({ ok: false, error: 'already_done', new_email: p.neu }, 409);
    if (cur !== p.old) return json({ ok: false, error: 'stale' }, 409);

    const { error: uerr } = await admin.auth.admin.updateUserById(p.uid, { email: p.neu, email_confirm: true });
    if (uerr) {
      const m = String((uerr as { code?: string }).code || '') + ' ' + String(uerr.message || '');
      console.error('change-email update_failed', p.uid, m);
      if (/exists|already|registered|duplicate/i.test(m) || await emailTaken(p.neu, p.uid)) {
        return json({ ok: false, error: 'email_in_use' }, 409);
      }
      return json({ ok: false, error: 'update_failed', detail: m.trim().slice(0, 200) }, 500);
    }

    /* 通知先を揃える。ここから先が失敗してもログインの変更は済んでいるので、
       成功として返し、どこが揃わなかったかだけ添える */
    const sync: string[] = [];
    try {
      const { data: mine } = await admin.from('team_members').select('id, team_id').eq('user_id', p.uid);
      for (const row of (mine || []) as { id: string; team_id: string }[]) {
        /* 同じクラブに新しいアドレスが「お知らせ係」として先に登録されていると
           重複になる。本人の行に寄せるので、ログインに紐づいていない側を消す */
        await admin.from('team_members').delete()
          .eq('team_id', row.team_id).ilike('email', like(p.neu)).is('user_id', null);
        const { error: e1 } = await admin.from('team_members').update({ email: p.neu }).eq('id', row.id);
        if (e1) sync.push('team_members');
      }
      /* クラブの連絡先が変更前のアドレスと同じなら、一緒に切り替える。
         別のアドレスを入れてあるクラブは触らない */
      const { error: e2 } = await admin.from('teams').update({ email: p.neu })
        .eq('user_id', p.uid).ilike('email', like(p.old));
      if (e2) sync.push('teams');
    } catch (_e) {
      sync.push('exception');
    }

    /* 変更前のアドレスにも知らせる。本人が知らないうちに
       変えられていた場合に気づけるようにする */
    const mail = await sendMail(p.old, '【チビスポ】ログイン用メールアドレスが変更されました', `
        <h1 style="font-size:17px;font-weight:700;color:#21315b;margin:18px 0 0;">ログイン用メールアドレスが変更されました</h1>
        <p style="font-size:13.5px;line-height:1.9;color:#4a5468;margin:14px 0 0;">
          チビスポのログインに使うメールアドレスが
          <strong style="color:#21315b;">${esc(p.neu)}</strong> に変更されました。<br>
          今後のログインとお知らせは新しいアドレスになります。パスワードはそのままです。
        </p>
        <hr style="border:none;border-top:1px solid #edf0f4;margin:22px 0 0;">
        <p style="font-size:11.5px;line-height:1.8;color:#7a8299;margin:16px 0 0;">
          心当たりがない場合は、すぐに
          <a href="mailto:info@chibispo.com" style="color:#7a8299;">info@chibispo.com</a> までご連絡ください。
        </p>`);
    return json({ ok: true, new_email: p.neu, sync_failed: sync, mail });
  }

  return json({ ok: false, error: 'unknown_action' }, 400);
}
