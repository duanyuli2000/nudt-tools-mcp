import * as cheerio from 'cheerio';
import { hostMatches } from './http-policy.js';

const HIDDEN_ONLY_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();

function isAuthishPage(pageUrl, hasSaml) {
  let host = '';
  let path = '';
  try {
    const page = new URL(pageUrl);
    host = page.hostname.toLowerCase();
    path = `${page.pathname}${page.search}`;
  } catch {}
  if (hasSaml) return true;
  if (['login.openathens.net', 'go.openathens.net', 'auth.elsevier.com', 'idp.nudt.edu.cn'].includes(host)) return true;
  if (host.endsWith('.nudt.edu.cn') && /login|auth|sso|callback/i.test(path)) return true;
  return /(?:saml|shire|shibboleth|shibauth|openathens|oafed|wayf|sso|oidc|login-callback|institutionlogin|deliverinstcredentials|\/auth(?:[/?]|$)|\/login(?:[/?]|$)|\/signin(?:[/?]|$))/i
    .test(path);
}

function isDownloadish(action, formText) {
  return /(?:download|pdf|fulltext|full-text|getpdf|getfile|content\/pdf)/i.test(`${action.pathname}${action.search}`)
    && /download|pdf|fulltext|全文|下载/i.test(`${action.pathname} ${formText}`);
}

/**
 * Returns a hidden-only form submission for trusted auth/download flows.
 * Visible inputs, password fields, non-trusted action hosts and unexpected
 * form kinds are deliberately rejected.
 */
export function findHiddenFormSubmission(input, pageUrl, {
  trustedHosts = [],
  requireHttps = false,
  allowedKinds = ['auth', 'download'],
} = {}) {
  const $ = typeof input === 'string' ? cheerio.load(input) : input;
  if (!$ || !trustedHosts.length) return null;
  let page;
  try { page = new URL(pageUrl); } catch { return null; }

  for (const element of $('form').toArray()) {
    const form = $(element);
    const actionAttr = form.attr('action') || '';
    if (!actionAttr || /\$\{|%7B|getHeader\(|javascript:/i.test(actionAttr)) continue;
    let action;
    try { action = new URL(actionAttr, pageUrl); } catch { continue; }
    if (!['http:', 'https:'].includes(action.protocol)) continue;
    if (requireHttps && action.protocol !== 'https:') continue;
    if (!hostMatches(action.hostname, trustedHosts)) continue;

    const fields = [];
    let onlyHidden = true;
    for (const control of form.find('input, select, textarea').toArray()) {
      const item = $(control);
      const name = item.attr('name');
      const tag = item.get(0).tagName.toLowerCase();
      const type = (item.attr('type') || (tag === 'input' ? 'text' : '')).toLowerCase();
      if (tag !== 'input' || !HIDDEN_ONLY_INPUT_TYPES.has(type)) {
        onlyHidden = false;
        break;
      }
      if (name && !item.attr('disabled')) fields.push([name, item.attr('value') || '']);
    }
    if (!onlyHidden || !fields.length) continue;

    const fieldNames = fields.map(([name]) => name);
    const hasSaml = fieldNames.some((name) => /^(?:SAMLResponse|SAMLRequest|RelayState)$/i.test(name));
    const authish = isAuthishPage(pageUrl, hasSaml)
      || /(?:saml|shire|shibboleth|shibauth|openathens|oafed|login-callback|institutionlogin|deliverinstcredentials|wayf|sso|oidc)/i
        .test(action.pathname);
    const formText = clean(form.text()).slice(0, 300);
    const downloadish = !authish && isDownloadish(action, formText);
    const kind = authish ? 'auth' : downloadish ? 'download' : null;
    if (!kind || !allowedKinds.includes(kind)) continue;

    const method = (form.attr('method') || 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(method)) continue;
    const parameters = new URLSearchParams();
    for (const [name, value] of fields) parameters.append(name, value);
    if (method === 'GET') {
      const target = new URL(action);
      target.search = parameters.toString();
      return { url: target, method: 'GET', body: undefined, kind, inputNames: fieldNames };
    }
    return { url: action, method: 'POST', body: parameters.toString(), kind, inputNames: fieldNames };
  }
  return null;
}
