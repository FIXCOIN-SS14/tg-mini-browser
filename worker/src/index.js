/**
 * tg-mini-browser proxy — Cloudflare Worker
 *
 * Проксирует страницу и переписывает ссылки так, чтобы сайт открывался
 * внутри iframe мини-приложения, даже если он присылает X-Frame-Options.
 *
 *   GET /p/<base64url(полный URL)>
 *
 * Личное использование. Кэширования и логирования нет: запрос идёт
 * напрямую в целевой сайт и обратно.
 */

const PROXY_PATH = '/p/';

const DROP_REQ = [
  'host', 'connection', 'cookie', 'accept-encoding', 'cf-connecting-ip',
  'cf-ray', 'x-forwarded-for', 'x-real-ip', 'cdn-loop', 'referer', 'origin',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'upgrade-insecure-requests',
  'content-length'
];

const DROP_RES = [
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
  'content-length', 'content-encoding', 'transfer-encoding', 'strict-transport-security',
  'set-cookie', 'clear-site-data', 'permissions-policy', 'cross-origin-opener-policy',
  'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'report-to', 'nel',
  'alt-svc', 'connection', 'keep-alive', 'timing-allow-origin'
];

const SKIP = /^(#|javascript:|mailto:|tel:|data:|blob:|about:|chrome:|intent:|tg:)/i;

/* ---------------- base64url ---------------- */
function b64url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/* ---------------- url rewriting ---------------- */
function wrapUrl(value, base) {
  if (!value) return value;
  const s = String(value).trim();
  if (!s || SKIP.test(s)) return value;
  let abs;
  try { abs = new URL(s, base); } catch (e) { return value; }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return value;
  return PROXY_PATH + b64url(abs.href);
}

function rewriteSrcset(value, base) {
  return value.split(',').map((part) => {
    const p = part.trim();
    if (!p) return p;
    const sp = p.indexOf(' ');
    if (sp < 0) return wrapUrl(p, base);
    return wrapUrl(p.slice(0, sp), base) + p.slice(sp);
  }).join(', ');
}

function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => {
      const w = wrapUrl(u, base);
      return w === u ? m : `url(${q}${w}${q})`;
    })
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => {
      const w = wrapUrl(u, base);
      return w === u ? m : `@import ${q}${w}${q}`;
    });
}

/* ---------------- runtime shim for the proxied page ---------------- */
function shimFor(baseUrl) {
  return `<script>(function(){
if(window.__TGB)return;window.__TGB=1;
var BASE=${JSON.stringify(baseUrl)},P="/p/";
function b64(s){try{return btoa(unescape(encodeURIComponent(s))).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")}catch(e){return""}}
function wrap(u){
  if(typeof u!=="string"||!u)return u;
  if(/^(#|javascript:|mailto:|tel:|data:|blob:|about:)/i.test(u))return u;
  var abs;try{abs=new URL(u,BASE).href}catch(e){return u}
  if(!/^https?:/i.test(abs))return u;
  return location.origin+P+b64(abs);
}
var of=window.fetch;
if(of)window.fetch=function(i,init){
  try{
    if(typeof i==="string")i=wrap(i);
    else if(i&&i.url&&i.url.indexOf(location.origin)!==0)i=new Request(wrap(i.url),i);
  }catch(e){}
  return of.call(this,i,init);
};
var xo=XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open=function(m,u){var a=[].slice.call(arguments);if(a.length>1)a[1]=wrap(u);return xo.apply(this,a)};
var ps=history.pushState,rs=history.replaceState;
history.pushState=function(s,t,u){return ps.call(this,s,t,u?wrap(u):u)};
history.replaceState=function(s,t,u){return rs.call(this,s,t,u?wrap(u):u)};
var sa=Element.prototype.setAttribute;
Element.prototype.setAttribute=function(n,v){
  if((n==="src"||n==="href"||n==="poster")&&typeof v==="string"&&/^(https?:)?\\/\\//i.test(v))v=wrap(v);
  return sa.call(this,n,v);
};
})();</script>`;
}

/* ---------------- html transform ---------------- */
function transformHtml(resp, targetUrl) {
  const rewriter = new HTMLRewriter();

  rewriter.on('meta', {
    element(el) {
      const eq = (el.getAttribute('http-equiv') || '').toLowerCase();
      if (eq === 'content-security-policy' || eq === 'refresh') el.remove();
    }
  });

  rewriter.on('*', {
    element(el) {
      const urlAttrs = ['href', 'src', 'action', 'formaction', 'poster', 'data-src', 'data-href', 'data-url'];
      for (const a of urlAttrs) {
        const v = el.getAttribute(a);
        if (v) {
          const w = wrapUrl(v, targetUrl);
          if (w !== v) el.setAttribute(a, w);
        }
      }
      for (const a of ['srcset', 'imagesrcset']) {
        const v = el.getAttribute(a);
        if (v) el.setAttribute(a, rewriteSrcset(v, targetUrl));
      }
      const st = el.getAttribute('style');
      if (st && st.indexOf('url(') !== -1) el.setAttribute('style', rewriteCss(st, targetUrl));
      if (el.hasAttribute('integrity')) el.removeAttribute('integrity');
      if (el.hasAttribute('crossorigin')) el.removeAttribute('crossorigin');
      if (el.hasAttribute('ping')) el.removeAttribute('ping');
    }
  });

  rewriter.on('html', {
    element(el) { el.prepend(shimFor(targetUrl), { html: true }); }
  });

  return rewriter.transform(resp);
}

/* ---------------- main ---------------- */
export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return new Response('tg-mini-browser proxy\nusage: GET /p/<base64url>\n', {
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    }
    if (!url.pathname.startsWith(PROXY_PATH)) {
      return new Response('Not found', { status: 404 });
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': '*',
          'access-control-max-age': '86400'
        }
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    let target;
    try { target = unb64url(url.pathname.slice(PROXY_PATH.length)); }
    catch (e) { return new Response('Bad URL', { status: 400 }); }

    let turl;
    try { turl = new URL(target); } catch (e) { return new Response('Bad URL', { status: 400 }); }
    if (turl.protocol !== 'http:' && turl.protocol !== 'https:') {
      return new Response('Bad protocol', { status: 400 });
    }

    const headers = new Headers(request.headers);
    for (const k of DROP_REQ) headers.delete(k);
    headers.set('referer', turl.origin + '/');

    const init = { method: request.method, headers, redirect: 'manual' };
    if (request.method === 'POST') init.body = request.body;

    let resp;
    try {
      resp = await fetch(turl.href, init);
    } catch (e) {
      return errorPage('Не удалось загрузить сайт', String(e && e.message || e));
    }

    const out = new Headers();
    for (const [k, v] of resp.headers) {
      if (DROP_RES.indexOf(k.toLowerCase()) === -1) out.set(k, v);
    }
    out.set('access-control-allow-origin', '*');
    out.set('access-control-expose-headers', '*');

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (loc) {
        const wrapped = wrapUrl(loc, turl.href);
        out.set('location', new URL(wrapped, url.origin).href);
      }
      return new Response(resp.body, { status: resp.status, headers: out });
    }

    const ct = (resp.headers.get('content-type') || '').toLowerCase();

    if (ct.indexOf('text/html') !== -1) {
      out.set('content-type', 'text/html; charset=utf-8');
      try {
        const transformed = transformHtml(resp, turl.href);
        return new Response(transformed.body, { status: resp.status, headers: out });
      } catch (e) {
        return errorPage('Ошибка обработки страницы', String(e && e.message || e));
      }
    }

    if (ct.indexOf('text/css') !== -1) {
      out.set('content-type', 'text/css; charset=utf-8');
      const text = await resp.text();
      return new Response(rewriteCss(text, turl.href), { status: resp.status, headers: out });
    }

    return new Response(resp.body, { status: resp.status, headers: out });
  }
};

function errorPage(title, detail) {
  const html = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#0d0f13;color:#eaeef4;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;padding:24px">
<div><div style="font-size:18px;font-weight:600;margin-bottom:8px">${title}</div>
<div style="color:#8993a3;font-size:13px;word-break:break-word">${detail}</div></div></body>`;
  return new Response(html, {
    status: 502,
    headers: { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' }
  });
}
